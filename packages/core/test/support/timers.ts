// A Runner's timers on TestClock, for code that takes `Timers`
// (core/runner.ts): time moves only when the body says (TestClock.adjust).
// An engine's own timers run under engineTest.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import type * as Scope from "effect/Scope";
import type { Timers } from "../../src/runner";
import { TEST_NOW } from "./clock";
import { clockAt } from "./effect";

export const testTimers: Effect.Effect<Timers, never, Scope.Scope> = Effect.gen(
  function* () {
    const fork = yield* FiberSet.makeRuntime();
    const clock = yield* Clock.Clock;
    return {
      after(ms, fn) {
        const fiber = fork(Effect.delay(Effect.sync(fn), ms));
        return () => fiber.interruptUnsafe();
      },
      now: () => clock.currentTimeMillisUnsafe(),
    };
  },
);

export function runTimers<A, E>(
  body: (timers: Timers) => Effect.Effect<A, E>,
): Promise<A> {
  return testTimers.pipe(
    Effect.flatMap(body),
    Effect.scoped,
    Effect.provide(clockAt(TEST_NOW)),
    Effect.runPromise,
  );
}
