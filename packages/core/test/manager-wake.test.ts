import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BrainCall } from "../src/brain";
import { db } from "../src/db";
import { Engine } from "../src/engine";
import { managerModel, WAKE_BATCH_MS } from "../src/manager";
import { managerAsker } from "../src/moves";
import { setMux } from "../src/mux";
import { planFile } from "../src/plan";
import * as store from "../src/store";
import { EdgeKind } from "../src/edges";
import { Kind, TaskStatus, TurnRole } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { config, fakeBrain, freshHome, testConfig } from "./support/helpers";
import { frozenClock, TEST_NOW } from "./support/clock";

frozenClock();

const T0 = TEST_NOW.getTime();
const PR = "https://github.com/acme/api/pull/88";

let engine: Engine;
let calls: BrainCall[];

beforeEach(() => {
  freshHome({ repos: { "acme/api": "/src/api" } });
  calls = fakeBrain(() => null);
  setMux(new FakeMux());
  engine = new Engine({ config: testConfig() });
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
  const file = planFile(store.getProject(p.id)!);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const kinds = (taskId: number) =>
  (
    db()
      .query("SELECT kind, detail FROM task_events WHERE task_id = ?")
      .all(taskId) as { kind: string; detail: string | null }[]
  ).filter((e) => e.kind !== "created");

const triggers = (managerId: number) =>
  store
    .turnsForTask(managerId)
    .filter((t) => t.role === TurnRole.trigger)
    .map((t) => t.body);

async function until(ok: () => boolean, ms = 2000) {
  const start = performance.now();
  while (!ok()) {
    if (performance.now() - start > ms) {
      throw new Error("timed out");
    }
    await Bun.sleep(5);
  }
}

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
      "## Ingest",
      `- [ ] Export invoices [work](task:${exported.id})`,
      `- [ ] Dunning emails [work](${PR})`,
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
    await engine.desk.close(a.id);
    expect(kinds(c.id).map((e) => e.kind)).toEqual(["blocked", "unblocked"]);
  });
});

describe("waking a plan's manager", () => {
  test("linked tasks closing, merging and getting blocked are one turn on the manager's model, after the batch", async () => {
    const { exported, shipped, stray, manager } = planned();
    expect(engine.wakeManagers(T0)).toEqual([]);

    await engine.desk.close(exported.id);
    store.updateTask(shipped.id, { merged_at: "2026-11-13T09:00:00Z" });
    store.addBlocker(shipped.id, stray.id, "you");
    await engine.desk.close(stray.id);
    expect(engine.wakeManagers(T0)).toEqual([]);
    expect(engine.wakeManagers(T0 + WAKE_BATCH_MS - 1)).toEqual([]);
    expect(calls).toHaveLength(0);

    expect(engine.wakeManagers(T0 + WAKE_BATCH_MS)).toEqual([manager.id]);
    const reason = `${store.taskRef(exported.id)} done, ${store.taskRef(shipped.id)} merged, ${store.taskRef(shipped.id)} blocked, ${store.taskRef(shipped.id)} unblocked: revise the plan`;
    expect(triggers(manager.id)).toEqual([reason]);
    await until(() => calls.length === 1 && !engine.pool.isRunning(manager.id));
    expect(calls[0].model).toBe(managerModel(config()));
    expect(calls[0].prompt).toContain(reason);

    expect(engine.wakeManagers(T0 + 2 * WAKE_BATCH_MS)).toEqual([]);
  });

  test("an event inside the batch joins it; one after starts the next", async () => {
    const { exported, shipped, manager } = planned();
    engine.wakeManagers(T0);
    store.updateTask(exported.id, { merged_at: "2026-11-13T09:00:00Z" });
    engine.wakeManagers(T0);
    store.updateTask(shipped.id, { merged_at: "2026-11-13T09:01:00Z" });
    engine.wakeManagers(T0 + 60_000);
    expect(engine.wakeManagers(T0 + WAKE_BATCH_MS)).toEqual([manager.id]);
    expect(triggers(manager.id).at(-1)).toBe(
      `${store.taskRef(exported.id)} merged, ${store.taskRef(shipped.id)} merged: revise the plan`,
    );

    await until(() => calls.length === 1 && !engine.pool.isRunning(manager.id));
    store.updateTask(exported.id, { merged_at: null });
    store.updateTask(exported.id, { merged_at: "2026-11-13T09:04:00Z" });
    const later = T0 + WAKE_BATCH_MS + 1000;
    engine.wakeManagers(later);
    expect(engine.wakeManagers(later + WAKE_BATCH_MS - 1)).toEqual([]);
    expect(engine.wakeManagers(later + WAKE_BATCH_MS)).toEqual([manager.id]);
  });

  test("the batch is kept across a restart", () => {
    const { exported, manager } = planned();
    engine.wakeManagers(T0);
    store.updateTask(exported.id, { merged_at: "2026-11-13T09:00:00Z" });
    engine.wakeManagers(T0);
    const again = new Engine({ config: testConfig() });
    expect(again.wakeManagers(T0 + WAKE_BATCH_MS)).toEqual([manager.id]);
  });

  test("a manager mid-turn keeps its batch for the next look", () => {
    const { exported, manager } = planned();
    engine.wakeManagers(T0);
    store.updateTask(exported.id, { merged_at: "2026-11-13T09:00:00Z" });
    engine.wakeManagers(T0);
    const running = engine.pool as unknown as {
      running: Map<number, unknown>;
    };
    running.running.set(manager.id, {});
    expect(engine.wakeManagers(T0 + WAKE_BATCH_MS)).toEqual([]);
    running.running.delete(manager.id);
    expect(engine.wakeManagers(T0 + WAKE_BATCH_MS + 2000)).toEqual([
      manager.id,
    ]);
  });

  test("what the manager did itself wakes nobody", async () => {
    const { exported, shipped, stray, manager } = planned();
    engine.wakeManagers(T0);
    const by = managerAsker(manager);
    await engine.runMove("done", { task: store.taskRef(exported.id) }, by);
    expect(store.getTask(exported.id)!.closed_by).toBe(by);
    await engine.runMove(
      "block_on",
      {
        task: store.taskRef(shipped.id),
        on: store.taskRef(stray.id),
      },
      by,
    );
    engine.wakeManagers(T0);
    expect(engine.wakeManagers(T0 + WAKE_BATCH_MS)).toEqual([]);
    expect(triggers(manager.id)).toEqual([]);
  });

  test("no manager, no plan, or an unlinked task: nothing is queued", async () => {
    const bare = project("Search");
    const lone = taskIn(bare.id, "Index docs");
    writePlanFile(
      bare,
      `# Search\n\n## Index\n- [ ] Index [work](task:${lone.id})\n`,
    );
    const bucket = project("Support");
    const work = taskIn(bucket.id, "Answer a ticket");
    store.ensureManager(bucket.id);
    engine.wakeManagers(T0);
    await engine.desk.close(lone.id);
    await engine.desk.close(work.id);
    engine.wakeManagers(T0);
    expect(store.kvGet("manager.wakes")).toBeNull();
    expect(engine.wakeManagers(T0 + WAKE_BATCH_MS)).toEqual([]);
  });

  test("a closed manager is not woken", () => {
    const { exported, manager } = planned();
    engine.wakeManagers(T0);
    store.updateTask(exported.id, { merged_at: "2026-11-13T09:00:00Z" });
    engine.wakeManagers(T0);
    store.updateTask(manager.id, { status: TaskStatus.done });
    expect(engine.wakeManagers(T0 + WAKE_BATCH_MS)).toEqual([]);
    expect(triggers(manager.id)).toEqual([]);
  });
});
