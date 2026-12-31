import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Thought } from "../src/brain";
import { Engine } from "../src/engine";
import { managerModel } from "../src/manager";
import { managerAsker } from "../src/moves";
import { planFile, STEPS_CLOSE, STEPS_OPEN } from "../src/plan";
import { type Store, taskRef } from "../src/store";
import { EdgeKind } from "../src/edges";
import { Kind, TaskStatus, TurnRole } from "../src/types";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Engine as EngineService } from "../src/engine-layer";
import { engineTest, runEngine } from "./support/effect";
import { FakeMux } from "./support/fake-mux";
import {
  config,
  fakeBrain,
  freshHome,
  holdTurn,
  testConfig,
} from "./support/helpers";
import { frozenClock, TEST_NOW } from "./support/clock";
import { testSeams, useMux } from "./support/seams";

let store: Store;

frozenClock();

const T0 = TEST_NOW.getTime();
const PR = "https://github.com/acme/api/pull/88";

let engine: Engine;
let calls: Thought[];

beforeEach(() => {
  store = freshHome({ repos: { "acme/api": "/src/api" } });
  calls = fakeBrain(() => null);
  useMux(new FakeMux());
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

function project(name = "Billing") {
  return store.createProject({
    name,
    tmuxSession: name.toLowerCase(),
    repos: ["acme/api"],
  });
}

function taskIn(projectId: number, title: string) {
  return engine.desk.newTask(title, Kind.general, "", { projectId });
}

function writePlanFile(p: { id: number }, text: string) {
  const file = planFile(store, store.getProject(p.id)!);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const kinds = (taskId: number) =>
  (
    store.db
      .query("SELECT kind, detail FROM task_events WHERE task_id = ?")
      .all(taskId) as { kind: string; detail: string | null }[]
  ).filter((e) => e.kind !== "created");

const triggers = (managerId: number) =>
  store
    .turnsForTask(managerId)
    .filter((t) => t.role === TurnRole.trigger)
    .map((t) => t.body);

// A plan-driven project with a manager: `exported` linked by task:N,
// `shipped` by the PR it works on, `stray` linked by no step.
function planned() {
  const p = project();
  const exported = taskIn(p.id, "Invoice export");
  const shipped = taskIn(p.id, "Ship dunning");
  const stray = taskIn(p.id, "Look into a flaky test");
  store.addEdge(shipped.id, EdgeKind.worksOn, PR, "you");
  writePlanFile(
    p,
    [
      "# Billing",
      "Bill customers monthly.",
      "",
      STEPS_OPEN,
      "## Ingest",
      `- [ ] Export invoices [work](task:${exported.id})`,
      `- [ ] Dunning emails [work](${PR})`,
      STEPS_CLOSE,
      "",
    ].join("\n"),
  );
  const manager = store.ensureManager(p.id);
  return { p, exported, shipped, stray, manager };
}

describe("blocked and unblocked events", () => {
  test("a task is blocked when it first waits on one, unblocked when it waits on none", () => {
    const p = project();
    const a = taskIn(p.id, "a");
    const b = taskIn(p.id, "b");
    const c = taskIn(p.id, "c");
    store.addBlocker(c.id, a.id, "you");
    store.addBlocker(c.id, b.id, "manager RIKER-0009");
    store.addBlocker(c.id, b.id, "you");
    expect(kinds(c.id)).toEqual([{ kind: "blocked", detail: "you" }]);
    store.removeBlocker(c.id, a.id);
    expect(kinds(c.id).map((e) => e.kind)).toEqual(["blocked"]);
    store.removeBlocker(c.id, b.id);
    expect(kinds(c.id).map((e) => e.kind)).toEqual(["blocked", "unblocked"]);
  });

  test("clearing every blocker at once is one unblocked", () => {
    const p = project();
    const a = taskIn(p.id, "a");
    const b = taskIn(p.id, "b");
    const c = taskIn(p.id, "c");
    store.addBlocker(c.id, a.id, "you");
    store.addBlocker(c.id, b.id, "you");
    store.removeBlocker(c.id);
    expect(kinds(c.id).map((e) => e.kind)).toEqual(["blocked", "unblocked"]);
  });

  test("a blocker done unblocks the task that waited on it", async () => {
    const p = project();
    const a = taskIn(p.id, "a");
    const c = taskIn(p.id, "c");
    store.addBlocker(c.id, a.id, "you");
    await engine.desk.run(engine.desk.close(a.id));
    expect(kinds(c.id).map((e) => e.kind)).toEqual(["blocked", "unblocked"]);
  });
});

describe("waking a plan's manager", () => {
  test("linked tasks closing, merging and getting blocked wake the manager on the next look, one turn on its model", async () => {
    const { exported, shipped, stray, manager } = planned();
    expect(engine.wakeManagers(T0)).toEqual([]);

    await engine.desk.run(engine.desk.close(exported.id));
    store.updateTask(shipped.id, { merged_at: "2026-11-13T09:00:00Z" });
    store.addBlocker(shipped.id, stray.id, "you");
    await engine.desk.run(engine.desk.close(stray.id));
    expect(engine.wakeManagers(T0)).toEqual([manager.id]);
    const reason = `${taskRef(exported.id)} done, ${taskRef(shipped.id)} merged, ${taskRef(shipped.id)} blocked, ${taskRef(shipped.id)} unblocked: revise the plan`;
    expect(triggers(manager.id)).toEqual([reason]);
    await engine.idle();
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe(managerModel(config()));
    expect(calls[0].prompt).toContain(reason);

    expect(engine.wakeManagers(T0 + 1000)).toEqual([]);
    expect(store.kvGet("manager.wakes")).toBeNull();
  });

  test("a running engine wakes the manager on its next 250ms watch, with no batch timer", () =>
    runEngine(
      engineTest(store, new FakeMux()),
      Effect.gen(function* () {
        const { engine, idle, run } = yield* EngineService;
        const { exported, manager } = planned();
        // The first look starts at the newest event.
        yield* TestClock.adjust("250 millis");
        yield* idle;
        yield* run(engine.desk.close(exported.id));
        yield* TestClock.adjust("249 millis");
        yield* idle;
        expect(triggers(manager.id)).toEqual([]);
        yield* TestClock.adjust("1 millis");
        yield* idle;
        expect(triggers(manager.id)).toEqual([
          `${taskRef(exported.id)} done: revise the plan`,
        ]);
      }),
    ));

  test("each event after a turn ends wakes again at once", async () => {
    const { exported, shipped, manager } = planned();
    engine.wakeManagers(T0);
    store.updateTask(exported.id, { merged_at: "2026-11-13T09:00:00Z" });
    expect(engine.wakeManagers(T0)).toEqual([manager.id]);
    await engine.idle();
    expect(calls).toHaveLength(1);

    store.updateTask(shipped.id, { merged_at: "2026-11-13T09:01:00Z" });
    expect(engine.wakeManagers(T0 + 1000)).toEqual([manager.id]);
    expect(triggers(manager.id).at(-1)).toBe(
      `${taskRef(shipped.id)} merged: revise the plan`,
    );
  });

  test("wakeOnEvents looks only when task_events moved or a wake is held", () => {
    const { exported, manager } = planned();
    engine.wakeOnEvents(T0);
    let looks = 0;
    const look = engine.wakeManagers.bind(engine);
    engine.wakeManagers = (at?: number) => {
      looks++;
      return look(at);
    };
    expect(engine.wakeOnEvents(T0)).toEqual([]);
    expect(looks).toBe(0);
    store.updateTask(exported.id, { merged_at: "2026-11-13T09:00:00Z" });
    expect(engine.wakeOnEvents(T0)).toEqual([manager.id]);
    expect(looks).toBe(1);
  });

  test("a manager mid-turn gets no second turn: its events wake it once the turn ends, saying how long they waited", () => {
    const { exported, shipped, manager } = planned();
    engine.wakeOnEvents(T0);
    let free = holdTurn(engine.pool, manager.id);
    store.updateTask(exported.id, { merged_at: "2026-11-13T09:00:00Z" });
    expect(engine.wakeOnEvents(T0)).toEqual([]);
    store.updateTask(shipped.id, { merged_at: "2026-11-13T09:01:00Z" });
    expect(engine.wakeOnEvents(T0 + 30_000)).toEqual([]);
    expect(engine.wakeOnEvents(T0 + 60_000)).toEqual([]);
    expect(triggers(manager.id)).toEqual([]);

    free();
    expect(engine.wakeOnEvents(T0 + 95_000)).toEqual([manager.id]);
    expect(triggers(manager.id)).toEqual([
      `${taskRef(exported.id)} merged, ${taskRef(shipped.id)} merged (held 1m 35s behind another turn): revise the plan`,
    ]);
    free = holdTurn(engine.pool, manager.id);
    expect(engine.wakeOnEvents(T0 + 96_000)).toEqual([]);
  });

  test("a manager waiting for a slot is held too", () => {
    const { exported, manager } = planned();
    engine.wakeManagers(T0);
    const pool = engine.pool as unknown as {
      waiting: { taskId: number; reason: string }[];
    };
    pool.waiting.push({ taskId: manager.id, reason: "earlier" });
    store.updateTask(exported.id, { merged_at: "2026-11-13T09:00:00Z" });
    expect(engine.wakeManagers(T0)).toEqual([]);
    pool.waiting = [];
    expect(engine.wakeManagers(T0 + 2000)).toEqual([manager.id]);
    expect(triggers(manager.id)).toEqual([
      `${taskRef(exported.id)} merged: revise the plan`,
    ]);
  });

  test("a held wake is kept across a restart", () => {
    const { exported, manager } = planned();
    engine.wakeManagers(T0);
    holdTurn(engine.pool, manager.id);
    store.updateTask(exported.id, { merged_at: "2026-11-13T09:00:00Z" });
    engine.wakeManagers(T0);
    const again = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
    });
    expect(again.wakeOnEvents(T0 + 1000)).toEqual([manager.id]);
  });

  test("what the manager did itself wakes nobody", async () => {
    const { exported, shipped, stray, manager } = planned();
    engine.wakeManagers(T0);
    const by = managerAsker(manager);
    await engine.runMove("done", { task: taskRef(exported.id) }, by);
    expect(store.getTask(exported.id)!.closed_by).toBe(by);
    await engine.runMove(
      "block_on",
      {
        task: taskRef(shipped.id),
        on: taskRef(stray.id),
      },
      by,
    );
    expect(engine.wakeManagers(T0)).toEqual([]);
    expect(triggers(manager.id)).toEqual([]);
  });

  test("no manager, no plan, or an unlinked task: nothing is queued", async () => {
    const bare = project("Search");
    const lone = taskIn(bare.id, "Index docs");
    writePlanFile(
      bare,
      `# Search\n\n${STEPS_OPEN}\n## Index\n- [ ] Index [work](task:${lone.id})\n${STEPS_CLOSE}\n`,
    );
    const bucket = project("Support");
    const work = taskIn(bucket.id, "Answer a ticket");
    store.ensureManager(bucket.id);
    engine.wakeManagers(T0);
    await engine.desk.run(engine.desk.close(lone.id));
    await engine.desk.run(engine.desk.close(work.id));
    expect(engine.wakeManagers(T0)).toEqual([]);
    expect(store.kvGet("manager.wakes")).toBeNull();
  });

  test("a closed manager is not woken", () => {
    const { exported, manager } = planned();
    engine.wakeManagers(T0);
    const free = holdTurn(engine.pool, manager.id);
    store.updateTask(exported.id, { merged_at: "2026-11-13T09:00:00Z" });
    engine.wakeManagers(T0);
    free();
    store.updateTask(manager.id, { status: TaskStatus.done });
    expect(engine.wakeManagers(T0 + 1000)).toEqual([]);
    expect(triggers(manager.id)).toEqual([]);
  });
});
