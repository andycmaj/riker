// Runs a test body on the engine's layer (core/engine-layer.ts) under
// TestClock, set to TEST_NOW: time moves only when the body says
// (TestClock.adjust), and `idle` waits for the work the engine fired. The body's scope is the
// engine's, so its loops and leftover work stop when the body ends.
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  Brain,
  Config,
  Db,
  Engine,
  engineLayer,
  Mux,
} from "../../src/engine-layer";
import type { EngineOptions } from "../../src/engine";
import type { Mux as MuxImpl } from "../../src/mux";
import { TEST_NOW } from "./clock";
import { testConfig } from "./helpers";

// A TestClock that reads `at` before anything is built on it.
const clockAt = (at: Date) =>
  Layer.effectDiscard(TestClock.setTime(at.getTime())).pipe(
    Layer.provideMerge(TestClock.layer()),
  );

// The services are the ones freshHome() and fakeBrain() set; the mux is
// the file's FakeMux, set for the body and put back after.
export function engineTest(
  mux: MuxImpl,
  options: Omit<EngineOptions, "config" | "runner"> = { offline: true },
  at: Date = TEST_NOW,
) {
  return engineLayer(options).pipe(
    Layer.provide(
      Layer.mergeAll(
        Config.layer(testConfig()),
        Db.live,
        Brain.live,
        Mux.layer(mux),
      ),
    ),
    Layer.provideMerge(clockAt(at)),
  );
}

export function runEngine<A, E>(
  layer: ReturnType<typeof engineTest>,
  body: Effect.Effect<A, E, Engine>,
): Promise<A> {
  return Effect.runPromise(body.pipe(Effect.provide(layer)));
}
