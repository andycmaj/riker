// GitHub in memory behind gh (the client's `run`): one repo's issues, their
// statuses, parents and a board, as far as the sync target asks. It reads
// the real queries, so the client and its gate run as they do live.
import type { GhRaw } from "../../src/client";

interface FakeIssue {
  id: string;
  number: number;
  url: string;
  repo: string;
  title: string;
  body: string;
  status: string;
  open: boolean;
  parent: string | null;
  author: string;
}

const STATUSES = [
  ["Backlog", "backlog", "OPEN"],
  ["Todo", "planned", "OPEN"],
  ["In progress", "started", "OPEN"],
  ["In review", "started", "OPEN"],
  ["Done", "completed", "CLOSED"],
  ["Not planned", "not_planned", "CLOSED"],
  ["Duplicate", "duplicate", "CLOSED"],
] as const;

type Vars = Record<string, string>;

export class FakeGithub {
  repos = new Map([
    ["me/work", { visibility: "PRIVATE", permission: "ADMIN" }],
  ]);
  issues: FakeIssue[] = [];
  board: string[] = [];
  boardScope = true;
  // Each mutation's field names, in the order they were sent.
  writes: string[] = [];
  // Answers the next call in place of GitHub.
  next: (() => GhRaw) | null = null;
  // Applies the next mutation, then loses its answer.
  loseAnswer = false;
  // How many sub-issues a parent says it has beyond the real ones.
  extraSubIssues = 0;

  readonly run = (args: string[]): Promise<GhRaw> => {
    if (this.next) {
      const answer = this.next;
      this.next = null;
      return Promise.resolve(answer());
    }
    const vars: Vars = {};
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-f" || args[i] === "-F") {
        const [key = "", ...rest] = args[i + 1]!.split("=");
        vars[key] = rest.join("=");
      }
    }
    const query = vars.query ?? "";
    const lost = this.loseAnswer && query.startsWith("mutation");
    const answer = query.startsWith("mutation")
      ? this.mutate(query, vars)
      : this.read(query, vars);
    if (lost) {
      this.loseAnswer = false;
      return Promise.reject(new Error("connection reset"));
    }
    return Promise.resolve(http(200, answer));
  };

  add(over: Partial<FakeIssue>): FakeIssue {
    const number = this.issues.length + 1;
    const repo = over.repo ?? "me/work";
    const issue: FakeIssue = {
      id: `I_${number}`,
      number,
      url: `https://github.com/${repo}/issues/${number}`,
      repo,
      title: "",
      body: "",
      status: "Backlog",
      open: true,
      parent: null,
      author: "me",
      ...over,
    };
    this.issues.push(issue);
    return issue;
  }

  titled(words: string): FakeIssue {
    const found = this.issues.filter((i) => i.title.includes(words));
    if (found.length !== 1) {
      throw new Error(`${found.length} issues titled ${words}`);
    }
    return found[0]!;
  }

  private repo(name: string) {
    const r = this.repos.get(name);
    return r
      ? {
          id: `R_${name}`,
          nameWithOwner: name,
          visibility: r.visibility,
          hasIssuesEnabled: true,
          isArchived: false,
          viewerPermission: r.permission,
          planningStatuses: {
            nodes: STATUSES.map(([n, key, state]) => ({
              id: `S_${n}`,
              name: n,
              category: { key, state },
            })),
          },
          issues: {
            nodes: this.issues
              .filter((i) => i.repo === name)
              .toReversed()
              .map((i) => this.issue(i)),
          },
        }
      : null;
  }

  private issue(i: FakeIssue | undefined) {
    return i
      ? {
          id: i.id,
          url: i.url,
          body: i.body,
          repository: { id: `R_${i.repo}`, nameWithOwner: i.repo },
          parent: i.parent ? { id: i.parent } : null,
          status: { id: `S_${i.status}` },
          viewerDidAuthor: i.author === "me",
          subIssuesSummary: {
            total:
              this.extraSubIssues +
              this.issues.filter((c) => c.parent === i.id).length,
          },
        }
      : null;
  }

  private read(query: string, vars: Vars): unknown {
    if (query.startsWith("query SyncBoard")) {
      return this.boardScope
        ? { data: { owner: { projectV2: { id: "B_1" } } } }
        : {
            data: { owner: null },
            errors: [{ type: "INSUFFICIENT_SCOPES", message: "scopes" }],
          };
    }
    const byId = this.issues.find((i) => i.id === vars.id);
    if (query.startsWith("query SyncParent")) {
      return { data: { parent: this.issue(byId) } };
    }
    const name = `${vars.owner}/${vars.name}`;
    const repository = this.repo(name);
    if (!repository) {
      return {
        data: { repository: null },
        errors: [
          {
            type: "NOT_FOUND",
            message: `Could not resolve to a Repository with the name '${name}'.`,
          },
        ],
      };
    }
    const found = vars.url ? this.issues.find((i) => i.url === vars.url) : byId;
    return {
      data: { repository, issue: this.issue(found) },
      ...(vars.id && !found
        ? {
            errors: [
              {
                type: "NOT_FOUND",
                message: `Could not resolve to a node with the global id of '${vars.id}'`,
              },
            ],
          }
        : {}),
    };
  }

  private mutate(query: string, vars: Vars): unknown {
    const data: Record<string, unknown> = {};
    for (const m of query.matchAll(/(\w+)\(input:\{([^}]*)\}\)/g)) {
      const field = m[1]!;
      const input: Vars = {};
      for (const pair of m[2]!.split(",")) {
        const [key = "", value = ""] = pair.split(":");
        const name = value.replace(/[[\]$]/g, "");
        input[key] = value.includes("$") ? vars[name]! : value;
      }
      this.writes.push(field);
      data[field] = this.apply(field, input);
    }
    return { data };
  }

  private apply(field: string, input: Vars): unknown {
    const get = (id: string | undefined) => {
      const issue = this.issues.find((i) => i.id === id);
      if (!issue) {
        throw new Error(`no issue ${id}`);
      }
      return issue;
    };
    switch (field) {
      case "createIssue": {
        const issue = this.add({
          repo: input.repositoryId!.slice(2),
          title: input.title,
          body: input.body,
          parent: input.parentIssueId ?? null,
        });
        this.setStatus(issue, input.statusId);
        if (input.projectV2Ids) {
          this.board.push(issue.id);
        }
        return { issue: { id: issue.id, url: issue.url } };
      }
      case "updateIssue": {
        const issue = get(input.id);
        issue.title = input.title ?? issue.title;
        issue.body = input.body ?? issue.body;
        this.setStatus(issue, input.statusId);
        return { issue: { id: issue.id } };
      }
      case "addSubIssue":
        get(input.subIssueId).parent = input.issueId!;
        return {};
      case "removeSubIssue":
        get(input.subIssueId).parent = null;
        return {};
      case "addProjectV2ItemById":
        if (!this.board.includes(input.contentId!)) {
          this.board.push(input.contentId!);
        }
        return {};
      default:
        throw new Error(`the fake has no mutation ${field}`);
    }
  }

  private setStatus(issue: FakeIssue, id: string | undefined): void {
    const status = STATUSES.find(([name]) => `S_${name}` === id);
    if (status) {
      issue.status = status[0];
      issue.open = status[2] === "OPEN";
    }
  }
}

// What `gh api -i` prints for a GraphQL answer.
export function http(
  status: number,
  body: unknown,
  headers: Record<string, string | number> = {},
): GhRaw {
  const head = [
    `HTTP/2.0 ${status} X`,
    ...Object.entries({
      "X-Ratelimit-Resource": "graphql",
      ...headers,
    }).map(([k, v]) => `${k}: ${v}`),
  ];
  return {
    code: status < 300 ? 0 : 1,
    stdout: `${head.join("\r\n")}\r\n\r\n${JSON.stringify(body)}`,
    stderr: "",
  };
}
