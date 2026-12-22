// A general or task one made coding work: its coding brief carries the whole
// conversation up to the conversion, the agent's answers too, untrimmed.

import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  CODING_BRIEF_TURNS,
  codingLaunch,
  CONVERTED_THREAD_CHARS,
  codingBrief,
} from "../src/agents";
import { Engine } from "../src/engine";
import type { Store } from "../src/store";
import { Kind, TurnRole } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { config, fakeBrain, freshHome, testConfig } from "./support/helpers";
import { TEST_NOW, withClock } from "./support/clock";
import { testSeams, useMux } from "./support/seams";

let store: Store;

let engine: Engine;

beforeEach(() => {
  store = freshHome({ repos: {} });
  fakeBrain(() => null);
  useMux(new FakeMux());
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

const at = (min: number) =>
  new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();

function agentSaid(taskId: number, min: number, did: string, about = "") {
  const t = store.addTurn({
    taskId,
    role: TurnRole.agent,
    body: did,
    startedAt: at(min),
  });
  store.updateTurn(t.id, { did, about: about || null, next: "none" });
}

describe("converting to coding carries the conversation", () => {
  test("owner and agent turns, all of them, untrimmed", () => {
    const t = engine.desk.newTask("Look into the flaky test", Kind.general);
    const long = `incoming ${"x".repeat(5000)} END-OF-LONG`;
    store.addTurn({
      taskId: t.id,
      role: TurnRole.incoming,
      author: "Sam",
      body: long,
      startedAt: at(0),
    });
    // More than the usual window, so the full thread is not just the tail.
    for (let i = 0; i < CODING_BRIEF_TURNS + 5; i++) {
      store.addTurn({
        taskId: t.id,
        role: TurnRole.you,
        body: `owner line ${i}`,
        startedAt: at(1 + i * 2),
      });
      agentSaid(t.id, 2 + i * 2, `agent finding ${i}`, `about ${i}`);
    }

    engine.desk.setKind(t.id, Kind.coding);
    const task = store.getTask(t.id)!;
    expect(task.kind).toBe(Kind.coding);
    expect(task.converted_at).toBeTruthy();

    // After the conversion: the usual rules (agent turns stay out).
    const later = new Date(Date.parse(task.converted_at!) + 60_000);
    store.addTurn({
      taskId: t.id,
      role: TurnRole.you,
      body: "after conversion",
      startedAt: later.toISOString(),
    });
    agentSaid(t.id, 0, "x", "");
    store.updateTurn(store.turnsForTask(t.id).at(-1)!.id, {
      started_at: new Date(later.getTime() + 1000).toISOString(),
      did: "coding agent wrap-up",
    });

    const brief = codingBrief(store, config(), store.getTask(t.id)!);
    expect(brief).toContain("before it became coding work");
    expect(brief).toContain("END-OF-LONG");
    for (let i = 0; i < CODING_BRIEF_TURNS + 5; i++) {
      expect(brief).toContain(`owner line ${i}\n`);
      expect(brief).toContain(`agent finding ${i}\n`);
      expect(brief).toContain(`about ${i}\n`);
    }
    expect(brief).toContain("after conversion");
    expect(brief).not.toContain("coding agent wrap-up");
    expect(brief).not.toContain("earlier turns left out");
  });

  test("a task made as coding keeps the bounded brief", () => {
    const t = engine.desk.newTask("Fix it", Kind.coding);
    store.addTurn({ taskId: t.id, role: TurnRole.you, body: "do it" });
    agentSaid(t.id, 1, "agent answer here");
    const brief = codingBrief(store, config(), store.getTask(t.id)!);
    expect(brief).toContain("do it");
    expect(brief).not.toContain("agent answer here");
    expect(brief).not.toContain("before it became coding work");
  });

  test("past the cap, the oldest turns go first, with a note", () => {
    const t = engine.desk.newTask("Big thread", Kind.task);
    const chunk = "y".repeat(CONVERTED_THREAD_CHARS / 4);
    for (let i = 0; i < 6; i++) {
      store.addTurn({
        taskId: t.id,
        role: TurnRole.you,
        body: `turn ${i} ${chunk}`,
        startedAt: at(i),
      });
    }
    engine.desk.setKind(t.id, Kind.coding);
    const brief = codingBrief(store, config(), store.getTask(t.id)!);
    expect(brief).toContain("turn 5 ");
    expect(brief).not.toContain("turn 0 ");
    expect(brief).toMatch(/\d earlier turns left out to keep this under/);
  });

  test("a resumed session gets the converted thread too", () =>
    withClock(TEST_NOW, () => {
      const t = engine.desk.newTask("Chat first", Kind.general);
      store.addTurn({ taskId: t.id, role: TurnRole.you, body: "what is up" });
      agentSaid(t.id, 1, "the general agent's finding");
      store.updateTurn(store.turnsForTask(t.id).at(-1)!.id, {
        started_at: new Date(TEST_NOW.getTime() - 1000).toISOString(),
      });
      engine.desk.setKind(t.id, Kind.coding);
      const launch = codingLaunch(store, config(), store.getTask(t.id)!, {
        resume: "11111111-2222-3333-4444-555555555555",
      });
      const file =
        launch.argv[launch.argv.indexOf("--append-system-prompt-file") + 1]!;
      expect(launch.argv).toContain("--resume");
      expect(readFileSync(file, "utf8")).toContain(
        "the general agent's finding",
      );
    }));
});
