import { describe, expect, test } from "bun:test";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import { TestClock } from "effect/testing";
import {
  addedJitter,
  capped,
  delayAt,
  equalJitter,
  stepper,
} from "../src/schedule";

const fixed = (r: number): Random.Random => ({
  nextDoubleUnsafe: () => r,
  nextIntUnsafe: () => 0,
});

describe("a schedule stepped by hand", () => {
  test("gives each wait in turn, then null once done", () => {
    const step = stepper(
      Schedule.exponential("1 second").pipe(Schedule.upTo({ times: 3 })),
    );
    expect([step(0), step(0), step(0), step(0)]).toEqual([
      1_000,
      2_000,
      4_000,
      null,
    ]);
  });

  test("delayAt reads one recurrence of a fresh schedule", () => {
    const policy = Schedule.exponential(60_000, 4).pipe(
      Schedule.upTo({ times: 3 }),
    );
    expect([1, 2, 3, 4].map((n) => delayAt(policy, n))).toEqual([
      60_000,
      240_000,
      960_000,
      null,
    ]);
  });

  test("capped never waits past its cap", () => {
    const step = stepper(Schedule.exponential("1 second").pipe(capped(3_000)));
    expect([step(0), step(0), step(0), step(0)]).toEqual([
      1_000, 2_000, 3_000, 3_000,
    ]);
  });

  test("jitter takes the random source it is given", () => {
    const base = Schedule.spaced("1 second");
    expect(stepper(equalJitter(base), () => 0)(0)).toBe(500);
    expect(stepper(equalJitter(base), () => 1)(0)).toBe(1_000);
    expect(stepper(addedJitter(base), () => 0)(0)).toBe(1_000);
    expect(stepper(addedJitter(base), () => 1)(0)).toBe(1_250);
  });
});

describe("the same policy under Effect.retry", () => {
  test("waits on the virtual clock, not the wall's", async () => {
    const policy = Schedule.exponential("1 minute").pipe(
      capped("3 minutes"),
      equalJitter,
      Schedule.upTo({ times: 3 }),
    );
    const at: number[] = [];
    const flaky = Effect.gen(function* () {
      at.push(yield* Clock.currentTimeMillis);
      if (at.length < 4) {
        return yield* Effect.fail("down");
      }
      return "up";
    });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(flaky.pipe(Effect.retry(policy)));
        yield* TestClock.adjust("10 minutes");
        return yield* Fiber.await(fiber);
      }).pipe(
        Effect.provideService(Random.Random, fixed(1)),
        Effect.provide(TestClock.layer()),
      ),
    );
    expect(result._tag).toBe("Success");
    expect(at).toEqual([0, 60_000, 180_000, 360_000]);
  });
});
