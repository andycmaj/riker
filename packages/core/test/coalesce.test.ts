import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { coalesce } from "../src/coalesce";
import type { Timers } from "../src/runner";
import { runTimers } from "./support/timers";

function counted(timers: Timers) {
  const seen = { runs: 0 };
  return { seen, c: coalesce(() => seen.runs++, 16, timers) };
}

describe("coalesce", () => {
  test("a burst of schedules runs once", () =>
    runTimers((timers) =>
      Effect.gen(function* () {
        const { seen, c } = counted(timers);
        for (let i = 0; i < 50; i++) {
          c.schedule();
        }
        yield* TestClock.adjust("15 millis");
        expect(seen.runs).toBe(0);
        yield* TestClock.adjust("1 millis");
        expect(seen.runs).toBe(1);
        yield* TestClock.adjust("1 second");
        expect(seen.runs).toBe(1);
      }),
    ));

  test("a schedule after the run runs again", () =>
    runTimers((timers) =>
      Effect.gen(function* () {
        const { seen, c } = counted(timers);
        c.schedule();
        yield* TestClock.adjust("16 millis");
        c.schedule();
        yield* TestClock.adjust("16 millis");
        expect(seen.runs).toBe(2);
      }),
    ));

  test("flush runs a pending call now, and only once", () =>
    runTimers((timers) =>
      Effect.gen(function* () {
        const { seen, c } = counted(timers);
        c.schedule();
        c.flush();
        expect(seen.runs).toBe(1);
        yield* TestClock.adjust("1 second");
        expect(seen.runs).toBe(1);
      }),
    ));

  test("flush with nothing pending does nothing", () =>
    runTimers((timers) =>
      Effect.sync(() => {
        const { seen, c } = counted(timers);
        c.flush();
        expect(seen.runs).toBe(0);
      }),
    ));

  test("cancel drops a pending call", () =>
    runTimers((timers) =>
      Effect.gen(function* () {
        const { seen, c } = counted(timers);
        c.schedule();
        c.cancel();
        yield* TestClock.adjust("1 second");
        expect(seen.runs).toBe(0);
      }),
    ));
});
