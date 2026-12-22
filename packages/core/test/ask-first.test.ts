import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BrainCall } from "../src/brain";
import { Engine } from "../src/engine";
import { renderLine } from "../src/journal";
import { answersOwner, managerSystem, wakeLines } from "../src/manager";
import { askingManager, managerAsker, managerWoken } from "../src/moves";
import { planFile, STEPS_CLOSE, STEPS_OPEN } from "../src/plan";
import { type Store, taskRef } from "../src/store";
import { eventWords } from "../src/wins-board";
import { Kind, TaskEventKind, TurnRole, type TaskEventRow } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
import { frozenClock } from "./support/clock";
import { testSeams, useMux } from "./support/seams";

let store: Store;

frozenClock();

let engine: Engine;
let calls: BrainCall[];

beforeEach(() => {
  store = freshHome({ repos: { "acme/api": "/src/api" } });
  calls = fakeBrain(() => null, { costUsd: 0.01 });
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

function writePlanFile(p: { id: number }, text: string) {
  const file = planFile(store, store.getProject(p.id)!);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const started = (taskId: number) =>
  store.db
    .query(
      "SELECT kind, detail FROM task_events WHERE task_id = ? AND kind = 'started'",
    )
    .all(taskId) as { kind: string; detail: string | null }[];

async function until(ok: () => boolean, ms = 2000) {
  const start = performance.now();
  while (!ok()) {
    if (performance.now() - start > ms) {
      throw new Error("timed out");
    }
    await Bun.sleep(5);
  }
}

describe("ask first", () => {
  test("a manager's turn asks as woken unless the owner said something", () => {
    const p = project();
    const manager = store.ensureManager(p.id);
    store.addTurn({
      taskId: manager.id,
      role: TurnRole.trigger,
      body: "RIKER-0002 done: revise the plan",
    });
    expect(answersOwner(store.turnsForTask(manager.id))).toBe(false);
    store.addTurn({
      taskId: manager.id,
      role: TurnRole.you,
      author: "you",
      body: "start the next one",
    });
    expect(answersOwner(store.turnsForTask(manager.id))).toBe(true);

    const woken = managerAsker(manager, true);
    expect(managerWoken(woken)).toBe(true);
    expect(managerWoken(managerAsker(manager))).toBe(false);
    expect(askingManager(store, woken)?.id).toBe(manager.id);
  });

  test("a woken manager's start is refused; the owner's line lets it run", async () => {
    const p = project();
    const work = engine.desk.newTask("Invoice export", Kind.general, "", {
      projectId: p.id,
    });
    const manager = store.ensureManager(p.id);

    const refused = await engine.runMove(
      "start",
      { task: taskRef(work.id) },
      managerAsker(manager, true),
    );
    expect(refused.ok).toBe(false);
    expect(refused.result).toContain("ask the owner first");
    expect(started(work.id)).toEqual([]);

    const ran = await engine.runMove(
      "start",
      { task: taskRef(work.id) },
      managerAsker(manager),
    );
    expect(ran).toMatchObject({ ok: true });
    expect(started(work.id)).toEqual([
      { kind: "started", detail: managerAsker(manager) },
    ]);
    await until(() => calls.length === 1 && !engine.pool.isRunning(work.id));
  });

  test("the owner's start is a started event by the owner", async () => {
    const work = engine.desk.newTask("Invoice export", Kind.general, "");
    await engine.desk.run(engine.desk.startAgent(work.id));
    expect(started(work.id)).toEqual([{ kind: "started", detail: "owner" }]);
    await until(() => calls.length === 1 && !engine.pool.isRunning(work.id));
  });

  test("the manager's system prompt has it ask before a start", () => {
    const system = managerSystem(store, testConfig().get(), project());
    expect(system).toContain("Starting an agent takes the owner's yes");
    expect(system).toContain("name it and ask");
    expect(system).not.toContain("when you judge it ready");
  });

  test("a start reads as who started it in the journal and Wins", () => {
    const work = engine.desk.newTask("Invoice export", Kind.coding, "");
    const event = (detail: string): TaskEventRow => ({
      id: 1,
      task_id: work.id,
      kind: TaskEventKind.started,
      detail,
      at: "2026-12-13T10:00:00.000Z",
    });
    expect(renderLine(work, event("owner"))).toContain(
      "agent started by the owner",
    );
    expect(renderLine(work, event("manager RIKER-0009"))).toContain(
      "agent started by the manager",
    );
    expect(renderLine(work, event("auto"))).toContain(
      "agent started by itself",
    );
    expect(eventWords(event("auto"))).toBe("started by itself");
  });

  test("an event a woken manager caused wakes it no more than its own", () => {
    const p = project();
    const manager = store.ensureManager(p.id);
    const work = engine.desk.newTask("Invoice export", Kind.general, "", {
      projectId: p.id,
    });
    writePlanFile(
      p,
      `${STEPS_OPEN}\n- [ ] [Invoice export](task:${work.id})\n${STEPS_CLOSE}\n`,
    );
    const done = (detail: string): TaskEventRow => ({
      id: 1,
      task_id: work.id,
      kind: TaskEventKind.done,
      detail,
      at: "2026-12-13T10:00:00.000Z",
    });
    expect(wakeLines(store, [done(managerAsker(manager, true))]).size).toBe(0);
    expect(
      wakeLines(store, [done("owner")]).get(manager.id)?.lines,
    ).toHaveLength(1);
  });
});
