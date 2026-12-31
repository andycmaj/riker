// Retry and backoff policies are Effect Schedules, one vocabulary for every
// wait. Effect.retry and Effect.repeat run one inside a fiber. Where the
// count outlives a fiber (a gate that answers between polls, a message's
// attempts kept in the database), the caller steps the schedule by hand:
// each step is one more recurrence and says how long to wait, or that the
// schedule is done. A test steps a policy the same way, or runs it under
// TestClock.

import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";

// One step: the wait in milliseconds, or null once the schedule is done.
export type Step = (now: number) => number | null;

// Effect's Random over a plain source, so a policy's jitter can be pinned.
function randomOf(next: () => number): Random.Random {
  return {
    nextDoubleUnsafe: next,
    nextIntUnsafe: () => Math.floor(next() * Number.MAX_SAFE_INTEGER),
  };
}

// The schedule from its first recurrence. `random` stands in for Effect's
// Random in jittered delays.
export function stepper(
  schedule: Schedule.Schedule<unknown>,
  random?: () => number,
): Step {
  const run = <A, E>(effect: Effect.Effect<A, E>) =>
    random
      ? Effect.provideService(effect, Random.Random, randomOf(random))
      : effect;
  const step = Effect.runSync(Schedule.toStep(schedule));
  return (now) => {
    const exit = Effect.runSyncExit(run(step(now, undefined)));
    if (Exit.isSuccess(exit)) {
      return Duration.toMillis(exit.value[1]);
    }
    if (
      exit.cause.reasons.some(
        (r) => Cause.isFailReason(r) && Cause.isDone(r.error),
      )
    ) {
      return null;
    }
    throw Cause.squash(exit.cause);
  };
}

// The wait before recurrence `n` (from 1) of a fresh schedule, or null when
// it is done by then: for a count kept outside any fiber.
export function delayAt(
  schedule: Schedule.Schedule<unknown>,
  n: number,
  random?: () => number,
): number | null {
  const step = stepper(schedule, random);
  let wait: number | null = null;
  for (let i = 0; i < n; i++) {
    wait = step(0);
    if (wait === null) {
      return null;
    }
  }
  return wait;
}

// Never longer than `cap`.
export const capped =
  (cap: Duration.Input) =>
  <O, I>(self: Schedule.Schedule<O, I>): Schedule.Schedule<O, I> =>
    Schedule.modifyDelay(self, ({ duration }) =>
      Effect.succeed(Duration.min(duration, Duration.fromInputUnsafe(cap))),
    );

// Equal jitter: somewhere in the second half of each wait, so clients that
// failed together do not come back on the same second.
export const equalJitter = <O, I>(
  self: Schedule.Schedule<O, I>,
): Schedule.Schedule<O, I> =>
  Schedule.modifyDelay(self, ({ duration }) =>
    Effect.map(Random.next, (r) => {
      const ms = Duration.toMillis(duration);
      return Duration.millis(ms / 2 + (r * ms) / 2);
    }),
  );

// Jitter that only adds, up to a quarter: for a wait asked of Riker that
// must not come early.
export const addedJitter = <O, I>(
  self: Schedule.Schedule<O, I>,
): Schedule.Schedule<O, I> =>
  Schedule.modifyDelay(self, ({ duration }) =>
    Effect.map(Random.next, (r) => {
      const ms = Duration.toMillis(duration);
      return Duration.millis(ms + (r * ms) / 4);
    }),
  );
