// The one date tests run on. A test never reads the clock (lint:
// riker/no-wall-clock); it names its dates, and where the code under test
// reads the clock itself, freezes it here so both agree.
//
// setSystemTime freezes Date (it does not tick), and with it the rows a
// freshHome store stamps outside an engine layer; it does not reach
// performance.now(). Under the layer, TestClock stamps them (engineTest).
import { afterEach, beforeEach, setSystemTime } from "bun:test";

export const TEST_NOW = new Date("2026-11-13T09:00:00Z");

let current = TEST_NOW;

// Every test in the calling file runs with Date frozen at `at`.
export function frozenClock(at: Date = TEST_NOW): Date {
  beforeEach(() => {
    current = at;
    setSystemTime(at);
  });
  afterEach(() => {
    setSystemTime();
  });
  return at;
}

// One test's body with Date frozen at `at`, for a file whose other tests
// wait on real time (a pickup deadline, a poll interval).
export async function withClock<T>(
  at: Date,
  body: () => T | Promise<T>,
): Promise<T> {
  setSystemTime(at);
  try {
    return await body();
  } finally {
    setSystemTime();
  }
}

// Moves a frozen clock on by `ms`, for code that orders what happened by
// when (a since cursor, events in turn).
export function advanceClock(ms: number): Date {
  current = new Date(current.getTime() + ms);
  setSystemTime(current);
  return current;
}
