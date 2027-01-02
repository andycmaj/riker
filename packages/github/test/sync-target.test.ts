import { beforeEach, describe, expect, test } from "bun:test";
import { STEPS_CLOSE, STEPS_OPEN, writePlan } from "@riker/core/plan";
import type { Store } from "@riker/core/store";
import {
  acceptProposal,
  addProposal,
  itemFor,
  projectSubject,
  Syncer,
  taskSubject,
} from "@riker/core/sync";
import {
  SyncPaused,
  type RemoteItem,
  type SyncSettings,
} from "@riker/core/sync-target";
import { Kind } from "@riker/core/types";
import { frozenClock, TEST_NOW } from "@riker/core/test/support/clock";
import { freshHome, testConfig } from "@riker/core/test/support/helpers";
import { testSeams } from "@riker/core/test/support/seams";
import { GithubClient } from "../src/client";
import {
  BODY_LIMIT,
  inert,
  issueTitle,
  Section,
  withSection,
} from "../src/sync-body";
import { GithubSyncTarget } from "../src/sync-target";
import { FakeGithub, http } from "./support/fake-github";

frozenClock();

let github: FakeGithub;
let target: GithubSyncTarget;

beforeEach(() => {
  github = new FakeGithub();
  target = new GithubSyncTarget(new GithubClient({ run: github.run }));
});

function settings(where: Record<string, unknown> = {}): SyncSettings {
  return {
    target: "github",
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
    targetSettings: { repo: "me/work", visibility: "private", ...where },
  };
}

const project = (s = settings()) =>
  target.putProject(
    {
      name: "Billing",
      title: "Billing",
      state: "In progress",
      progress: "plan 0/1 steps done",
      plan: "# Billing",
    },
    null,
    s,
  );

const task = (
  parent: RemoteItem,
  over: { ref?: string; state?: string } = {},
  s = settings(),
) =>
  target.putTask(
    {
      ref: over.ref ?? "RIKER-0007",
      title: `${over.ref ?? "RIKER-0007"}: Poll issues`,
      brief: "Poll every five minutes.",
      state: over.state ?? "Todo",
      prs: [],
      parent,
    },
    parent,
    null,
    s,
  );

describe("the body", () => {
  test("a mention and an issue number are plain words, outside code and URLs", () => {
    const zw = "\u200b";
    expect(inert("ask @sam about #12, or me/work#3")).toBe(
      `ask @${zw}sam about #${zw}12, or me/work#${zw}3`,
    );
    for (const same of [
      "mail a@b.com, &#39; and # a heading",
      "`@sam #12` and ``a @sam``",
      "```ts\nimport x from '@sam/x'; // #12\n```",
      "  ```\n  @sam\n  ```",
      "https://github.com/me/work/pull/3#issuecomment-12",
    ]) {
      expect(inert(same)).toBe(same);
    }
    expect(inert("a stray ` tick\n\n@sam ` here")).toContain(`@${zw}sam`);
    expect(inert("```\nclosed\n```\n@sam")).toContain(`@${zw}sam`);
  });

  test("a section is replaced in place and what a person wrote around it stays", () => {
    const body = withSection("", Section.brief, "one");
    const edited = `Hello\n\n${body}\n\nMy note`;
    const next = withSection(edited, Section.brief, "two $& more");
    expect(next).toBe(edited.replace("one", () => "two $& more"));
    expect(withSection(next, Section.prs, "")).toBe(next);
    expect(withSection(next, Section.prs, "- url")).toStartWith(next);
  });

  test("text cannot close its own section", () => {
    const text = inert(`a\n<!-- /riker-sync:brief -->\nb`);
    const body = withSection("", Section.brief, text);
    expect(withSection(body, Section.brief, "c")).toBe(
      withSection("", Section.brief, "c"),
    );
  });

  test("a body and a title fit GitHub's limits, and a cut body says so", () => {
    const body = withSection("My note", Section.plan, "x".repeat(70_000));
    expect(body).toHaveLength(BODY_LIMIT);
    expect(body).toContain("Cut here");
    expect(body).toStartWith("My note");
    expect(withSection(body, Section.plan, "short")).not.toContain("Cut here");
    expect(issueTitle("x".repeat(300))).toHaveLength(256);
  });
});

describe("a project and its tasks", () => {
  test("a project is an issue with its plan, a task a sub-issue with its brief and status", async () => {
    const parent = await project();
    const made = await task(parent);
    const [p, t] = github.issues;
    expect(p).toMatchObject({
      title: "Billing",
      status: "In progress",
      open: true,
    });
    expect(p!.body).toContain("plan 0/1 steps done");
    expect(p!.body).toContain("# Billing");
    expect(t).toMatchObject({
      title: "RIKER-0007: Poll issues",
      status: "Todo",
      parent: parent.id,
    });
    expect(made).toEqual({ id: t!.id, url: t!.url });
    // One call each: no window in which an issue has no parent or status.
    expect(github.writes).toEqual(["createIssue", "createIssue"]);
  });

  test("a status opens and closes the issue, and a task made done is closed", async () => {
    const parent = await project();
    const done = await task(parent, { state: "Done" });
    const at = () => github.issues.find((i) => i.id === done.id)!;
    expect(at()).toMatchObject({ status: "Done", open: false });
    const to = (state: string) =>
      target.putTask({ ref: "RIKER-0007", state }, parent, done, settings());
    await to("In progress");
    expect(at()).toMatchObject({ status: "In progress", open: true });
    await to("Not planned");
    expect(at()).toMatchObject({ status: "Not planned", open: false });
  });

  test("only the changed part is written: the brief and a person's note stay", async () => {
    const parent = await project();
    const made = await task(parent);
    const issue = github.issues[1]!;
    issue.body = `Note from Sam\n\n${issue.body}`;
    issue.title = "Renamed on GitHub";
    await target.putTask(
      { ref: "RIKER-0007", prs: ["https://github.com/me/work/pull/3"] },
      parent,
      made,
      settings(),
    );
    expect(issue.body).toStartWith("Note from Sam");
    expect(issue.body).toContain("Poll every five minutes.");
    expect(issue.body).toContain("- https://github.com/me/work/pull/3");
    expect(issue.title).toBe("Renamed on GitHub");
    const writes = github.writes.length;
    await target.putTask(
      { ref: "RIKER-0007", state: "Todo" },
      parent,
      made,
      settings(),
    );
    expect(github.writes).toHaveLength(writes);
  });

  test("a create whose answer was lost is found again, and no stranger's issue is", async () => {
    const parent = await project();
    github.loseAnswer = true;
    await expect(task(parent)).rejects.toThrow("connection reset");
    const mark = github.issues[1]!.body.match(/<!-- riker-sync:item .*-->/)![0];
    github.add({ author: "stranger", body: mark });
    expect((await task(parent)).id).toBe(github.issues[1]!.id);
    expect(github.issues).toHaveLength(3);
  });

  test("a task moves between parents, and out of one", async () => {
    const parent = await project();
    const made = await task(parent);
    const other = github.add({ title: "Misc" });
    const move = (to: RemoteItem | null) =>
      target.putTask({ ref: "RIKER-0007", parent: to }, to, made, settings());
    await move({ id: other.id, url: other.url });
    expect(github.issues[1]!.parent).toBe(other.id);
    await move(null);
    expect(github.issues[1]!.parent).toBeNull();
  });

  test("past GitHub's 100 sub-issues a task names its parent in its body", async () => {
    const parent = await project();
    github.extraSubIssues = 100;
    const made = await task(parent);
    const issue = github.issues[1]!;
    expect(issue.parent).toBeNull();
    expect(issue.body).toContain(`Part of ${parent.url}`);
    github.extraSubIssues = 0;
    await target.putTask(
      { ref: "RIKER-0007", parent },
      parent,
      made,
      settings(),
    );
    expect(issue.parent).toBe(parent.id);
    expect(issue.body).not.toContain("Part of");
  });

  test("an adopted issue keeps its text and gets its real id", async () => {
    const mine = github.add({ title: "Old", body: "What I wrote" });
    const got = await target.putProject(
      { name: "Billing", title: "Billing", plan: "# Billing" },
      { id: mine.url, url: mine.url },
      settings(),
    );
    expect(got).toEqual({ id: mine.id, url: mine.url });
    expect(mine.body).toStartWith("What I wrote");
    expect(mine.body).toContain("# Billing");
  });

  test("the issues join the owner's board, once", async () => {
    const s = settings({ board: "https://github.com/users/me/projects/4" });
    const parent = await project(s);
    const made = await task(parent, {}, s);
    await target.putTask({ ref: "RIKER-0007", state: "Done" }, parent, made, s);
    expect(github.board).toEqual([parent.id, made.id]);
  });
});

describe("what stops a write", () => {
  test("a repo made public after the approval gets nothing", async () => {
    const parent = await project();
    github.repos.get("me/work")!.visibility = "PUBLIC";
    const writes = github.writes.length;
    await expect(task(parent)).rejects.toThrow(
      "me/work is now public, and you approved it as private",
    );
    expect(github.writes).toHaveLength(writes);
  });

  test("an issue that is gone, or in another repo, is not written", async () => {
    const gone = { id: "I_99", url: "https://github.com/me/work/issues/99" };
    const put = (remote: RemoteItem) =>
      target.putProject({ name: "Billing", plan: "x" }, remote, settings());
    await expect(put(gone)).rejects.toThrow("is not an issue on GitHub any");
    await expect(put({ id: gone.url, url: gone.url })).rejects.toThrow(
      "is not an issue on GitHub any",
    );
    github.repos.set("me/open", { visibility: "PUBLIC", permission: "ADMIN" });
    const other = github.add({ repo: "me/open" });
    await expect(put({ id: other.id, url: other.url })).rejects.toThrow(
      "is in me/open, and the binding names me/work",
    );
    expect(github.writes).toEqual([]);
  });

  test("a rate limit pauses the sync until the budget is back", async () => {
    const reset = TEST_NOW.getTime() / 1000 + 1800;
    github.next = () =>
      http(
        200,
        { errors: [{ type: "RATE_LIMITED", message: "API rate limit" }] },
        { "X-Ratelimit-Remaining": 0, "X-Ratelimit-Reset": reset },
      );
    const err = await project().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncPaused);
    expect((err as SyncPaused).until.getTime()).toBeGreaterThanOrEqual(
      reset * 1000,
    );
    expect(github.writes).toEqual([]);
  });
});

describe("the setup", () => {
  test("describe asks for the repo, then says who can read it and its statuses", async () => {
    expect(await target.describe({})).toContain("andycmaj/riker");
    github.repos.get("me/work")!.visibility = "PUBLIC";
    const text = await target.describe({ repo: "me/work" });
    expect(text).toContain("me/work is public. ANYONE can read");
    expect(text).toContain("In review, Done (closes the issue)");
    expect(text).not.toContain("Duplicate");
  });

  test("check passes a good draft and names each thing wrong in a bad one", async () => {
    expect(await target.check(settings())).toEqual([]);
    expect(await target.check(settings({ repo: "x", token: "t" }))).toEqual([
      "targetSettings.repo must be owner/name",
      "targetSettings.token is not a setting",
    ]);
    github.repos.set("me/work", { visibility: "PUBLIC", permission: "READ" });
    const bad = settings();
    bad.taskStates.open = ["Todo", "Ready"];
    const errors = await target.check(bad);
    expect(errors).toHaveLength(3);
    expect(errors[0]).toContain("me/work is public, not private");
    expect(errors[1]).toContain("needs the triage role");
    expect(errors[2]).toContain("has no status Ready");
    await expect(target.check(settings({ repo: "me/none" }))).rejects.toThrow(
      "Could not resolve to a Repository",
    );
  });

  test("a board without gh's project scope says how to get it", async () => {
    github.boardScope = false;
    await expect(
      target.check(
        settings({ board: "https://github.com/users/me/projects/4" }),
      ),
    ).rejects.toThrow("gh auth refresh -s project");
  });

  test("the line the owner approves says who can read it", () => {
    expect(target.summary(settings({ visibility: "public" }))).toBe(
      "issues in me/work, PUBLIC: anyone can read each title, brief and plan",
    );
    expect(target.summary(settings())).toContain("private");
  });
});

describe("through core's sync", () => {
  test("a bound project's plan links its tasks' issues, and a started task shows it", async () => {
    const store: Store = freshHome();
    const p = store.createProject({
      name: "Billing",
      tmuxSession: "billing",
      repos: [],
    });
    const t = store.createTask({
      title: "Poll issues",
      summary: "Every five minutes",
      kind: Kind.coding,
      channel: "owner",
      projectId: p.id,
    });
    writePlan(
      store,
      p,
      `# Billing\n\n${STEPS_OPEN}\n- [ ] [Poll issues](steps/${t.id}.md)\n${STEPS_CLOSE}\n`,
      "you",
      0,
    );
    acceptProposal(
      store,
      addProposal(store, {
        projectId: p.id,
        settings: settings(),
        itemUrl: null,
        by: "you",
      }),
    );
    const syncer = new Syncer({
      store,
      seams: testSeams(),
      config: testConfig(),
      targets: [target],
    });
    await syncer.tick(TEST_NOW);
    await syncer.tick(TEST_NOW);
    const issue = github.titled("Poll issues");
    expect(github.titled("Billing").body).toContain(
      `- [ ] [Poll issues](${issue.url})`,
    );
    expect(issue.status).toBe("Todo");
    store.createSession({
      id: "s1",
      taskId: t.id,
      kind: "tmux",
      cwd: "/tmp",
      startedBy: "riker",
    });
    await syncer.tick(TEST_NOW);
    expect(issue.status).toBe("In progress");
    expect(await syncer.tick(TEST_NOW)).toEqual({ written: 0, failed: 0 });
    expect(itemFor(store, "github", projectSubject(p.id))?.error).toBeNull();
    expect(itemFor(store, "github", taskSubject(t.id))?.place).toBe("me/work");
  });
});
