// Runs a test body on the engine's layer (core/engine-layer.ts) under
// TestClock, set to TEST_NOW: time moves only when the body says
// (TestClock.adjust), and `idle` waits for the work the engine fired. The body's scope is the
// engine's, so its loops and leftover work stop when the body ends. The
// store stamps its rows with the same TestClock while the layer lives.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import {
  Brain,
  Config,
  Db,
  Embedder,
  Engine,
  engineLayer,
  Mux,
  Sender,
  StraySource,
} from "../../src/engine-layer";
import type { EngineOptions } from "../../src/engine";
import type { Mux as MuxImpl } from "../../src/mux";
import type { Store } from "../../src/store";
import { TEST_NOW } from "./clock";
import { bindStoreClock, testConfig } from "./helpers";
import { testSeams } from "./seams";

// A TestClock that reads `at` before anything is built on it.
export const clockAt = (at: Date) =>
  Layer.effectDiscard(TestClock.setTime(at.getTime())).pipe(
    Layer.provideMerge(TestClock.layer()),
  );

// The store on the layer's Clock, the runner's, while the layer lives.
const storeOnClock = (store: Store) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const unbind = bindStoreClock(store, {
        now: () => clock.currentTimeMillisUnsafe(),
      });
      yield* Effect.addFinalizer(() => Effect.sync(unbind));
    }),
  );

// Config is freshHome()'s and Db its store, the other seams what the test set
// (fakeBrain(), the use* helpers in seams.ts); the mux is the file's
// FakeMux, set for the body and put back after.
export function engineTest(
  store: Store,
  mux: MuxImpl,
  options: Omit<
    EngineOptions,
    "config" | "seams" | "store" | "runner" | "jobs"
  > = {
    offline: true,
  },
  at: Date = TEST_NOW,
) {
  const seams = testSeams();
  return engineLayer(options).pipe(
    Layer.provide(
      Layer.mergeAll(
        Config.layer(testConfig()),
        Db.layer(store),
        Brain.layer(seams.brain),
        Mux.layer(mux),
        Sender.layer(seams.sender),
        Embedder.layer(seams.embedder),
        StraySource.layer(seams.strays),
        storeOnClock(store),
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
