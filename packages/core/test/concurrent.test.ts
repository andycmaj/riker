import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { mapLimit } from "../src/concurrent";
import { sleep } from "../src/runner";
import { runTimers } from "./support/timers";

describe("mapLimit", () => {
  test("keeps the input's order, with at most limit calls out at once", () =>
    runTimers((timers) =>
      Effect.gen(function* () {
        let inFlight = 0;
        let most = 0;
        const run = mapLimit([5, 1, 4, 2, 3, 0], 3, async (n) => {
          inFlight++;
          most = Math.max(most, inFlight);
          await sleep(timers, n);
          inFlight--;
          return n * 10;
        });
        yield* TestClock.adjust("15 millis");
        expect(yield* Effect.promise(() => run)).toEqual([
          50, 10, 40, 20, 30, 0,
        ]);
        expect(most).toBe(3);
      }),
    ));

  test("the first error rejects the run, and nothing new starts after it", () =>
    runTimers((timers) =>
      Effect.gen(function* () {
        const started: number[] = [];
        const run = mapLimit([0, 1, 2, 3, 4, 5], 2, async (n) => {
          started.push(n);
          if (n === 1) {
            throw new Error("rate limited");
          }
          await sleep(timers, 1);
          return n;
        });
        const failed = run.catch((err: unknown) => err);
        yield* TestClock.adjust("1 millis");
        expect(yield* Effect.promise(() => failed)).toEqual(
          new Error("rate limited"),
        );
        expect(started).toEqual([0, 1]);
      }),
    ));

  test("nothing to do is nothing", async () => {
    expect(await mapLimit([], 4, async () => 1)).toEqual([]);
  });
});
