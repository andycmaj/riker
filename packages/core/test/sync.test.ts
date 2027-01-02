import { beforeEach, describe, expect, test } from "bun:test";
import { writePlan, writeStepFile, STEPS_CLOSE, STEPS_OPEN } from "../src/plan";
import { SyncPaused, type SyncSettings } from "../src/sync-target";
import type { Store } from "../src/store";
import {
  acceptProposal,
  addProposal,
  bindingFor,
  IGNORED,
  itemFor,
  parseSettings,
  projectSubject,
  rejectProposal,
  renderPlan,
  SYNC_STATES,
  Syncer,
  taskSubject,
  tasksInScope,
  unbind,
} from "../src/sync";
import { Kind, TaskStatus, type ProjectRow, type TaskRow } from "../src/types";
import type { Thought } from "../src/brain";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
import { frozenClock } from "./support/clock";
import { FakeTarget } from "./support/fake-sync-target";
import { testSeams } from "./support/seams";

const NOW = frozenClock(new Date("2026-12-20T12:00:00.000Z"));

let store: Store;
let brainCalls: Thought[];
let pickAnswer: { choice: string; reason: string } | null;

beforeEach(() => {
  store = freshHome();
  pickAnswer = null;
  brainCalls = fakeBrain(() => pickAnswer);
});

const AT = NOW;
const later = (ms: number) => new Date(AT.getTime() + ms);

const TASK_STATES: Record<string, string | string[]> = Object.fromEntries(
  SYNC_STATES.map((s) => [s, s === "open" ? "Todo" : "Doing"]),
);

function settings(over: Partial<SyncSettings> = {}): SyncSettings {
  return {
    target: "fake",
    taskStates: { ...TASK_STATES, done: "Done", dropped: "Done" },
    projectStates: { active: "Doing", done: "Done", archived: IGNORED },
    targetSettings: {},
    ...over,
  };
}

function project(name = "Billing"): ProjectRow {
  return store.createProject({
    name,
    tmuxSession: name.toLowerCase(),
    repos: [],
  });
}

function task(
  p: ProjectRow,
  title: string,
  over: Partial<TaskRow> = {},
): TaskRow {
  const t = store.createTask({
    title,
    summary: `${title} summary`,
    kind: Kind.coding,
    channel: "owner",
    projectId: p.id,
  });
  if (Object.keys(over).length) {
    store.updateTask(t.id, over);
  }
  return store.getTask(t.id)!;
}

function session(t: TaskRow): void {
  store.createSession({
    id: `s${t.id}`,
    taskId: t.id,
    kind: "tmux",
    cwd: "/tmp",
    startedBy: "riker",
  });
}

function bound(
  p: ProjectRow,
  s = settings(),
  itemUrl: string | null = null,
): void {
  const id = addProposal(store, {
    projectId: p.id,
    settings: s,
    itemUrl,
    by: "you",
  });
  expect(acceptProposal(store, id)).not.toBeNull();
}

function syncer(target: FakeTarget): Syncer {
  return new Syncer({
    store,
    seams: testSeams(),
    config: testConfig(),
    targets: [target],
  });
}

describe("settings", () => {
  test("every Riker state must be mapped, to a state, a list or ignored", () => {
    const ok = parseSettings(JSON.stringify(settings()), ["fake"]);
    expect(ok.ok).toBe(true);
    const missing = settings();
    delete missing.taskStates.review;
    const bad = parseSettings(
      JSON.stringify({
        ...missing,
        projectStates: { active: ["Doing"], done: "", archived: 3 },
        extra: 1,
      }),
      ["fake"],
    );
    expect(bad).toEqual({
      ok: false,
      errors: [
        "taskStates.review is not mapped",
        "projectStates.active: a list needs two or more states",
        "projectStates.done is empty",
        "projectStates.archived must be a state or a list of states",
        "extra is not a settings key",
      ],
    });
  });

  test("a target this Riker does not have, and ignored inside a list, are refused", () => {
    const out = parseSettings(
      JSON.stringify(
        settings({
          target: "linear",
          taskStates: { ...TASK_STATES, done: ["Done", IGNORED] },
        }),
      ),
      ["fake"],
    );
    expect(out.ok).toBe(false);
    expect(out.ok ? [] : out.errors).toEqual([
      "target must be one of: fake",
      "taskStates.done: ignored is an entry, not a choice",
    ]);
  });
});

describe("proposals", () => {
  test("nothing is bound until a proposal is accepted; a newer one replaces an open one", () => {
    const p = project();
    const first = addProposal(store, {
      projectId: p.id,
      settings: settings(),
      itemUrl: null,
      by: "setup",
    });
    expect(bindingFor(store, p.id)).toBeNull();
    const second = addProposal(store, {
      projectId: p.id,
      settings: settings(),
      itemUrl: null,
      by: "setup",
    });
    expect(acceptProposal(store, first)).toBeNull();
    expect(acceptProposal(store, second)).not.toBeNull();
    expect(bindingFor(store, p.id)?.target).toBe("fake");
    expect(rejectProposal(store, second)).toBe(false);
  });
});

describe("scope", () => {
  test("open tasks, tasks the plan links in any state, and tasks closed after the binding", () => {
    const p = project();
    const open = task(p, "Open one");
    const closedBefore = task(p, "Closed before", {
      status: TaskStatus.done,
      closed_at: "2026-12-01T00:00:00.000Z",
    });
    const linkedClosed = task(p, "Linked and closed", {
      status: TaskStatus.done,
      closed_at: "2026-12-01T00:00:00.000Z",
    });
    const closedAfter = task(p, "Closed after", {
      status: TaskStatus.dropped,
      closed_at: "2026-12-15T00:00:00.000Z",
    });
    store.createTask({
      title: "Riker asks",
      kind: Kind.system,
      channel: "owner",
      projectId: p.id,
    });
    writePlan(
      store,
      p,
      `# Billing\n\n${STEPS_OPEN}\n- [x] [Linked](steps/${linkedClosed.id}.md)\n${STEPS_CLOSE}\n`,
      "you",
      0,
    );
    const ids = tasksInScope(
      store,
      store.getProject(p.id)!,
      "2026-12-10T00:00:00.000Z",
    ).map((t) => t.id);
    expect(ids).toEqual([open.id, linkedClosed.id, closedAfter.id]);
    expect(ids).not.toContain(closedBefore.id);
  });
});

describe("the plan for a target", () => {
  test("briefs under their steps, task links as item URLs, no link without an item", () => {
    const p = project();
    const a = task(p, "Poll issues");
    const b = task(p, "Parse labels");
    writePlan(
      store,
      p,
      [
        "# Billing",
        "",
        "Invoices onto Stripe. Design: [doc](https://example.com/design)",
        "",
        STEPS_OPEN,
        `- [ ] [Poll issues](steps/${a.id}.md)`,
        `- [ ] Parse labels [work](task:${b.id})`,
        STEPS_CLOSE,
        "",
      ].join("\n"),
      "you",
      0,
    );
    writeStepFile(store, p, a.id, "What to change\nPoll every five minutes.");
    const text = renderPlan(store, store.getProject(p.id)!, (id) =>
      id === a.id ? "https://tracker.example/i/7" : null,
    );
    expect(text).toContain("- [ ] [Poll issues](https://tracker.example/i/7)");
    expect(text).toContain(
      "- [ ] [Poll issues](https://tracker.example/i/7)\n\n  What to change\n  Poll every five minutes.",
    );
    expect(text).toContain("- [ ] Parse labels work");
    expect(text).toContain("[doc](https://example.com/design)");
    expect(text).not.toContain("steps/");
    expect(text).not.toContain("task:");
  });
});

describe("the tick", () => {
  test("an unbound project writes nothing", async () => {
    const p = project();
    task(p, "Open one");
    const target = new FakeTarget();
    expect(await syncer(target).tick(AT)).toEqual({ written: 0, failed: 0 });
    expect(target.projects).toEqual([]);
  });

  test("an adopted item goes out with its URL as the id; the id the target resolves is used from then on", async () => {
    const p = project();
    task(p, "Poll issues");
    const url = "https://tracker.example/board/9";
    bound(p, settings(), url);
    const target = new FakeTarget();
    const s = syncer(target);
    await s.tick(AT);
    expect(target.projects[0].remote).toEqual({ id: url, url });
    const resolved = { id: "node-1", url };
    expect(itemFor(store, "fake", projectSubject(p.id))?.remote).toEqual(
      resolved,
    );
    expect(target.tasks[0].parent).toEqual(resolved);

    store.setProjectDone(p.id, true);
    await s.tick(later(1000));
    expect(target.projects[1]).toEqual({
      fields: { name: "Billing", state: "Done" },
      remote: resolved,
    });
  });

  test("the project first, then its tasks under it, then the plan again with their links", async () => {
    const p = project();
    const t = task(p, "Poll issues");
    writePlan(
      store,
      p,
      `# Billing\n\nWhat it is for.\n\n${STEPS_OPEN}\n- [ ] [Poll issues](steps/${t.id}.md)\n${STEPS_CLOSE}\n`,
      "you",
      0,
    );
    bound(p);
    const target = new FakeTarget();
    const s = syncer(target);
    expect(await s.tick(AT)).toEqual({ written: 2, failed: 0 });
    expect(target.projects[0]).toMatchObject({
      remote: null,
      fields: {
        name: "Billing",
        title: "Billing",
        state: "Doing",
        description: "What it is for.",
        progress: "plan 0/1 steps done",
      },
    });
    expect(target.projects[0].fields.plan).toContain("- [ ] Poll issues");
    expect(target.tasks[0]).toEqual({
      fields: {
        ref: `RIKER-${String(t.id).padStart(4, "0")}`,
        title: `RIKER-${String(t.id).padStart(4, "0")}: Poll issues`,
        brief: "Poll issues summary",
        state: "Todo",
        prs: [],
        parent: { id: "i1", url: "https://tracker.example/i/1" },
      },
      parent: { id: "i1", url: "https://tracker.example/i/1" },
      remote: null,
    });
    expect(store.linksForTask(t.id).map((l) => l.url)).toContain(
      "https://tracker.example/i/2",
    );

    expect(await s.tick(later(1000))).toEqual({ written: 1, failed: 0 });
    expect(target.projects[1]).toEqual({
      fields: {
        name: "Billing",
        plan: expect.stringContaining(
          "[Poll issues](https://tracker.example/i/2)",
        ),
      },
      remote: { id: "i1", url: "https://tracker.example/i/1" },
    });
    expect(await s.tick(later(2000))).toEqual({ written: 0, failed: 0 });
  });

  test("only a changed field goes out, and the state through the map", async () => {
    const p = project();
    const t = task(p, "Poll issues");
    bound(p);
    const target = new FakeTarget();
    const s = syncer(target);
    await s.tick(AT);
    store.updateTask(t.id, {
      status: TaskStatus.done,
      closed_at: "2026-12-20T13:00:00.000Z",
    });
    await s.tick(later(1000));
    expect(target.tasks.at(-1)?.fields).toEqual({
      ref: `RIKER-${String(t.id).padStart(4, "0")}`,
      state: "Done",
    });
    store.updateTask(t.id, { title: "Poll issues often" });
    await s.tick(later(2000));
    expect(target.tasks.at(-1)?.fields).toEqual({
      ref: `RIKER-${String(t.id).padStart(4, "0")}`,
      title: `RIKER-${String(t.id).padStart(4, "0")}: Poll issues often`,
    });
  });

  test("a task's state is its lifecycle: the agent working changes nothing", async () => {
    const p = project();
    const t = task(p, "Poll issues");
    session(t);
    bound(p);
    const target = new FakeTarget();
    const s = syncer(target);
    await s.tick(AT);
    for (const agent_state of ["working", "waiting", "idle"] as const) {
      store.updateTask(t.id, { agent_state });
      expect(await s.tick(later(1000))).toEqual({ written: 0, failed: 0 });
    }
  });

  test("a coding task is started once its agent ran, blocked or not; other work and a merged task are not", async () => {
    const p = project();
    const started = task(p, "Started");
    const blocked = task(p, "Blocked");
    const fresh = task(p, "Fresh");
    const general = task(p, "General", { kind: Kind.general });
    const merged = task(p, "Merged", { merged_at: AT.toISOString() });
    store.addBlocker(blocked.id, fresh.id, "you");
    for (const t of [started, blocked, general, merged]) {
      session(t);
    }
    bound(
      p,
      settings({
        taskStates: Object.fromEntries(SYNC_STATES.map((s) => [s, s])),
      }),
    );
    const target = new FakeTarget();
    await syncer(target).tick(AT);
    expect(target.tasks.map((w) => w.fields.state)).toEqual([
      "started",
      "started",
      "open",
      "open",
      "merged",
    ]);
  });

  test("a binding to another place writes every item anew there, and the old adopted item is not adopted again", async () => {
    const p = project();
    const t = task(p, "Poll issues");
    const url = "https://tracker.example/board/9";
    const at = (repo: string) => settings({ targetSettings: { repo } });
    bound(p, at("a"), url);
    const target = new FakeTarget();
    target.place = (s) => String(s.targetSettings.repo);
    const s = syncer(target);
    await s.tick(AT);
    const first = itemFor(store, "fake", taskSubject(t.id))!.remote;

    unbind(store, p.id);
    bound(p, at("b"), null);
    store.db.query("UPDATE sync_bindings SET item_url = ?").run(url);
    expect(await s.tick(later(1000))).toEqual({ written: 2, failed: 0 });
    expect(target.projects.at(-1)).toMatchObject({
      remote: null,
      fields: { title: "Billing", state: "Doing" },
    });
    expect(target.tasks.at(-1)).toMatchObject({
      remote: null,
      fields: { brief: "Poll issues summary", state: "Todo" },
    });
    const second = itemFor(store, "fake", taskSubject(t.id))!;
    expect(second.place).toBe("b");
    expect(second.remote).not.toEqual(first);
    expect(await s.tick(later(2000))).toEqual({ written: 0, failed: 0 });
  });

  test("ignored writes no state; the project's done is the owner's mark", async () => {
    const p = project();
    bound(
      p,
      settings({
        projectStates: { active: IGNORED, done: "Done", archived: IGNORED },
      }),
    );
    const target = new FakeTarget();
    const s = syncer(target);
    await s.tick(AT);
    expect(target.projects[0].fields.state).toBeUndefined();
    expect(store.setProjectDone(p.id, true)).toBe(true);
    await s.tick(later(1000));
    expect(target.projects.at(-1)?.fields).toEqual({
      name: "Billing",
      state: "Done",
    });
  });

  test("a list entry asks the model once per state, and never takes an answer outside the list", async () => {
    const p = project();
    const t = task(p, "Poll issues");
    bound(
      p,
      settings({ taskStates: { ...TASK_STATES, open: ["Todo", "Backlog"] } }),
    );
    const target = new FakeTarget();
    const s = syncer(target);
    pickAnswer = { choice: "Backlog", reason: "not started" };
    await s.tick(AT);
    expect(target.tasks[0].fields.state).toBe("Backlog");
    expect(brainCalls).toHaveLength(1);
    expect(brainCalls[0].model).toBe("haiku");
    expect(itemFor(store, "fake", taskSubject(t.id))?.pick).toEqual({
      state: "open",
      choice: "Backlog",
      reason: "not started",
    });
    store.updateTask(t.id, { title: "Poll issues often" });
    await s.tick(later(1000));
    expect(brainCalls).toHaveLength(1);

    const u = task(p, "Parse labels");
    pickAnswer = { choice: "Done", reason: "made up" };
    await s.tick(later(2000));
    expect(
      target.tasks.find((w) => w.fields.title?.includes("Parse labels"))?.fields
        .state,
    ).toBeUndefined();
    expect(itemFor(store, "fake", taskSubject(u.id))?.pick).toBeNull();
  });

  test("a changed map writes the state again where its value moved", async () => {
    const p = project();
    const t = task(p, "Poll issues");
    bound(p);
    const target = new FakeTarget();
    const s = syncer(target);
    await s.tick(AT);
    bound(p, settings({ taskStates: { ...TASK_STATES, open: "Ready" } }));
    await s.tick(later(1000));
    expect(target.tasks.at(-1)?.fields).toEqual({
      ref: `RIKER-${String(t.id).padStart(4, "0")}`,
      state: "Ready",
    });
  });

  test("a failed write backs off on its own item and is sent whole once it works", async () => {
    const p = project();
    task(p, "Poll issues");
    bound(p);
    const target = new FakeTarget();
    const s = syncer(target);
    target.fail = new Error("tracker down");
    expect(await s.tick(AT)).toEqual({ written: 0, failed: 1 });
    const item = itemFor(store, "fake", projectSubject(p.id));
    expect(item).toMatchObject({ error: "tracker down", attempts: 1 });
    target.fail = null;
    expect(await s.tick(later(1000))).toEqual({ written: 0, failed: 0 });
    expect(await s.tick(later(31_000))).toEqual({ written: 2, failed: 0 });
    expect(target.projects[0].fields).toMatchObject({
      title: "Billing",
      state: "Doing",
    });
    expect(itemFor(store, "fake", projectSubject(p.id))).toMatchObject({
      error: null,
      attempts: 0,
    });
  });

  test("a paused target waits whole until its time", async () => {
    const p = project();
    task(p, "Poll issues");
    bound(p);
    const target = new FakeTarget();
    const s = syncer(target);
    target.fail = new SyncPaused("rate limited", later(60_000));
    await s.tick(AT);
    target.fail = null;
    expect(s.pausedUntil("fake", later(1000))).toEqual(later(60_000));
    expect(await s.tick(later(1000))).toEqual({ written: 0, failed: 0 });
    expect(await s.tick(later(61_000))).toEqual({ written: 2, failed: 0 });
  });

  test("writes per tick are capped; the rest wait for the next tick", async () => {
    const p = project();
    task(p, "One");
    task(p, "Two");
    task(p, "Three");
    bound(p);
    const target = new FakeTarget();
    target.writesPerTick = 2;
    const s = syncer(target);
    expect(await s.tick(AT)).toEqual({ written: 2, failed: 0 });
    expect(await s.tick(later(1000))).toEqual({ written: 2, failed: 0 });
  });

  test("a task moved to an unbound project loses its parent once", async () => {
    const p = project();
    const other = project("Misc");
    const t = task(p, "Poll issues");
    bound(p);
    const target = new FakeTarget();
    const s = syncer(target);
    await s.tick(AT);
    store.updateTask(t.id, { project_id: other.id });
    await s.tick(later(1000));
    expect(target.tasks.at(-1)).toMatchObject({
      fields: { ref: `RIKER-${String(t.id).padStart(4, "0")}`, parent: null },
      parent: null,
    });
    expect(itemFor(store, "fake", taskSubject(t.id))?.projectId).toBeNull();
    expect(await s.tick(later(2000))).toEqual({ written: 0, failed: 0 });
  });

  test("an unbind stops writes and keeps the items", async () => {
    const p = project();
    const t = task(p, "Poll issues");
    bound(p);
    const target = new FakeTarget();
    const s = syncer(target);
    await s.tick(AT);
    expect(unbind(store, p.id)).toBe(true);
    store.updateTask(t.id, { title: "Changed" });
    expect(await s.tick(later(1000))).toEqual({ written: 0, failed: 0 });
    expect(itemFor(store, "fake", taskSubject(t.id))?.remote).not.toBeNull();
  });
});
