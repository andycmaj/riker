import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Engine as EngineService } from "../src/engine-layer";
import { Engine, RECONCILE_SAFETY_MS } from "../src/engine";
import { startTask } from "../src/projects";
import type { Store } from "../src/store";
import { AgentState, Kind } from "../src/types";
import { engineTest, runEngine } from "./support/effect";
import { FakeMux } from "./support/fake-mux";
import { config, freshHome, testConfig } from "./support/helpers";
import { testSeams, useMux } from "./support/seams";

// How much tmux the engine's reconcile asks for. Each state() is one tmux
// spawn in the real Mux, so these counts are what the poll costs.

let store: Store;
let fake: FakeMux;
let engine: Engine | null = null;

beforeEach(async () => {
  store = freshHome({ repos: { "acme/api": "/src/api" } });
  fake = new FakeMux();
  useMux(fake);
  for (const title of ["One", "Two", "Three"]) {
    const t = store.createTask({
      title,
      kind: Kind.coding,
      channel: "github",
      repo: "acme/api",
    });
    await startTask(store, testSeams(), config(), t.id);
  }
  fake.stateCalls = 0;
});

afterEach(() => {
  engine?.stop();
  engine = null;
  setSystemTime();
});

async function started(): Promise<Engine> {
  const e = new Engine({
    store,
    seams: testSeams(),
    config: testConfig(),
    offline: true,
  });
  engine = e;
  e.start();
  await e.idle();
  expect(fake.watchers).toHaveLength(1);
  return e;
}

test("a reconcile reads tmux once, however many sessions are live", async () => {
  expect(store.liveSessions()).toHaveLength(3);
  const e = new Engine({
    store,
    seams: testSeams(),
    config: testConfig(),
    offline: true,
  });
  await e.reconcile("tick");
  expect(fake.stateCalls).toBe(1);
  expect(fake.aliveChecks).toBe(0);
});

test("without a watch, every poll reads tmux", async () => {
  const e = new Engine({
    store,
    seams: testSeams(),
    config: testConfig(),
    offline: true,
  });
  for (let i = 0; i < 4; i++) {
    await e.reconcile("tick");
  }
  expect(fake.stateCalls).toBe(4);
});

test("while the watch runs, polls skip tmux until the safety interval", async () => {
  const at = Date.parse("2026-12-01T12:00:00Z");
  setSystemTime(new Date(at));
  const e = await started();
  const atStart = fake.stateCalls;
  expect(atStart).toBe(1);
  for (let i = 0; i < 9; i++) {
    await e.reconcile("tick");
  }
  expect(fake.stateCalls).toBe(atStart);
  setSystemTime(new Date(at + RECONCILE_SAFETY_MS));
  await e.reconcile("tick");
  expect(fake.stateCalls).toBe(atStart + 1);
  await e.reconcile("tick");
  expect(fake.stateCalls).toBe(atStart + 1);
});

test("a burst of tmux events is one reconcile, and still sees a window go", () =>
  runEngine(
    engineTest(store, fake),
    Effect.gen(function* () {
      const { idle } = yield* EngineService;
      yield* idle;
      const atStart = fake.stateCalls;
      const [gone] = store.liveSessions();
      fake.windows = fake.windows.filter((w) => w.id !== gone.tmux_window);
      for (let i = 0; i < 6; i++) {
        fake.watchers[0]();
      }
      yield* TestClock.adjust("299 millis");
      yield* idle;
      expect(fake.stateCalls).toBe(atStart);
      yield* TestClock.adjust("1 millis");
      yield* idle;
      expect(fake.stateCalls).toBe(atStart + 1);
      expect(store.getTask(gone.task_id)!.agent_state).toBe(AgentState.stopped);
      expect(store.liveSessions()).toHaveLength(2);
    }),
  ));

test("calls made while one runs fold into one more run", async () => {
  const e = new Engine({
    store,
    seams: testSeams(),
    config: testConfig(),
    offline: true,
  });
  await Promise.all(Array.from({ length: 5 }, () => e.reconcile("tmux")));
  await e.idle();
  expect(fake.stateCalls).toBe(2);
});
