import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_CONFIG, fileConfig, loadConfig } from "../src/config";
import { paths } from "../src/paths";
import { Engine } from "../src/engine";
import { movesHelp } from "../src/assistant";
import { codingBrief } from "../src/agents";
import { taskDetail } from "../src/lookup";
import {
  drainMoves,
  extraPositionals,
  MOVE_STALE_MS,
  MOVES,
  waitForMove,
} from "../src/moves";
import { EdgeKind } from "../src/edges";
import { type Store, taskRef } from "../src/store";
import { handleDone } from "../src/hooks";
import { Kind, MoveStatus, SessionKind, TaskStatus } from "../src/types";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Engine as EngineService } from "../src/engine-layer";
import { FakeMux } from "./support/fake-mux";
import { engineTest, runEngine } from "./support/effect";
import { fakeBrain, freshHome, testConfig, config } from "./support/helpers";
import { TEST_NOW, withClock } from "./support/clock";
import { testSeams, useMux } from "./support/seams";
import { runTimers, testTimers } from "./support/timers";

let store: Store;

let engine: Engine;
let fake: FakeMux;

beforeEach(() => {
  store = freshHome({
    repos: { "acme/api": "/src/api" },
  });
  fakeBrain(() => null);
  fake = new FakeMux();
  useMux(fake);
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

function ask(verb: string, args: Record<string, string>) {
  return store.enqueueMove(verb, args, "you");
}

describe("the moves bus", () => {
  test("a pending move runs once and records its result", async () => {
    const task = engine.desk.newTask("Fix the build", Kind.general);
    const move = ask("done", { task: taskRef(task.id) });
    expect(await engine.drainMoves()).toBe(1);
    expect(await engine.drainMoves()).toBe(0);
    const row = store.getMove(move.id)!;
    expect(row.status).toBe(MoveStatus.done);
    expect(row.result).toBe(`${taskRef(task.id)} marked done`);
    expect(store.getTask(task.id)!.status).toBe(TaskStatus.done);
  });

  test("done on work whose PR is open closes it and says the PR is not merged", async () => {
    const task = engine.desk.newTask("Fix the build", Kind.general);
    const url = "https://github.com/acme/api/pull/7";
    store.addEdge(task.id, EdgeKind.follows, "github:acme/api#7", "riker");
    store.setPrStatus({
      subject_key: "github:acme/api#7",
      repo: "acme/api",
      number: 7,
      url,
      state: "open",
      checks: "pass",
      review: "required",
      mergeable: "clean",
      queue: "none",
      queue_position: null,
      queue_reason: null,
      fetched_at: "",
      error: null,
    });
    const move = ask("done", { task: taskRef(task.id) });
    await engine.drainMoves();
    expect(store.getMove(move.id)!.result).toBe(
      `${taskRef(task.id)} marked done; PR #7 is open, not merged; reopen undoes it`,
    );
    expect(store.getTask(task.id)!.status).toBe(TaskStatus.done);
  });

  test("done on a branch with unmerged commits and no PR closes it and says so", async () => {
    const task = store.createTask({
      title: "Stream Deck",
      kind: Kind.coding,
      channel: "owner",
      repo: "acme/api",
      branch: "deck",
    });
    fake.ahead.set("deck", 4);
    const move = ask("done", { task: taskRef(task.id) });
    await engine.drainMoves();
    expect(store.getMove(move.id)!.result).toBe(
      `${taskRef(task.id)} marked done; Branch deck has 4 commits not merged; reopen undoes it`,
    );
  });

  test("two drains at once never run a move twice", async () => {
    const task = engine.desk.newTask("Ping Sam", Kind.general);
    ask("tell", { task: taskRef(task.id), text: "hello" });
    const [a, b] = await Promise.all([
      engine.drainMoves(),
      engine.drainMoves(),
    ]);
    expect(a + b).toBe(1);
  });

  test("an unknown task, verb or missing arg fails with a reason", async () => {
    const task = engine.desk.newTask("Ping Sam", Kind.general);
    const noTask = ask("done", { task: "RIKER-0999" });
    const noVerb = ask("explode", {});
    const noArg = ask("remind", { task: taskRef(task.id) });
    await engine.drainMoves();
    expect(store.getMove(noTask.id)!.result).toBe("no task RIKER-0999");
    expect(store.getMove(noVerb.id)!.result).toStartWith("no move explode");
    expect(store.getMove(noArg.id)!.result).toBe("remind needs --days");
    for (const m of [noTask, noVerb, noArg]) {
      expect(store.getMove(m.id)!.status).toBe(MoveStatus.failed);
    }
  });

  test("a move older than a minute expires instead of running", () =>
    withClock(TEST_NOW, async () => {
      const task = engine.desk.newTask("Old ask", Kind.general);
      const move = ask("done", { task: taskRef(task.id) });
      await drainMoves(
        store,
        engine.desk,
        TEST_NOW.getTime() + MOVE_STALE_MS + 1,
      );
      expect(store.getMove(move.id)!.status).toBe(MoveStatus.failed);
      expect(store.getTask(task.id)!.status).toBe(TaskStatus.open);
    }));

  test("waiting gives up on a move nobody picks up, so it never runs later", () =>
    runTimers((timers) =>
      Effect.gen(function* () {
        const task = engine.desk.newTask("Nobody home", Kind.general);
        const move = ask("done", { task: taskRef(task.id) });
        const waiting = waitForMove(store, move.id, { timers });
        yield* TestClock.adjust("15 seconds");
        expect(store.getMove(move.id)!.status).toBe(MoveStatus.pending);
        yield* TestClock.adjust("100 millis");
        const row = yield* Effect.promise(() => waiting);
        expect(row.status).toBe(MoveStatus.failed);
        expect(row.result).toContain("is riker running");
        yield* Effect.promise(() => engine.drainMoves());
        expect(store.getTask(task.id)!.status).toBe(TaskStatus.open);
      }),
    ));

  test("waiting returns the result once the engine's next look has run it", () =>
    runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine, idle } = yield* EngineService;
        const timers = yield* testTimers;
        const task = engine.desk.newTask("Later", Kind.general);
        const move = ask("remind", { task: taskRef(task.id), days: "2" });
        const waiting = waitForMove(store, move.id, { timers });
        yield* TestClock.adjust("249 millis");
        yield* idle;
        expect(store.getMove(move.id)!.status).toBe(MoveStatus.pending);
        yield* TestClock.adjust("1 millis");
        yield* idle;
        expect(store.getMove(move.id)!.status).toBe(MoveStatus.done);
        yield* TestClock.adjust("100 millis");
        const row = yield* Effect.promise(() => waiting);
        expect(row.status).toBe(MoveStatus.done);
        expect(row.result).toStartWith(`${taskRef(task.id)} back on `);
      }).pipe(Effect.scoped),
    ));
});

// bun 1.3 reports rows changed by triggers in `.run().changes` (bun 1.4 does
// not), and every table has a table_versions trigger, so one UPDATE there
// says 2. Report changes the way bun 1.3 does whatever bun runs the tests.
describe("the moves bus when changes counts trigger rows (bun 1.3)", () => {
  // `run` is each statement's own property, and query() caches statements,
  // so wrap each one once as query() hands it out.
  // Called only through .call(this, ...) below.
  // oxlint-disable-next-line typescript/unbound-method
  const plainQuery = Database.prototype.query;
  const wrapped = new WeakSet<object>();
  beforeEach(() => {
    Database.prototype.query = function (this: Database, sql: string) {
      const statement = plainQuery.call(this, sql);
      if (wrapped.has(statement)) {
        return statement;
      }
      wrapped.add(statement);
      const plainRun = statement.run.bind(statement);
      const total = () =>
        (
          plainQuery.call(this, "SELECT total_changes() AS n").get() as {
            n: number;
          }
        ).n;
      statement.run = (...params: SQLQueryBindings[]) => {
        const before = total();
        const result = plainRun(...params);
        return { ...result, changes: total() - before };
      };
      return statement;
    } as typeof plainQuery;
  });
  afterEach(() => {
    Database.prototype.query = plainQuery;
  });

  test("the emulation counts the trigger's row", () => {
    const move = ask("done", { task: "RIKER-0001" });
    const result = store.db
      .query("UPDATE moves SET result = 'x' WHERE id = ?")
      .run(move.id);
    expect(result.changes).toBe(2);
  });

  test("a pending move still runs once and finishes", async () => {
    const task = engine.desk.newTask("Fix the build", Kind.general);
    const move = ask("done", { task: taskRef(task.id) });
    expect(await engine.drainMoves()).toBe(1);
    expect(store.getMove(move.id)!.status).toBe(MoveStatus.done);
    expect(store.getTask(task.id)!.status).toBe(TaskStatus.done);
  });

  test("two drains at once still never run a move twice", async () => {
    const task = engine.desk.newTask("Ping Sam", Kind.general);
    ask("tell", { task: taskRef(task.id), text: "hello" });
    const [a, b] = await Promise.all([
      engine.drainMoves(),
      engine.drainMoves(),
    ]);
    expect(a + b).toBe(1);
  });

  test("waiting still gives up on a move nobody picks up", () =>
    runTimers((timers) =>
      Effect.gen(function* () {
        const task = engine.desk.newTask("Nobody home", Kind.general);
        const move = ask("done", { task: taskRef(task.id) });
        const waiting = waitForMove(store, move.id, { timers });
        yield* TestClock.adjust("15100 millis");
        const row = yield* Effect.promise(() => waiting);
        expect(row.status).toBe(MoveStatus.failed);
        expect(row.result).toContain("is riker running");
      }),
    ));
});

describe("waiting on a move another claimer took", () => {
  test("sleeps between polls instead of spinning", () =>
    runTimers((timers) =>
      Effect.gen(function* () {
        const task = engine.desk.newTask("Taken", Kind.general);
        const move = ask("done", { task: taskRef(task.id) });
        // The waiter reads it pending, then loses the race to abandon it.
        const abandon = spyOn(store, "abandonMove").mockImplementation(
          () => false,
        );
        const reads = spyOn(store, "getMove");
        try {
          const waiting = waitForMove(store, move.id, {
            pickupMs: 0,
            runMs: 50,
            pollMs: 10,
            timers,
          });
          yield* TestClock.adjust("60 millis");
          const row = yield* Effect.promise(() => waiting);
          expect(row.result).toBe("still running: check riker");
          // At 0, 10, ... 60 ms; it may abandon from the second on.
          expect(reads).toHaveBeenCalledTimes(7);
          expect(abandon).toHaveBeenCalledTimes(6);
        } finally {
          abandon.mockRestore();
          reads.mockRestore();
        }
      }),
    ));
});

describe("start", () => {
  test("a coding task with no repo asks which, naming the known ones", async () => {
    const task = engine.desk.newTask("Add a flag", Kind.coding);
    const out = await engine.runMove("start", { task: taskRef(task.id) });
    expect(out.ok).toBe(false);
    expect(out.result).toContain("needs repo");
    expect(out.result).toContain("acme/api");
  });

  test("an unmapped repo asks where it is checked out", async () => {
    const task = engine.desk.newTask("Add a flag", Kind.coding);
    const out = await engine.runMove("start", {
      task: taskRef(task.id),
      repo: "acme/web",
    });
    expect(out.ok).toBe(false);
    expect(out.result).toContain("needs path");
    expect(store.getTask(task.id)!.repo).toBe("acme/web");
  });

  test("a coding task with a mapped repo starts in a worktree", async () => {
    const task = engine.desk.newTask("Add a flag", Kind.coding);
    const out = await engine.runMove("start", {
      task: taskRef(task.id),
      repo: "acme/api",
    });
    expect(out).toEqual({
      ok: true,
      result: expect.stringContaining(
        `started ${taskRef(task.id)}'s coding agent`,
      ),
    });
    expect(store.getTask(task.id)!.worktree).toBeTruthy();
  });

  test("--path never moves a repo whose checkout is still there", async () => {
    const task = engine.desk.newTask("Add a flag", Kind.coding);
    const out = await engine.runMove("start", {
      task: taskRef(task.id),
      repo: "acme/api",
      path: "/src/api.some-worktree",
    });
    expect(out.ok).toBe(true);
    expect(fake.worktrees[0].repoPath).toBe("/src/api");
  });

  test("a mapped checkout that is gone asks for a path, and --path replaces it", async () => {
    fake.gone.add("/src/api");
    const task = engine.desk.newTask("Add a flag", Kind.coding);
    const ref = taskRef(task.id);
    const out = await engine.runMove("start", { task: ref, repo: "acme/api" });
    expect(out.ok).toBe(false);
    expect(out.result).toContain("needs path");
    const again = await engine.runMove("start", {
      task: ref,
      repo: "acme/api",
      path: "/src/api2",
    });
    expect(again.ok).toBe(true);
    expect(fake.worktrees[0].repoPath).toBe("/src/api2");
  });

  test("scratch starts with no repo at all", async () => {
    const task = engine.desk.newTask("Try a thing", Kind.coding);
    const out = await engine.runMove("start", {
      task: taskRef(task.id),
      scratch: "yes",
    });
    expect(out.ok).toBe(true);
    expect(store.getTask(task.id)!.worktree).toBeNull();
  });
});

describe("telling a coding agent", () => {
  async function started(title = "Add a flag") {
    const task = engine.desk.newTask(title, Kind.coding);
    await engine.runMove("start", {
      task: taskRef(task.id),
      repo: "acme/api",
    });
    return task;
  }

  function stopClaude(taskId: number) {
    const session = store.latestSession(taskId)!;
    store.updateSession(session.id, { ended_at: TEST_NOW.toISOString() });
  }

  test("a line for a running claude is typed into its window", async () => {
    const task = await started();
    const out = await engine.runMove("tell", {
      task: taskRef(task.id),
      text: "also check s",
    });
    expect(out.result).toBe(`told ${taskRef(task.id)}'s agent`);
    expect(fake.sent).toEqual([
      { windowId: fake.windows[0].id, text: "also check s" },
    ]);
  });

  test("a line for a stopped claude waits for start, which resumes with it once", async () => {
    const task = await started();
    stopClaude(task.id);
    const out = await engine.runMove("tell", {
      task: taskRef(task.id),
      text: "can't re-attach with s",
    });
    expect(out.result).toContain("when it starts");
    expect(fake.sent).toEqual([]);

    await engine.runMove("start", { task: taskRef(task.id) });
    expect(fake.windows[0].argv).toContain("--resume");
    expect(fake.windows[0].argv.at(-1)).toBe("can't re-attach with s");

    stopClaude(task.id);
    await engine.runMove("start", { task: taskRef(task.id) });
    expect(fake.windows[0].argv).not.toContain("can't re-attach with s");
  });

  test("lines typed before the first start go in with the brief", async () => {
    const task = engine.desk.newTask("Add a flag", Kind.coding);
    await engine.desk.run(engine.desk.say(task.id, "use the new parser"));
    await engine.desk.run(engine.desk.say(task.id, "and keep the old flag"));
    await engine.runMove("start", {
      task: taskRef(task.id),
      repo: "acme/api",
    });
    const first = fake.windows[0].argv.at(-1)!;
    expect(first).toContain("use the new parser");
    expect(first).toContain("and keep the old flag");
  });

  test("start's note reaches a claude that is already running", async () => {
    const task = await started();
    await engine.runMove("start", {
      task: taskRef(task.id),
      note: "look at #12 too",
    });
    expect(fake.windows).toHaveLength(1);
    expect(fake.sent).toEqual([
      { windowId: fake.windows[0].id, text: "look at #12 too" },
    ]);
  });
});

describe("making and placing tasks", () => {
  test("a coding task made from another, in a named project, takes its repo", async () => {
    const project = await engine.desk.run(
      engine.desk.createProject("aug-bootstrap", "acme/api"),
    );
    const parent = engine.desk.newTask("JOB.md is empty", Kind.general);
    const out = await engine.runMove(
      "new",
      {
        title: "Fill in JOB.md",
        kind: "coding",
        project: "AUG Bootstrap",
        brief: "Write JOB.md from the thread in RIKER-0001",
        from: taskRef(parent.id),
      },
      "agent RIKER-0001",
    );
    expect(out.ok).toBe(true);
    const made = store.listTasks().find((t) => t.title === "Fill in JOB.md")!;
    expect(out.result).toStartWith(
      `${taskRef(made.id)} made (coding in project aug-bootstrap, repo acme/api)`,
    );
    expect(made).toMatchObject({
      kind: Kind.coding,
      project_id: project.id,
      repo: "acme/api",
      from_task_id: parent.id,
      summary: "Write JOB.md from the thread in RIKER-0001",
    });
    expect(store.turnsForTask(made.id)[0].body).toBe(
      `Made from ${taskRef(parent.id)} by agent RIKER-0001`,
    );
    expect(store.turnsForTask(parent.id).at(-1)!.body).toContain(
      `agent RIKER-0001 made ${taskRef(made.id)} (coding in aug-bootstrap)`,
    );
  });

  test("a project that does not exist is named back with the ones that do", async () => {
    await engine.desk.run(engine.desk.createProject("riker-mvp"));
    const out = await engine.runMove("new", {
      title: "x",
      project: "aug-bootstrap",
    });
    expect(out).toEqual({
      ok: false,
      result:
        "no project aug-bootstrap. Projects: riker-mvp. Make one with project_new.",
    });
    expect(store.listTasks()).toHaveLength(0);
  });

  test("a bad kind or repo is refused before anything is made", async () => {
    expect(
      (await engine.runMove("new", { title: "x", kind: "home" })).result,
    ).toBe("--kind takes general | coding | reply | task: got home");
    expect(
      (await engine.runMove("new", { title: "x", repo: "nope" })).result,
    ).toBe("nope is not owner/repo");
    expect(store.listTasks()).toHaveLength(0);
  });

  test("an unstarted task joins a project without waking its session", async () => {
    const project = await engine.desk.run(engine.desk.createProject("api"));
    const task = engine.desk.newTask("Add a flag", Kind.coding);
    // You killed the session; nothing about this task needs it back yet.
    fake.sessions = [];
    const out = await engine.runMove("project", {
      task: taskRef(task.id),
      project: "api",
    });
    expect(out.ok).toBe(true);
    expect(store.getTask(task.id)!.project_id).toBe(project.id);
    expect(fake.sessions).toHaveLength(0);
  });

  test("retitle, kind and wait_on edit the task", async () => {
    const task = engine.desk.newTask("old", Kind.general);
    const t = taskRef(task.id);
    await engine.runMove("retitle", { task: t, title: "new" });
    await engine.runMove("kind", { task: t, kind: "coding" });
    await engine.runMove("wait_on", { task: t, who: "Sam" });
    expect(store.getTask(task.id)).toMatchObject({
      title: "new",
      kind: Kind.coding,
      waiting_on: "Sam",
    });
  });

  test("a brief can be rewritten until the agent starts", async () => {
    const task = engine.desk.newTask(
      "Add a flag",
      Kind.coding,
      "add --dry-run",
    );
    const t = taskRef(task.id);
    const out = await engine.runMove("brief", {
      task: t,
      text: "  add --dry-run to sync, and test it\n",
    });
    expect(out).toEqual({ ok: true, result: `${t}'s brief rewritten` });
    expect(store.getTask(task.id)!.summary).toBe(
      "add --dry-run to sync, and test it",
    );

    store.createSession({
      id: "s1",
      taskId: task.id,
      kind: SessionKind.tmux,
      cwd: "/w",
      startedBy: "owner",
    });
    const late = await engine.runMove("brief", {
      task: t,
      text: "something else",
    });
    expect(late.ok).toBe(false);
    expect(late.result).toContain("already started");
    expect(store.getTask(task.id)!.summary).toBe(
      "add --dry-run to sync, and test it",
    );
  });

  test("a task made coding work keeps its brief open until its coding agent starts", async () => {
    const task = engine.desk.newTask("Add a flag", Kind.general, "a chat");
    const t = taskRef(task.id);
    store.createSession({
      id: "chat1",
      taskId: task.id,
      kind: SessionKind.chat,
      cwd: "/h",
      startedBy: "riker",
    });
    const asChat = await engine.runMove("brief", { task: t, text: "x" });
    expect(asChat.ok).toBe(false);
    expect(asChat.result).toContain("already started");

    await engine.runMove("kind", { task: t, kind: "coding" });
    expect(engine.desk.briefEditable(task.id)).toBe(true);
    const out = await engine.runMove("brief", {
      task: t,
      text: "add --dry-run to sync",
    });
    expect(out).toEqual({ ok: true, result: `${t}'s brief rewritten` });
    expect(engine.desk.editBrief(task.id, "add --dry-run, and test it")).toBe(
      true,
    );
    expect(store.getTask(task.id)!.summary).toBe("add --dry-run, and test it");

    store.createSession({
      id: "s1",
      taskId: task.id,
      kind: SessionKind.tmux,
      cwd: "/w",
      startedBy: "owner",
    });
    expect(engine.desk.briefEditable(task.id)).toBe(false);
    const late = await engine.runMove("brief", { task: t, text: "other" });
    expect(late.ok).toBe(false);
    expect(late.result).toContain("already started");
    expect(store.getTask(task.id)!.summary).toBe("add --dry-run, and test it");
  });

  test("an empty brief is refused", async () => {
    const task = engine.desk.newTask("Add a flag", Kind.general, "keep me");
    const out = await engine.runMove("brief", {
      task: taskRef(task.id),
      text: "   ",
    });
    expect(out.ok).toBe(false);
    expect(store.getTask(task.id)!.summary).toBe("keep me");
  });

  async function child(parentTitle: string, by = "agent RIKER-0001") {
    const parent = engine.desk.newTask(parentTitle, Kind.general);
    await engine.runMove(
      "new",
      {
        title: "Fill in JOB.md",
        kind: "coding",
        from: taskRef(parent.id),
      },
      by,
    );
    const made = store.listTasks().find((t) => t.title === "Fill in JOB.md")!;
    return { parent, made, last: () => store.turnsForTask(parent.id).at(-1)! };
  }

  test("the task it was made from hears back when it is marked done", async () => {
    const { parent, made, last } = await child("JOB.md is empty");
    await engine.runMove("done", { task: taskRef(made.id) });
    expect(last().role).toBe("trigger");
    expect(last().body).toBe(
      `${taskRef(made.id)} marked done by you: Fill in JOB.md`,
    );
    // done again (close after the agent closed it) says nothing new
    const count = store.turnsForTask(parent.id).length;
    await engine.desk.run(engine.desk.close(made.id));
    expect(store.turnsForTask(parent.id)).toHaveLength(count);
  });

  test("when its agent finishes, the result line goes back to the task it came from", async () => {
    const { parent, made, last } = await child("JOB.md is empty");
    store.createSession({
      id: "s1",
      taskId: made.id,
      kind: SessionKind.tmux,
      cwd: "/w",
      startedBy: "riker",
    });
    handleDone(
      store,
      { taskId: made.id, sessionId: "s1" },
      { summary: "JOB.md written; 3 sections" },
    );
    expect(store.getTask(made.id)!.status).toBe(TaskStatus.done);
    expect(last().body).toBe(
      `${taskRef(made.id)} finished: Fill in JOB.md\nResult: JOB.md written; 3 sections`,
    );
    const count = store.turnsForTask(parent.id).length;
    await engine.desk.run(engine.desk.close(made.id));
    expect(store.turnsForTask(parent.id)).toHaveLength(count);
  });

  test("an agent that finishes but leaves the task to its owner says so, then the close follows", async () => {
    const { made, last } = await child("JOB.md is empty");
    store.createSession({
      id: "s1",
      taskId: made.id,
      kind: SessionKind.tmux,
      cwd: "/w",
      startedBy: "owner",
    });
    handleDone(
      store,
      { taskId: made.id, sessionId: "s1" },
      { summary: "PR opened" },
    );
    expect(last().body).toBe(
      `${taskRef(made.id)} finished; it waits for the owner: Fill in JOB.md\nResult: PR opened`,
    );
    await engine.desk.run(engine.desk.close(made.id));
    expect(last().body).toBe(
      `${taskRef(made.id)} marked done by you: Fill in JOB.md\nResult: PR opened`,
    );
  });

  test("a task made from nothing tells no one", async () => {
    const made = engine.desk.newTask("Alone", Kind.general);
    const before = store
      .listTasks()
      .flatMap((t) => store.turnsForTask(t.id)).length;
    await engine.desk.run(engine.desk.close(made.id));
    expect(
      store.listTasks().flatMap((t) => store.turnsForTask(t.id)).length,
    ).toBe(before);
  });
});

describe("projects", () => {
  test("project_new refuses a name already taken", async () => {
    expect((await engine.runMove("project_new", { name: "web" })).ok).toBe(
      true,
    );
    expect((await engine.runMove("project_new", { name: "Web" })).result).toBe(
      "there is already a project web",
    );
  });

  test("project_repo adds a repo new coding tasks default to", async () => {
    await engine.runMove("project_new", { name: "web" });
    await engine.runMove("project_repo", { project: "web", repo: "acme/web" });
    await engine.runMove("new", { title: "x", kind: "coding", project: "web" });
    expect(store.listTasks()[0].repo).toBe("acme/web");
  });

  test("archiving a project with open tasks needs force", async () => {
    const project = await engine.desk.run(engine.desk.createProject("web"));
    engine.desk.newTask("open one", Kind.general, "", {
      projectId: project.id,
    });
    const refused = await engine.runMove("project_archive", { project: "web" });
    expect(refused.ok).toBe(false);
    expect(refused.result).toContain("--force yes");
    expect(store.getProject(project.id)!.status).toBe("active");
    const forced = await engine.runMove("project_archive", {
      project: "web",
      force: "yes",
    });
    expect(forced.ok).toBe(true);
    expect(store.getProject(project.id)!.status).toBe("archived");
  });
});

describe("what an agent may ask for", () => {
  test("it makes tasks, and edits only its own", async () => {
    const mine = engine.desk.newTask("mine", Kind.general);
    const other = engine.desk.newTask("other", Kind.general);
    const by = `agent ${taskRef(mine.id)}`;
    expect(
      (
        await engine.runMove(
          "new",
          { title: "follow-up", from: taskRef(mine.id) },
          by,
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await engine.runMove(
          "wait_on",
          { task: taskRef(mine.id), who: "Sam" },
          by,
        )
      ).ok,
    ).toBe(true);
    const theirs = await engine.runMove(
      "priority",
      { task: taskRef(other.id), level: "urgent" },
      by,
    );
    expect(theirs).toEqual({
      ok: false,
      result: `an agent changes only its own task (${taskRef(mine.id)}), or one it made`,
    });
  });

  test("it edits and reminds a task it made, never one it did not", async () => {
    const mine = engine.desk.newTask("mine", Kind.general);
    const other = engine.desk.newTask("other", Kind.general);
    const by = `agent ${taskRef(mine.id)}`;
    // No --from: an agent's task is made from its own.
    const made = await engine.runMove(
      "new",
      { title: "check back on the rollout" },
      by,
    );
    expect(made.ok).toBe(true);
    const child = store
      .listTasks()
      .find((t) => t.title === "check back on the rollout")!;
    expect(child.from_task_id).toBe(mine.id);
    const ref = taskRef(child.id);
    expect(
      (await engine.runMove("remind", { task: ref, days: "3" }, by)).ok,
    ).toBe(true);
    expect(store.getTask(child.id)!.status).toBe(TaskStatus.later);
    expect(
      (await engine.runMove("priority", { task: ref, level: "urgent" }, by)).ok,
    ).toBe(true);
    expect(
      (
        await engine.runMove(
          "followup",
          { task: ref, in: "1d", note: "is it out?" },
          by,
        )
      ).ok,
    ).toBe(true);
    const refused = await engine.runMove(
      "remind",
      { task: taskRef(other.id), days: "3" },
      by,
    );
    expect(refused).toEqual({
      ok: false,
      result: `an agent changes only its own task (${taskRef(mine.id)}), or one it made`,
    });
    // Starting and closing what it made stay the owner's.
    expect((await engine.runMove("done", { task: ref }, by)).ok).toBe(false);
  });

  test("it files a task it made in a project and blocks it, never one made from another", async () => {
    // The split that left a task out of its project: made --from without
    // --project, then put right by the agent that made it.
    const mine = engine.desk.newTask("mine", Kind.general);
    const other = engine.desk.newTask("other", Kind.general);
    const lib = await engine.desk.run(engine.desk.createProject("lib"));
    const by = `agent ${taskRef(mine.id)}`;
    const made = await engine.runMove(
      "new",
      { title: "split out the library", from: taskRef(mine.id) },
      by,
    );
    expect(made.ok).toBe(true);
    const child = store
      .listTasks()
      .find((t) => t.title === "split out the library")!;
    const ref = taskRef(child.id);
    expect(
      (await engine.runMove("project", { task: ref, project: "lib" }, by)).ok,
    ).toBe(true);
    expect(store.getTask(child.id)!.project_id).toBe(lib.id);
    expect(
      (
        await engine.runMove(
          "block_on",
          { task: ref, on: taskRef(mine.id) },
          by,
        )
      ).ok,
    ).toBe(true);
    expect(store.blockersOf(child.id)).toEqual([mine.id]);
    expect(
      (
        await engine.runMove(
          "retitle",
          { task: ref, title: "the library, split" },
          by,
        )
      ).ok,
    ).toBe(true);

    const refusal = {
      ok: false,
      result: `an agent changes only its own task (${taskRef(mine.id)}), or one it made`,
    };
    const unrelated = await engine.runMove(
      "project",
      { task: taskRef(other.id), project: "lib" },
      by,
    );
    expect(unrelated).toEqual(refusal);
    const cousin = engine.desk.newTask(
      "made from the other",
      Kind.general,
      "",
      { fromTaskId: other.id },
    );
    expect(store.getTask(cousin.id)!.from_task_id).toBe(other.id);
    const theirs = await engine.runMove(
      "block_on",
      { task: taskRef(cousin.id), on: taskRef(mine.id) },
      by,
    );
    expect(theirs).toEqual(refusal);
    expect(store.getTask(cousin.id)!.project_id).toBeNull();
  });

  test("new --remind puts the task away in the same move", async () => {
    const mine = engine.desk.newTask("mine", Kind.general);
    const by = `agent ${taskRef(mine.id)}`;
    const made = await engine.runMove(
      "new",
      { title: "nudge Sam", remind: "3" },
      by,
    );
    expect(made.ok).toBe(true);
    expect(made.result).toContain("put away until");
    const child = store.listTasks().find((t) => t.title === "nudge Sam")!;
    expect(child.status).toBe(TaskStatus.later);
    expect(store.timersForTask(child.id).map((t) => t.kind)).toEqual([
      "remind",
    ]);
    expect(
      (await engine.runMove("new", { title: "x", remind: "0" }, by)).ok,
    ).toBe(false);
  });

  test("it sets a follow-up on its own task, but not a schedule", async () => {
    const mine = engine.desk.newTask("mine", Kind.general);
    const by = `agent ${taskRef(mine.id)}`;
    const set = await engine.runMove(
      "followup",
      {
        task: taskRef(mine.id),
        in: "1d",
        note: "check the PR again and report",
      },
      by,
    );
    expect(set.ok).toBe(true);
    expect(set.result).toMatch(
      /^T\d+: RIKER-\d+ follow-up in (23h|1d): check the PR again and report$/,
    );
    const schedule = await engine.runMove(
      "schedule",
      { rule: "weekdays 09:00", task: taskRef(mine.id) },
      by,
    );
    expect(schedule.ok).toBe(false);
    expect(schedule.result).toContain("the owner's move");
  });

  test("followup needs one of --in and --at, and words it understands", async () => {
    const task = engine.desk.newTask("t", Kind.general);
    const ref = taskRef(task.id);
    const neither = await engine.runMove("followup", { task: ref, note: "x" });
    expect(neither.result).toBe("followup needs --in or --at, not both");
    const bad = await engine.runMove("followup", {
      task: ref,
      in: "soon",
      note: "x",
    });
    expect(bad.ok).toBe(false);
    expect(bad.result).toContain("30m, 3h, 1d or 2w");
    const past = await engine.runMove("followup", {
      task: ref,
      at: "2001-01-01T09:00",
      note: "x",
    });
    expect(past.result).toContain("in the past");
    expect(store.timersForTask(task.id)).toEqual([]);
  });

  test("schedule --brief makes a task to run on the rule", async () => {
    const out = await engine.runMove(
      "schedule",
      {
        rule: "every weekday at 9am",
        brief: "Summarize my open PRs",
        title: "PR summary",
      },
      "assistant",
    );
    expect(out.ok).toBe(true);
    const task = store.listTasks().find((t) => t.title === "PR summary")!;
    expect(task.kind).toBe(Kind.general);
    const [timer] = store.timersForTask(task.id);
    expect(timer!.kind).toBe("schedule");
    expect(timer!.rule).toBe("weekdays 09:00");
    expect(timer!.note).toBe("Summarize my open PRs");
    expect(timer!.by).toBe("assistant");
    expect(out.result).toContain("every weekday at 09:00");
  });

  test("schedule refuses a rule it cannot read, and makes nothing", async () => {
    const out = await engine.runMove("schedule", {
      rule: "fortnightly",
      brief: "x",
    });
    expect(out.ok).toBe(false);
    expect(store.listTasks()).toEqual([]);
  });

  test("unschedule cancels follow-ups and schedules, not the reminder", async () => {
    const task = engine.desk.newTask("t", Kind.general);
    const ref = taskRef(task.id);
    await engine.runMove("followup", { task: ref, in: "2h", note: "a" });
    await engine.runMove("schedule", { rule: "daily 07:00", task: ref });
    await engine.runMove("remind", { task: ref, days: "2" });
    const out = await engine.runMove("unschedule", { task: ref });
    expect(out.ok).toBe(true);
    expect(store.timersForTask(task.id).map((t) => t.kind)).toEqual(["remind"]);
    expect((await engine.runMove("unschedule", { task: ref })).ok).toBe(false);
  });

  test("ctrl+z takes back a follow-up", async () => {
    const task = engine.desk.newTask("t", Kind.general);
    await engine.runMove(
      "followup",
      { task: taskRef(task.id), in: "1h", note: "a" },
      "assistant",
    );
    expect(store.timersForTask(task.id)).toHaveLength(1);
    const undone = await engine.desk.run(engine.desk.undo());
    expect(undone.ok).toBe(true);
    expect(store.timersForTask(task.id)).toEqual([]);
  });

  test("a task's timers show in what riker-tools task prints", async () => {
    const task = engine.desk.newTask("t", Kind.general);
    await engine.runMove("followup", {
      task: taskRef(task.id),
      in: "3h",
      note: "look again",
    });
    expect(taskDetail(store, store.getTask(task.id)!)).toMatch(
      /Timer T\d+: follow-up in [23]h: look again/,
    );
  });

  test("it makes a project and a task in it", async () => {
    const mine = engine.desk.newTask("mine", Kind.general);
    const by = `agent ${taskRef(mine.id)}`;
    const project = await engine.runMove(
      "project_new",
      { name: "2027-scaling-plan" },
      by,
    );
    expect(project.ok).toBe(true);
    const task = await engine.runMove(
      "new",
      {
        title: "create initial scaling challenges doc",
        project: "2027-scaling-plan",
        from: taskRef(mine.id),
      },
      by,
    );
    expect(task.ok).toBe(true);
    expect(task.result).toContain("in project 2027-scaling-plan");
  });

  test("starting, closing and archiving stay the owner's", async () => {
    // Even a chat task's own agent, asked in its chat: done is always the
    // owner's, since there may be more to do when the agent thinks it is.
    for (const kind of [Kind.general, Kind.coding]) {
      const mine = engine.desk.newTask("mine", kind);
      const out = await engine.runMove(
        "done",
        { task: taskRef(mine.id) },
        `agent ${taskRef(mine.id)}`,
      );
      expect(out.ok).toBe(false);
      expect(out.result).toStartWith("done is the owner's move");
      expect(store.getTask(mine.id)!.status).toBe(TaskStatus.open);
    }
    const mine = engine.desk.newTask("mine", Kind.general);
    const by = `agent ${taskRef(mine.id)}`;
    await engine.runMove("project_new", { name: "x" });
    for (const [verb, args] of [
      ["done", { task: taskRef(mine.id) }],
      ["start", { task: taskRef(mine.id) }],
      ["project_archive", { project: "x" }],
    ] as const) {
      const out = await engine.runMove(verb, args, by);
      expect(out.ok).toBe(false);
      expect(out.result).toStartWith(`${verb} is the owner's move`);
    }
    expect(store.getTask(mine.id)!.status).toBe(TaskStatus.open);
  });
});

describe("a task's chat acts on its own task", () => {
  test("brief only on its own task, never one it made", async () => {
    const mine = engine.desk.newTask("mine", Kind.general);
    const by = `agent ${taskRef(mine.id)}`;
    await engine.runMove("new", { title: "made" }, by);
    const made = store.listTasks().find((t) => t.title === "made")!;
    const out = await engine.runMove(
      "brief",
      { task: taskRef(made.id), text: "new" },
      by,
    );
    expect(out).toEqual({
      ok: false,
      result: `brief is the owner's move on any task but your own (${taskRef(mine.id)})`,
    });
  });

  test("its agent rewrites its brief after it started", async () => {
    const mine = engine.desk.newTask("mine", Kind.general, "old brief");
    store.createSession({
      id: "s1",
      taskId: mine.id,
      kind: SessionKind.chat,
      cwd: "/w",
      startedBy: "owner",
    });
    const ref = taskRef(mine.id);
    // The owner from outside: the agent started from it.
    expect((await engine.runMove("brief", { task: ref, text: "x" })).ok).toBe(
      false,
    );
    const out = await engine.runMove(
      "brief",
      { task: ref, text: "the new brief" },
      `agent ${ref}`,
    );
    expect(out).toEqual({ ok: true, result: `${ref}'s brief rewritten` });
    expect(store.getTask(mine.id)!.summary).toBe("the new brief");
  });

  test("wait_on refuses a task and points at block_on", async () => {
    const mine = engine.desk.newTask("mine", Kind.general);
    const other = engine.desk.newTask("other", Kind.general);
    const ref = taskRef(mine.id);
    await engine.runMove("wait_on", { task: ref, who: "Sam" });
    const out = await engine.runMove(
      "wait_on",
      { task: ref, who: taskRef(other.id) },
      `agent ${ref}`,
    );
    expect(out).toEqual({
      ok: false,
      result: `${taskRef(other.id)} is a task: to wait for it, move block_on ${ref} --on ${taskRef(other.id)}`,
    });
    expect(store.getTask(mine.id)!.waiting_on).toBe("Sam");
  });
});

describe("extra words on a move", () => {
  test("a word past the ones a move takes is refused, not dropped", () => {
    expect(extraPositionals(MOVES.wait_on, ["RIKER-0805", "RIKER-1134"])).toBe(
      "unexpected RIKER-1134: give it with a flag (--who)",
    );
    expect(extraPositionals(MOVES.wait_on, ["RIKER-0805"])).toBeNull();
    expect(extraPositionals(MOVES.link, ["RIKER-1", "https://x"])).toBeNull();
    expect(extraPositionals(MOVES.done, ["RIKER-1", "now"])).toBe(
      "unexpected now: give it with a flag",
    );
  });
});

describe("links", () => {
  const doc = "https://docs.example.com/plan";

  test("link attaches a URL, and again only retitles it", async () => {
    const task = engine.desk.newTask("Plan the launch", Kind.general);
    const ref = taskRef(task.id);
    const first = await engine.runMove("link", { task: ref, url: ` ${doc} ` });
    expect(first).toEqual({ ok: true, result: `linked ${doc} to ${ref}` });
    const again = await engine.runMove("link", {
      task: ref,
      url: doc,
      title: "the plan",
    });
    expect(again.result).toBe(`linked the plan (${doc}) to ${ref}`);
    await engine.runMove("link", { task: ref, url: doc });
    const links = store.linksForTask(task.id);
    expect(links.map((l) => [l.url, l.title, l.added_by])).toEqual([
      [doc, "the plan", "you"],
    ]);
  });

  test("http and https attach, any case, kept as their Subject's address", async () => {
    const task = engine.desk.newTask("Plan the launch", Kind.general);
    const ref = taskRef(task.id);
    const urls = [
      "http://intranet.test/spec",
      "https://github.com/andycmaj/riker/pull/40",
      "HTTPS://Docs.Example.com/Plan?x=1#Top",
      "Http://example.test/a%20b",
    ];
    const kept = [
      "http://intranet.test/spec",
      "https://github.com/andycmaj/riker/pull/40",
      "https://docs.example.com/Plan?x=1#Top",
      "http://example.test/a%20b",
    ];
    for (const [i, url] of urls.entries()) {
      const out = await engine.runMove("link", {
        task: ref,
        url: `  ${url}\n`,
      });
      expect(out).toEqual({ ok: true, result: `linked ${url} to ${ref}` });
      expect(store.linksForTask(task.id).at(-1)?.url).toBe(kept[i]);
    }
    expect(store.linksForTask(task.id).map((l) => l.url)).toEqual(kept);
    for (const url of urls) {
      const out = await engine.runMove("unlink", { task: ref, url });
      expect(out.ok).toBe(true);
    }
    expect(store.linksForTask(task.id)).toEqual([]);
  });

  test("a file on disk attaches, by path or file: URL, as one link", async () => {
    const task = engine.desk.newTask("Prove the fix", Kind.general);
    const ref = taskRef(task.id);
    const proof = join(paths.home(), "work", "proof.md");
    mkdirSync(dirname(proof), { recursive: true });
    writeFileSync(proof, "red, then green");
    for (const url of [proof, `file://${proof}`, `FILE://${proof}`]) {
      const out = await engine.runMove("link", {
        task: ref,
        url,
        title: "Proof",
      });
      expect(out).toEqual({
        ok: true,
        result: `linked Proof (${url}) to ${ref}`,
      });
    }
    expect(store.linksForTask(task.id).map((l) => l.url)).toEqual([proof]);
    const gone = join(paths.home(), "work", "nope.md");
    for (const url of [gone, `file://${gone}`, paths.home()]) {
      const out = await engine.runMove("link", { task: ref, url });
      expect(out.ok).toBe(false);
      expect(out.result).toContain("is not a file on disk");
    }
  });

  test("a ~/ path attaches as the file's absolute path; unlink takes either", async () => {
    const home = process.env.HOME;
    process.env.HOME = join(paths.home(), "me");
    try {
      const task = engine.desk.newTask("Prove the fix", Kind.general);
      const ref = taskRef(task.id);
      const proof = join(paths.home(), "me", "proof.txt");
      mkdirSync(dirname(proof), { recursive: true });
      writeFileSync(proof, "red, then green");
      const out = await engine.runMove("link", {
        task: ref,
        url: "~/proof.txt",
      });
      expect(out).toEqual({ ok: true, result: `linked ${proof} to ${ref}` });
      expect(store.linksForTask(task.id).map((l) => l.url)).toEqual([proof]);
      const missing = await engine.runMove("link", {
        task: ref,
        url: "~/nope.txt",
      });
      expect(missing.result).toBe(
        `${join(paths.home(), "me", "nope.txt")} is not a file on disk`,
      );
      const off = await engine.runMove("unlink", {
        task: ref,
        url: "~/proof.txt",
      });
      expect(off.ok).toBe(true);
      expect(store.linksForTask(task.id)).toEqual([]);
    } finally {
      process.env.HOME = home;
    }
  });

  test("other schemes and relative paths are refused", async () => {
    const task = engine.desk.newTask("Plan the launch", Kind.general);
    const bad = [
      "docs/plan.md",
      "~other/plan.md",
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "ftp://files.test/plan",
      "vscode://file/etc/hosts",
      "data:text/html,hi",
      "file://otherhost/etc/hosts",
      "mailto:someone@example.test",
      "",
    ];
    for (const url of bad) {
      const out = await engine.runMove("link", {
        task: taskRef(task.id),
        url,
      });
      expect(out.ok).toBe(false);
    }
    const out = await engine.runMove("link", {
      task: taskRef(task.id),
      url: "javascript:alert(1)",
    });
    expect(out.result).toBe(
      "javascript:alert(1) is not an http(s) URL or a file's absolute or ~/ path",
    );
    expect(store.linksForTask(task.id)).toEqual([]);
  });

  test("project_link takes the same links, and project_unlink matches as given", async () => {
    await engine.runMove("project_new", { name: "Launch" });
    const url = "HTTPS://Docs.Example.com/Spec";
    const out = await engine.runMove("project_link", {
      project: "Launch",
      url: ` ${url} `,
    });
    expect(out.ok).toBe(true);
    const bad = await engine.runMove("project_link", {
      project: "Launch",
      url: "file:///nope/x.md",
    });
    expect(bad).toEqual({
      ok: false,
      result: "/nope/x.md is not a file on disk",
    });
    const off = await engine.runMove("project_unlink", {
      project: "Launch",
      url,
    });
    expect(off).toEqual({ ok: true, result: `unlinked ${url} from Launch` });
  });

  test("unlink takes it off, and names the links when the URL is not one", async () => {
    const task = engine.desk.newTask("Plan the launch", Kind.general);
    const ref = taskRef(task.id);
    await engine.runMove("link", { task: ref, url: doc });
    const miss = await engine.runMove("unlink", {
      task: ref,
      url: "https://x.test",
    });
    expect(miss).toEqual({
      ok: false,
      result: `${ref} has no link https://x.test. Links: ${doc}`,
    });
    const out = await engine.runMove("unlink", { task: ref, url: doc });
    expect(out).toEqual({ ok: true, result: `unlinked ${doc} from ${ref}` });
    expect(store.linksForTask(task.id)).toEqual([]);
  });

  test("an agent links its own task only", async () => {
    const mine = engine.desk.newTask("mine", Kind.general);
    const other = engine.desk.newTask("other", Kind.general);
    const by = `agent ${taskRef(mine.id)}`;
    const own = await engine.runMove(
      "link",
      { task: taskRef(mine.id), url: doc },
      by,
    );
    expect(own.ok).toBe(true);
    expect(store.linksForTask(mine.id)[0].added_by).toBe(by);
    const theirs = await engine.runMove(
      "link",
      { task: taskRef(other.id), url: doc },
      by,
    );
    expect(theirs.ok).toBe(false);
  });

  test("lookups and the coding brief carry the task's Subjects", async () => {
    const task = engine.desk.newTask("Plan the launch", Kind.coding);
    store.addEdge(task.id, EdgeKind.refs, doc, "you", "the plan");
    store.addEdge(
      task.id,
      EdgeKind.worksOn,
      "https://github.com/acme/app/pull/7",
      "you",
    );
    const block = [
      "Subjects:",
      `- refs url:${doc} "the plan"`,
      "- works_on github:acme/app#7 https://github.com/acme/app/pull/7",
    ].join("\n");
    expect(taskDetail(store, task)).toContain(block);
    expect(codingBrief(store, config(), task)).toContain(block);
    expect(codingBrief(store, config(), task)).not.toContain("Link:");
    expect(movesHelp()).toContain(
      "- move link RIKER-0000 <url> [--title <what it is, in a few words>] [--as <how the task has it: refs a doc or ticket, follows a thread, works_on or reviews a PR (one of: refs | follows | works_on | reviews; default: refs)>]",
    );
  });
});

describe("link --as", () => {
  const pr = "https://github.com/acme/app/pull/12";
  const thread = "https://acme.slack.com/archives/C1/p1700000000000100";

  test("works_on holds a PR, and another task is refused with the holder", async () => {
    const a = engine.desk.newTask("ship it", Kind.coding);
    const b = engine.desk.newTask("also ship it", Kind.coding);
    const ra = taskRef(a.id);
    const rb = taskRef(b.id);
    expect(
      await engine.runMove("link", { task: ra, url: pr, as: "works_on" }),
    ).toEqual({ ok: true, result: `linked ${pr} to ${ra} as works_on` });
    expect(store.holderOf(pr)?.id).toBe(a.id);
    const refused = await engine.runMove("link", {
      task: rb,
      url: pr,
      as: "reviews",
    });
    expect(refused.ok).toBe(false);
    expect(refused.result).toStartWith(
      `${pr} is held by ${ra} (ship it): a pull request belongs to one open task.`,
    );
    expect(store.edgesOfTask(b.id)).toEqual([]);
  });

  test("refs to a held PR is allowed, routes nothing, and says who holds it", async () => {
    const a = engine.desk.newTask("ship it", Kind.coding);
    const b = engine.desk.newTask("read about it", Kind.general);
    store.addEdge(a.id, EdgeKind.worksOn, pr, "you");
    const rb = taskRef(b.id);
    expect(await engine.runMove("link", { task: rb, url: pr })).toEqual({
      ok: true,
      result: `linked ${pr} to ${rb}; held by ${taskRef(a.id)}`,
    });
    expect(store.openTaskForThread("github:acme/app#12")?.id).toBe(a.id);
  });

  test("follows a Slack thread: its messages route to the task", async () => {
    const t = engine.desk.newTask("watch the rollout", Kind.general);
    const ref = taskRef(t.id);
    const out = await engine.runMove("link", {
      task: ref,
      url: thread,
      as: "follows",
    });
    expect(out).toEqual({
      ok: true,
      result: `linked ${thread} to ${ref} as follows`,
    });
    expect(store.openTaskForThread("slack:C1:1700000000.000100")?.id).toBe(
      t.id,
    );
    expect(await engine.runMove("unlink", { task: ref, url: thread })).toEqual({
      ok: true,
      result: `unlinked ${thread} from ${ref}`,
    });
    expect(store.openTaskForThread("slack:C1:1700000000.000100")).toBeNull();
  });

  test("each kind takes only what it can hold", async () => {
    const t = engine.desk.newTask("t", Kind.general);
    const ref = taskRef(t.id);
    for (const [as, url, why] of [
      ["works_on", doc(), "--as works_on takes a GitHub pull request URL"],
      ["reviews", thread, "--as reviews takes a GitHub pull request URL"],
      [
        "follows",
        doc(),
        "--as follows takes a PR, an issue or a Slack thread: messages arrive on those",
      ],
      [
        "mentions",
        pr,
        "--as takes refs | follows | works_on | reviews: got mentions",
      ],
      [
        "came_from",
        pr,
        "--as takes refs | follows | works_on | reviews: got came_from",
      ],
    ] as const) {
      expect(await engine.runMove("link", { task: ref, url, as })).toEqual({
        ok: false,
        result: why,
      });
    }
    expect(store.edgesOfTask(t.id)).toEqual([]);

    function doc() {
      return "https://docs.example.com/plan";
    }
  });

  test("ctrl+z takes back a thread it followed and a PR it worked on", async () => {
    const t = engine.desk.newTask("t", Kind.coding);
    const ref = taskRef(t.id);
    await engine.runMove("link", { task: ref, url: thread, as: "follows" });
    await engine.runMove("link", { task: ref, url: pr, as: "works_on" });
    expect(store.edgesOfTask(t.id).map((e) => e.kind)).toEqual([
      "follows",
      "works_on",
    ]);
    expect((await engine.desk.run(engine.desk.undo())).ok).toBe(true);
    expect((await engine.desk.run(engine.desk.undo())).ok).toBe(true);
    expect(store.edgesOfTask(t.id)).toEqual([]);
    expect(store.linkedThreads(t.id)).toEqual([]);
  });
});

describe("the noise move", () => {
  // Against config.json itself: the move writes it, and what the engine
  // reads next is the file as it is now.
  beforeEach(() => {
    engine = new Engine({ store, seams: testSeams(), config: fileConfig() });
  });

  test("appends a rule triage reads, and saves it to config", async () => {
    const out = await engine.runMove("noise", {
      reason: "the weekly digest",
      title: "^weekly digest",
      channel: "slack",
    });
    expect(out).toEqual({
      ok: true,
      result:
        "triage files slack titled /^weekly digest/ as FYI: the weekly digest",
    });
    const noise = engine.desk.config().triage.noise;
    expect(loadConfig().triage.noise).toEqual(noise);
    expect(noise).toHaveLength(DEFAULT_CONFIG.triage.noise.length + 1);
    expect(noise.at(-1)).toEqual({
      reason: "the weekly digest",
      title: "^weekly digest",
      channel: "slack",
    });
    expect(readFileSync(paths.config(), "utf8")).toContain("weekly digest");
  });

  test("writes only the rules to config.json: every other key keeps its default", async () => {
    writeFileSync(paths.config(), JSON.stringify({ theme: "mono" }));
    await engine.runMove("noise", { reason: "digest", title: "^digest" });
    const file = JSON.parse(readFileSync(paths.config(), "utf8")) as Record<
      string,
      unknown
    >;
    expect(Object.keys(file)).toEqual(["theme", "triage"]);
    expect(Object.keys(file.triage as object)).toEqual(["noise"]);
  });

  test("needs a pattern, and a pattern that compiles", async () => {
    expect(await engine.runMove("noise", { reason: "x" })).toMatchObject({
      ok: false,
      result:
        "noise needs a pattern: --author, --title, --body or --github_reason",
    });
    expect(
      await engine.runMove("noise", { reason: "x", body: "([unclosed" }),
    ).toMatchObject({ ok: false, result: "--body is not a regex: ([unclosed" });
    expect(loadConfig().triage.noise).toEqual(DEFAULT_CONFIG.triage.noise);
  });

  test("a task's agent may not teach triage", async () => {
    const out = await engine.runMove(
      "noise",
      { reason: "x", author: "sam" },
      "agent RIKER-0001",
    );
    expect(out.ok).toBe(false);
    expect(loadConfig().triage.noise).toEqual(DEFAULT_CONFIG.triage.noise);
  });
});

describe("config the engine reads", () => {
  test("an edit to config.json while Riker runs is seen by the next move", async () => {
    engine = new Engine({ store, seams: testSeams(), config: fileConfig() });
    const file = paths.config();
    writeFileSync(file, JSON.stringify({ autostart: false }));
    utimesSync(file, 1_000, 1_000);
    expect(engine.desk.config().autostart).toBe(false);
    await engine.runMove("noise", { reason: "digests", title: "digest" });
    // The move kept the owner's edit.
    expect(loadConfig().autostart).toBe(false);
    writeFileSync(
      file,
      // Written before repos left GitHub's section: still read.
      JSON.stringify({ github: { repos: { "acme/web": "/src/web" } } }),
    );
    utimesSync(file, 2_000, 2_000);
    expect(engine.desk.config().repos).toEqual({ "acme/web": "/src/web" });
    expect(engine.desk.config().autostart).toBe(true);
  });
});
