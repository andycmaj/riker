import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { autoFailed } from "../src/auto-start";
import type { BrainCall } from "../src/brain";
import { Engine } from "../src/engine";
import { HELD_FOR_START } from "../src/lifecycle";
import { managerAsker } from "../src/moves";
import {
  HOLD,
  planFile,
  STEPS_CLOSE,
  STEPS_OPEN,
  writeStepFile,
} from "../src/plan";
import { localDay } from "../src/rail";
import { type Store, taskRef } from "../src/store";
import {
  AgentState,
  Kind,
  SpendRole,
  TaskEventKind,
  TurnRole,
  type ProjectRow,
  type TaskRow,
} from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
import { frozenClock, TEST_NOW } from "./support/clock";
import { testSeams, useMux } from "./support/seams";

let store: Store;

frozenClock();

let engine: Engine;
let fake: FakeMux;
let calls: BrainCall[];

function setup(maxActiveAgents = 4) {
  store = freshHome({ repos: { "acme/api": "/src/api" }, maxActiveAgents });
  calls = fakeBrain(() => null);
  fake = new FakeMux();
  useMux(fake);
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
}

beforeEach(() => setup());

const BRIEF =
  "What to change\nPoll the issues endpoint.\n\nWhere\npackages/core/src/poll.ts\n\nWhy\nIssues in the inbox.\n";

function project(on = true): ProjectRow {
  const p = store.createProject({
    name: "Billing",
    tmuxSession: "billing",
    repos: ["acme/api"],
  });
  if (on) {
    store.updateProject(p.id, { auto_start: 1 });
  }
  return store.getProject(p.id)!;
}

function step(p: ProjectRow, title: string, repo = "acme/api"): TaskRow {
  const t = engine.desk.newTask(title, Kind.coding, "", {
    projectId: p.id,
    repo,
  });
  writeStepFile(store, p, t.id, BRIEF);
  return t;
}

const line = (t: TaskRow, extra = "") =>
  `- [ ] [${t.title}](steps/${t.id}.md)${extra}`;

function plan(p: ProjectRow, ...lines: string[]) {
  const file = planFile(store, p);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `# Billing\n\n${STEPS_OPEN}\n${lines.join("\n")}\n${STEPS_CLOSE}\n`,
  );
}

const startedBy = (t: TaskRow) =>
  (
    store.db
      .query(
        "SELECT detail FROM task_events WHERE task_id = ? AND kind = 'started'",
      )
      .all(t.id) as { detail: string }[]
  ).map((e) => e.detail);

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

// The engine's 250ms watch, once: wakes first, then the plan's check.
async function tick() {
  engine.wakeOnEvents();
  return engine.autoStartTick();
}

describe("the engine starts the next ready step", () => {
  test("after the manager's wake turn on the step before it being done, as auto, with a line in its chat", async () => {
    const p = project();
    const manager = store.ensureManager(p.id);
    const a = step(p, "Poll issues");
    const b = step(p, "File issues");
    const c = step(p, "Decide on Linear");
    plan(p, line(a), line(b), line(c, ` ${HOLD}`));
    store.updateTask(a.id, { agent_state: AgentState.ready });
    await tick();
    engine.checkAllAuto();
    expect(await tick()).toEqual([]);

    await engine.desk.run(engine.desk.close(a.id));
    // The wake runs first; the check waits for its turn to end.
    expect(await tick()).toEqual([]);
    await until(() => !engine.pool.isRunning(manager.id));
    expect(calls[0].env?.RIKER_ASKED_BY).toBe(managerAsker(manager, true));

    expect(await tick()).toEqual([b.id]);
    expect(store.getTask(b.id)!.agent_state).toBe(AgentState.working);
    expect(fake.windows).toHaveLength(1);
    expect(startedBy(b)).toEqual(["auto"]);
    expect(triggers(manager.id).at(-1)).toBe(
      `Started ${taskRef(b.id)} (File issues) by itself: ${taskRef(a.id)} done, nothing blocks it, its brief has what, where and why. Next hold: Decide on Linear. p,a turns auto-start off.`,
    );

    // Nothing moved since: no second check, no second start.
    expect(await tick()).toEqual([]);
    expect(fake.windows).toHaveLength(1);
  });

  test("turning it on checks at once; off, nothing starts", async () => {
    const p = project(false);
    const a = step(p, "Poll issues");
    plan(p, line(a));
    await tick();
    engine.checkAllAuto();
    expect(await tick()).toEqual([]);

    engine.desk.setAutoStart(p.id, true);
    expect(await tick()).toEqual([a.id]);
    expect(startedBy(a)).toEqual(["auto"]);
  });

  test("a failed start is said and skipped until the owner starts it; the next ready step goes", async () => {
    const p = project();
    const manager = store.ensureManager(p.id);
    const a = step(p, "Poll issues", "acme/web");
    const b = step(p, "Docs page");
    plan(p, "## One", line(a), "## Two", line(b));
    await tick();
    engine.desk.setAutoStart(p.id, false);
    engine.desk.setAutoStart(p.id, true);

    expect(await tick()).toEqual([]);
    expect(autoFailed(store, a.id)).toBe("it needs a path");
    expect(triggers(manager.id).at(-1)).toBe(
      `Could not start ${taskRef(a.id)} (Poll issues) by itself: it needs a path. It is skipped until the owner starts it.`,
    );
    expect(await tick()).toEqual([b.id]);

    // The owner's start clears it.
    engine.desk.setTaskRepo(a.id, "acme/api");
    expect(
      (await engine.desk.run(engine.desk.startAgent(a.id, { branch: "poll" })))
        .type,
    ).toBe("started");
    expect(autoFailed(store, a.id)).toBeNull();
    expect(startedBy(a)).toEqual(["owner"]);
  });

  test("never queues past maxActiveAgents: it waits for a session to end", async () => {
    setup(1);
    const p = project();
    const a = step(p, "Poll issues");
    plan(p, line(a));
    const busy = engine.desk.newTask("Elsewhere", Kind.coding, "", {
      repo: "acme/api",
    });
    store.updateTask(busy.id, { agent_state: AgentState.working });
    await tick();
    engine.checkAllAuto();

    expect(await tick()).toEqual([]);
    expect(store.getTask(a.id)!.queue_reason).toBe(HELD_FOR_START);
    expect(engine.pool.isWaiting(a.id)).toBe(false);

    store.updateTask(busy.id, { agent_state: AgentState.stopped });
    store.addTaskEvent(busy.id, TaskEventKind.ended, "s-busy");
    expect(await tick()).toEqual([a.id]);
  });

  test("nothing starts by itself past the day's spend cap", async () => {
    setup();
    store.addSpend({
      day: localDay(TEST_NOW),
      taskId: null,
      role: SpendRole.manager,
      model: "sonnet",
      costUsd: 30,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    const p = project();
    const a = step(p, "Poll issues");
    plan(p, line(a));
    await tick();
    engine.checkAllAuto();
    expect(await tick()).toEqual([]);
    expect(store.getTask(a.id)!.queue_reason).toBe(HELD_FOR_START);
  });
});
