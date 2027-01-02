import { beforeEach, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { Engine as EngineService } from "../src/engine-layer";
import { plainRunner, plainWorkRunning } from "../src/runner";
import type { Store } from "../src/store";
import { frozenClock } from "./support/clock";
import { engineTest, runEngine } from "./support/effect";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome } from "./support/helpers";
import { useMux } from "./support/seams";

let store: Store;
let fake: FakeMux;

frozenClock();

beforeEach(() => {
  store = freshHome();
  fakeBrain(() => null);
  fake = new FakeMux();
  useMux(fake);
});

const never = () => new Promise<void>(() => {});

describe("a test on the engine's layer", () => {
  test("fails when it leaves spawned work running, and names each label", async () => {
    const left = runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine, idle } = yield* EngineService;
        yield* idle;
        engine.spawn("pool.run RIKER-0003", never);
        engine.spawn("held", never);
      }),
    );
    await expect(left).rejects.toThrow(
      "the test left work running: pool.run RIKER-0003, held",
    );
  });

  test("fails when it leaves tracked work running", async () => {
    const left = runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine, idle } = yield* EngineService;
        yield* idle;
        void engine.track(never).catch(() => {});
      }),
    );
    await expect(left).rejects.toThrow("the test left work running: track");
  });

  test("passes once the work is done, though the engine's loops run on", () =>
    runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine, idle, running } = yield* EngineService;
        let answer = () => {};
        engine.spawn("held", () => new Promise<void>((r) => (answer = r)));
        expect(running()).toContain("held");
        answer();
        yield* idle;
        expect(running()).toEqual([]);
      }),
    ));

  test("that fails says why itself, not what it left", async () => {
    const failed = runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine } = yield* EngineService;
        engine.spawn("held", never);
        return yield* Effect.fail(new Error("the body's own failure"));
      }),
    );
    await expect(failed).rejects.toThrow("the body's own failure");
  });

  test("that proves the close interrupts its work may leave it", async () => {
    let waited: Promise<void> | null = null;
    await runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine } = yield* EngineService;
        engine.spawn("held", never);
        waited = engine.idle();
      }),
      { leavesWork: true },
    );
    await waited;
  });
});

describe("a plain runner's work", () => {
  test("is listed by label while it runs", async () => {
    const runner = plainRunner();
    let answer = () => {};
    runner.spawn("held", () => new Promise<void>((r) => (answer = r)));
    expect(plainWorkRunning().map((w) => w.label)).toContain("held");
    answer();
    await runner.idle();
    expect(plainWorkRunning().map((w) => w.label)).not.toContain("held");
  });
});
