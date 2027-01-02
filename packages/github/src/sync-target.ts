// GitHub as a sync target (@riker/core/sync-target): a project is an issue
// whose body is its plan, and each of its tasks a sub-issue. A state is the
// issue's GitHub status, which also opens and closes it. The issues can
// join one board the owner made.
//
// Every write reads the issue first, in one query with the repo it goes to:
// the body, so text around Riker's sections stays (sync-body.ts), and the
// repo's visibility, so a repo made public since the owner approved it gets
// nothing more. Calls go through the plugin's one client, and a budget its
// gate holds pauses the sync until the same time.

import { REPO } from "@riker/core/brand";
import {
  SyncPaused,
  type ProjectFields,
  type RemoteItem,
  type SyncSettings,
  type SyncTarget,
  type TaskFields,
} from "@riker/core/sync-target";
import { GhThrottled, type GithubClient } from "./client";
import { inert, issueTitle, itemMark, Section, withSection } from "./sync-body";

// GitHub allows about 500 new issues and edits an hour; the sync ticks 240
// times.
const WRITES_PER_TICK = 2;
const SUB_ISSUE_LIMIT = 100;
// How many of the newest issues are read for one a lost create left behind.
const LOOK_BACK = 50;

const VISIBILITIES = ["public", "private", "internal"];
// The least role that may set a status and a parent.
const CAN_WRITE = ["TRIAGE", "WRITE", "MAINTAIN", "ADMIN"];

interface Where {
  owner: string;
  name: string;
  visibility: string;
  board: Board | null;
}

interface Board {
  kind: "user" | "organization";
  login: string;
  number: number;
}

interface GqlStatus {
  id: string;
  name: string;
  category?: { state?: string | null; key?: string | null } | null;
}

interface GqlRepo {
  id: string;
  nameWithOwner: string;
  visibility: string;
  hasIssuesEnabled: boolean;
  isArchived: boolean;
  viewerPermission: string | null;
  planningStatuses: { nodes: GqlStatus[] } | null;
  issues?: { nodes: (GqlIssue & { viewerDidAuthor: boolean })[] };
}

interface GqlIssue {
  id: string;
  url: string;
  body: string;
  repository: { id: string; nameWithOwner: string };
  parent: { id: string } | null;
  status: { id: string } | null;
}

interface GqlParent {
  subIssuesSummary?: { total: number };
}

const REPO_FIELDS =
  "id nameWithOwner visibility hasIssuesEnabled isArchived viewerPermission planningStatuses(first:50){nodes{id name category{state key}}}";
const ISSUE_FIELDS =
  "id url body repository{id nameWithOwner} parent{id} status{id}";
const IN_REPO = "$owner:String!,$name:String!";

const REPO_QUERY = `query SyncRepo(${IN_REPO}){repository(owner:$owner,name:$name){${REPO_FIELDS}}}`;
const NEW_QUERY = `query SyncNew(${IN_REPO}){repository(owner:$owner,name:$name){${REPO_FIELDS} issues(first:${LOOK_BACK},orderBy:{field:CREATED_AT,direction:DESC}){nodes{${ISSUE_FIELDS} viewerDidAuthor}}}}`;
const ISSUE_QUERY = `query SyncIssue(${IN_REPO},$id:ID!){repository(owner:$owner,name:$name){${REPO_FIELDS}} issue:node(id:$id){...on Issue{${ISSUE_FIELDS}}}}`;
const URL_QUERY = `query SyncUrl(${IN_REPO},$url:URI!){repository(owner:$owner,name:$name){${REPO_FIELDS}} issue:resource(url:$url){...on Issue{${ISSUE_FIELDS}}}}`;
const PARENT_QUERY =
  "query SyncParent($id:ID!){parent:node(id:$id){...on Issue{subIssuesSummary{total}}}}";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function boardOf(url: string): Board | null {
  const m = url.match(
    /^https:\/\/github\.com\/(users|orgs)\/([\w.-]+)\/projects\/(\d+)(?:[/?].*)?$/,
  );
  return m
    ? {
        kind: m[1] === "users" ? "user" : "organization",
        login: m[2]!,
        number: Number(m[3]),
      }
    : null;
}

// The target's own settings, read as far as they go; `errors` is what is
// wrong with them.
function readWhere(raw: Record<string, unknown>): {
  where: Where | null;
  errors: string[];
} {
  const errors: string[] = [];
  const m =
    typeof raw.repo === "string" && raw.repo.match(/^([\w.-]+)\/([\w.-]+)$/);
  if (!m) {
    errors.push("targetSettings.repo must be owner/name");
  }
  const visibility = raw.visibility;
  if (typeof visibility !== "string" || !VISIBILITIES.includes(visibility)) {
    errors.push(
      `targetSettings.visibility must be one of: ${VISIBILITIES.join(", ")}`,
    );
  }
  const board = typeof raw.board === "string" ? boardOf(raw.board) : null;
  if (raw.board !== undefined && !board) {
    errors.push(
      "targetSettings.board must be a board's URL: https://github.com/users/<login>/projects/<n>",
    );
  }
  for (const key of Object.keys(raw)) {
    if (!["repo", "visibility", "board"].includes(key)) {
      errors.push(`targetSettings.${key} is not a setting`);
    }
  }
  return {
    where:
      m && errors.length === 0
        ? { owner: m[1]!, name: m[2]!, visibility: visibility as string, board }
        : null,
    errors,
  };
}

const closes = (s: GqlStatus) => s.category?.state === "CLOSED";
// GitHub asks which issue a duplicate repeats, which Riker cannot say.
const settable = (repo: GqlRepo) =>
  (repo.planningStatuses?.nodes ?? []).filter(
    (s) => s.category?.key !== "duplicate",
  );
const statusNamed = (repo: GqlRepo, name: string) =>
  settable(repo).find((s) => same(s.name, name));

// One GraphQL mutation made of the parts a write needs.
class Mutation {
  private decl: string[] = [];
  private parts: string[] = [];
  readonly vars: Record<string, string> = {};

  // An input's fields: each value goes as a variable, never in the text.
  // `fixed` is written into the input as it is.
  add(
    field: string,
    input: Record<string, string | undefined>,
    get: string,
    fixed: string[] = [],
  ) {
    const fields = Object.entries(input)
      .filter((e): e is [string, string] => e[1] !== undefined)
      .map(([key, value]) => {
        const name = `v${this.decl.length}`;
        const type = key === "title" || key === "body" ? "String!" : "ID!";
        this.decl.push(`$${name}:${type}`);
        this.vars[name] = value;
        return key === "projectV2Ids" ? `${key}:[$${name}]` : `${key}:$${name}`;
      });
    this.parts.push(
      `${field}(input:{${[...fields, ...fixed].join(",")}}){${get}}`,
    );
  }

  get empty(): boolean {
    return this.parts.length === 0;
  }

  text(): string {
    return `mutation Sync(${this.decl.join(",")}){${this.parts.join(" ")}}`;
  }
}

// What a write puts on an issue, once core's fields are words for it.
interface Write {
  // What the item is, for its mark: a task's ref or the project's name.
  item: string;
  title?: string;
  state?: string;
  sections: [Section, string | undefined][];
  // null takes the issue out of its parent; undefined leaves it there.
  parent?: RemoteItem | null;
}

export class GithubSyncTarget implements SyncTarget {
  readonly name = "github";
  readonly writesPerTick = WRITES_PER_TICK;
  private readonly boards = new Map<string, string>();

  constructor(private readonly client: GithubClient) {}

  async describe(raw: Record<string, unknown>): Promise<string> {
    const asks = [
      "targetSettings for github:",
      '- repo: "owner/name", the repo that holds the issues.',
      '- visibility: "public", "private" or "internal", as GitHub says it is. Riker stops writing if it changes.',
      '- board (optional): the URL of a GitHub Project the owner made, which the issues join. It needs the owner to run `gh auth refresh -s project` once. Its Status column follows the issues only when "issue status sync" is on in the board\'s settings, and the board and the repo have the same owner.',
    ];
    if (typeof raw.repo !== "string") {
      return [
        ...asks,
        "",
        `Offer ${REPO} first, and say that it is public. Then read the repo the owner picks: --where '{"repo":"${REPO}"}'.`,
      ].join("\n");
    }
    const [owner = "", name = ""] = raw.repo.split("/");
    const repo = await this.repo({ owner, name });
    const visibility = repo.visibility.toLowerCase();
    return [
      ...asks,
      "",
      `${repo.nameWithOwner} is ${visibility}. ${
        visibility === "public"
          ? "ANYONE can read what is written there: each task's title and brief, and the plan. Tell the owner this before you draft."
          : "Only people with access to it can read what is written there."
      }`,
      "A project becomes an issue with the plan as its body, and each task a sub-issue of it.",
      `States: ${settable(repo)
        .map((s) => `${s.name}${closes(s) ? " (closes the issue)" : ""}`)
        .join(", ")}.`,
      "",
      "Propose this map, and change what the owner wants changed:",
      JSON.stringify({
        taskStates: {
          open: "Todo",
          blocked: "Todo",
          started: "In progress",
          review: "In review",
          feedback: "In review",
          merged: "In review",
          later: "Backlog",
          done: "Done",
          dropped: "Not planned",
        },
        projectStates: {
          active: "In progress",
          done: "Done",
          archived: "ignored",
        },
      }),
    ].join("\n");
  }

  async check(settings: SyncSettings): Promise<string[]> {
    const { where, errors } = readWhere(settings.targetSettings);
    if (!where) {
      return errors;
    }
    const repo = await this.repo(where);
    const live = repo.visibility.toLowerCase();
    if (live !== where.visibility) {
      errors.push(
        `${repo.nameWithOwner} is ${live}, not ${where.visibility}: tell the owner, then say so in targetSettings.visibility`,
      );
    }
    if (!repo.hasIssuesEnabled || repo.isArchived) {
      errors.push(
        `${repo.nameWithOwner} ${repo.isArchived ? "is archived" : "has issues turned off"}`,
      );
    }
    if (!CAN_WRITE.includes(repo.viewerPermission ?? "")) {
      errors.push(
        `gh's account cannot set an issue's status in ${repo.nameWithOwner}: it needs the triage role`,
      );
    }
    const named = [settings.taskStates, settings.projectStates].flatMap((m) =>
      Object.values(m).flat(),
    );
    for (const state of new Set(named)) {
      if (state !== "ignored" && !statusNamed(repo, state)) {
        errors.push(
          `${repo.nameWithOwner} has no status ${state}: it has ${settable(repo)
            .map((s) => s.name)
            .join(", ")}`,
        );
      }
    }
    if (where.board) {
      await this.boardId(where.board);
    }
    return errors;
  }

  summary(settings: SyncSettings): string {
    const { repo, visibility, board } = settings.targetSettings;
    const who =
      visibility === "public"
        ? "PUBLIC: anyone can read each title, brief and plan"
        : `${String(visibility)}: people with access to the repo can read them`;
    const on = typeof board === "string" ? `; on the board ${board}` : "";
    return `issues in ${String(repo)}, ${who}${on}`;
  }

  place(settings: SyncSettings): string {
    return String(settings.targetSettings.repo).toLowerCase();
  }

  putProject(
    fields: ProjectFields,
    remote: RemoteItem | null,
    settings: SyncSettings,
  ): Promise<RemoteItem> {
    // `description` is the plan's opening, which `plan` starts with.
    return this.put(
      {
        item: `project ${fields.name}`,
        title: fields.title,
        state: fields.state,
        sections: [
          [Section.progress, fields.progress],
          [Section.plan, fields.plan],
        ],
      },
      remote,
      settings,
    );
  }

  putTask(
    fields: TaskFields,
    _parent: RemoteItem | null,
    remote: RemoteItem | null,
    settings: SyncSettings,
  ): Promise<RemoteItem> {
    return this.put(
      {
        item: fields.ref,
        title: fields.title,
        state: fields.state,
        parent: fields.parent,
        sections: [
          [Section.brief, fields.brief],
          [
            Section.prs,
            fields.prs?.length
              ? `Pull requests:\n${fields.prs.map((url) => `- ${url}`).join("\n")}`
              : fields.prs && "",
          ],
        ],
      },
      remote,
      settings,
    );
  }

  private async put(
    write: Write,
    remote: RemoteItem | null,
    settings: SyncSettings,
  ): Promise<RemoteItem> {
    const { where, errors } = readWhere(settings.targetSettings);
    if (!where) {
      throw new Error(errors.join("; "));
    }
    const { repo, issue } = await this.look(write, remote, where);
    if (repo.visibility.toLowerCase() !== where.visibility) {
      throw new Error(
        `${repo.nameWithOwner} is now ${repo.visibility.toLowerCase()}, and you approved it as ${where.visibility}: approve the binding again (p,c)`,
      );
    }
    const board = where.board ? await this.boardId(where.board) : undefined;
    return issue
      ? this.update(write, issue, repo, board)
      : this.create(write, repo, board);
  }

  // The repo as it is now and the issue to update: `remote`, or one an
  // unanswered create made. Null makes a new one.
  private async look(
    write: Write,
    remote: RemoteItem | null,
    where: Where,
  ): Promise<{ repo: GqlRepo; issue: GqlIssue | null }> {
    const at = { owner: where.owner, name: where.name };
    if (!remote) {
      const { repository } = await this.ask<{ repository: GqlRepo }>(
        NEW_QUERY,
        at,
      );
      const mark = itemMark(write.item);
      // Anyone can write the mark in a public repo: only the owner's own
      // issue counts.
      const made = repository.issues?.nodes.find(
        (i) => i.viewerDidAuthor && i.body.includes(mark),
      );
      return { repo: repository, issue: made ?? null };
    }
    // An adopted item comes with its URL as the id.
    const answer = await this.ask<{
      repository: GqlRepo;
      issue: Partial<GqlIssue> | null;
    }>(
      ...((remote.id === remote.url
        ? [URL_QUERY, { ...at, url: remote.url }]
        : [ISSUE_QUERY, { ...at, id: remote.id }]) as [
        string,
        Record<string, string>,
      ]),
    );
    const issue = answer.issue;
    if (!issue?.id) {
      throw new Error(`${remote.url} is not an issue on GitHub any more`);
    }
    if (issue.repository?.id !== answer.repository.id) {
      throw new Error(
        `${remote.url} is in ${issue.repository?.nameWithOwner}, and the binding names ${answer.repository.nameWithOwner}`,
      );
    }
    return { repo: answer.repository, issue: issue as GqlIssue };
  }

  private async create(
    write: Write,
    repo: GqlRepo,
    board: string | undefined,
  ): Promise<RemoteItem> {
    const status = this.statusOf(write, repo);
    const { parent, full } = await this.parentFor(write);
    const body = `${this.bodyOf(write, "", full)}\n\n${itemMark(write.item)}`;
    const m = new Mutation();
    // An issue is made open, then closed by its status in a write of its
    // own: a failure between the two finds the issue again by its mark.
    const later = status && closes(status);
    m.add(
      "createIssue",
      {
        repositoryId: repo.id,
        title: issueTitle(write.title ?? write.item),
        body,
        parentIssueId: parent?.id,
        statusId: later ? undefined : status?.id,
        projectV2Ids: board,
      },
      "issue{id url}",
    );
    const { createIssue } = await this.ask<{
      createIssue: { issue: RemoteItem };
    }>(m.text(), m.vars);
    const made = createIssue.issue;
    if (later) {
      const closing = new Mutation();
      closing.add(
        "updateIssue",
        { id: made.id, statusId: status.id },
        "issue{id}",
      );
      await this.ask(closing.text(), closing.vars);
    }
    return { id: made.id, url: made.url };
  }

  private async update(
    write: Write,
    issue: GqlIssue,
    repo: GqlRepo,
    board: string | undefined,
  ): Promise<RemoteItem> {
    const status = this.statusOf(write, repo);
    const { parent, full } =
      write.parent && write.parent.id !== issue.parent?.id
        ? await this.parentFor(write)
        : { parent: write.parent, full: null };
    const body = this.bodyOf(write, issue.body, full);
    const m = new Mutation();
    const input = {
      title: write.title === undefined ? undefined : issueTitle(write.title),
      body: body === issue.body ? undefined : body,
      statusId:
        status && status.id !== issue.status?.id ? status.id : undefined,
    };
    if (Object.values(input).some((v) => v !== undefined)) {
      m.add("updateIssue", { id: issue.id, ...input }, "issue{id}");
    }
    if (parent && parent.id !== issue.parent?.id) {
      m.add(
        "addSubIssue",
        { issueId: parent.id, subIssueId: issue.id },
        "issue{id}",
        ["replaceParent:true"],
      );
    } else if (write.parent !== undefined && !parent && issue.parent) {
      m.add(
        "removeSubIssue",
        { issueId: issue.parent.id, subIssueId: issue.id },
        "issue{id}",
      );
    }
    if (board) {
      // GitHub answers with the card it has when the issue is there already.
      m.add(
        "addProjectV2ItemById",
        { projectId: board, contentId: issue.id },
        "item{id}",
      );
    }
    if (!m.empty) {
      await this.ask(m.text(), m.vars);
    }
    return { id: issue.id, url: issue.url };
  }

  // The parent to put the issue under. One that holds all the sub-issues
  // GitHub allows is named in the body instead (`full`).
  private async parentFor(
    write: Write,
  ): Promise<{ parent: RemoteItem | null; full: RemoteItem | null }> {
    if (!write.parent) {
      return { parent: null, full: null };
    }
    const { parent } = await this.ask<{ parent: GqlParent | null }>(
      PARENT_QUERY,
      { id: write.parent.id },
    );
    return (parent?.subIssuesSummary?.total ?? 0) >= SUB_ISSUE_LIMIT
      ? { parent: null, full: write.parent }
      : { parent: write.parent, full: null };
  }

  private bodyOf(write: Write, body: string, full: RemoteItem | null): string {
    let out = body;
    if (write.parent !== undefined) {
      out = withSection(out, Section.parent, full ? `Part of ${full.url}` : "");
    }
    for (const [section, text] of write.sections) {
      if (text !== undefined) {
        out = withSection(out, section, inert(text));
      }
    }
    return out;
  }

  private statusOf(write: Write, repo: GqlRepo): GqlStatus | undefined {
    if (write.state === undefined) {
      return undefined;
    }
    const status = statusNamed(repo, write.state);
    if (!status) {
      throw new Error(`${repo.nameWithOwner} has no status ${write.state}`);
    }
    return status;
  }

  private async repo(at: { owner: string; name: string }): Promise<GqlRepo> {
    const { repository } = await this.ask<{ repository: GqlRepo }>(REPO_QUERY, {
      owner: at.owner,
      name: at.name,
    });
    return repository;
  }

  private async boardId(board: Board): Promise<string> {
    const key = `${board.login}/${board.number}`;
    const known = this.boards.get(key);
    if (known) {
      return known;
    }
    const answer = await this.ask<{
      owner: { projectV2: { id: string } | null } | null;
    }>(
      `query SyncBoard($login:String!,$number:Int!){owner:${board.kind}(login:$login){projectV2(number:$number){id}}}`,
      { login: board.login, number: board.number },
    );
    const id = answer.owner?.projectV2?.id;
    if (!id) {
      throw new Error(`gh's account sees no board ${key}`);
    }
    this.boards.set(key, id);
    return id;
  }

  // A GraphQL call whose every error is the write's: a part that failed
  // is written again with the rest.
  private async ask<T>(
    query: string,
    vars: Record<string, string | number>,
  ): Promise<T> {
    let answer: { data?: T; errors?: { message?: string; type?: string }[] };
    try {
      answer = (await this.client.graphql(query, vars)) as typeof answer;
    } catch (err) {
      if (err instanceof GhThrottled) {
        throw new SyncPaused(err.message, new Date(err.pause.until));
      }
      throw err;
    }
    // A missing node is null beside its error, and look() words that.
    const errors = (answer.errors ?? []).filter(
      (e) =>
        !(
          e.type === "NOT_FOUND" && /global id|resource/i.test(e.message ?? "")
        ),
    );
    if (errors.length > 0 || !answer.data) {
      const scope = errors.some((e) => e.type === "INSUFFICIENT_SCOPES");
      throw new Error(
        scope
          ? "gh may not use boards yet: run `gh auth refresh -s project`"
          : errors.map((e) => e.message).join("; ") || "GitHub sent no data",
      );
    }
    return answer.data;
  }
}
