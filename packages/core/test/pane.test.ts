import { beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { paneCommand } from "../src/mux";
import { runInPane } from "../src/pane";
import type { Timers } from "../src/runner";
import { FakeMux } from "./support/fake-mux";
import { testSeams, useMux } from "./support/seams";
import { runTimers } from "./support/timers";

let fake: FakeMux;

beforeEach(() => {
  fake = new FakeMux();
  useMux(fake);
});

test("without --wait it splits the caller's window and answers the pane", async () => {
  const result = await runInPane(testSeams(), {
    paneId: "%3",
    cwd: "/repo",
    argv: ["revdiff", "HEAD"],
    zoom: true,
    wait: false,
  });
  expect(result.exitCode).toBeNull();
  expect(fake.splits).toEqual([
    {
      paneId: "%3",
      cwd: "/repo",
      argv: ["revdiff", "HEAD"],
      zoom: true,
      id: result.paneId,
    },
  ]);
});

// Reads the exit file every 300 ms and asks tmux on every tenth read, the
// first at 2.7 s.
const waiting = (timers: Timers) =>
  runInPane(
    testSeams(),
    { paneId: "%3", cwd: "/repo", argv: ["revdiff"], zoom: true, wait: true },
    timers,
  );

test("--wait blocks until the pane closes and passes its exit code on", () =>
  runTimers((timers) =>
    Effect.gen(function* () {
      const running = waiting(timers);
      yield* TestClock.adjust("300 millis");
      const split = fake.splits[0];
      expect(split?.exitFile).toBeString();
      writeFileSync(split?.exitFile ?? "", "10\n");
      fake.livePanes.delete(split?.id ?? "");
      yield* TestClock.adjust("300 millis");
      expect((yield* Effect.promise(() => running)).exitCode).toBe(10);
    }),
  ));

test("a pane killed before its command finished counts as a failure", () =>
  runTimers((timers) =>
    Effect.gen(function* () {
      const running = waiting(timers);
      yield* TestClock.adjust("300 millis");
      fake.livePanes.clear();
      yield* TestClock.adjust("2400 millis");
      expect((yield* Effect.promise(() => running)).exitCode).toBe(1);
    }),
  ));

test("waiting reads the exit file and asks tmux only every aliveMs", () =>
  runTimers((timers) =>
    Effect.gen(function* () {
      const running = waiting(timers);
      yield* TestClock.adjust("2699 millis");
      expect(fake.aliveChecks).toBe(0);
      yield* TestClock.adjust("1 millis");
      expect(fake.aliveChecks).toBe(1);
      yield* TestClock.adjust("3 seconds");
      expect(fake.aliveChecks).toBe(2);
      writeFileSync(fake.splits[0]?.exitFile ?? "", "0\n");
      yield* TestClock.adjust("300 millis");
      expect((yield* Effect.promise(() => running)).exitCode).toBe(0);
      expect(fake.aliveChecks).toBe(2);
    }),
  ));

test("an exit file still being written is not read as a code", () =>
  runTimers((timers) =>
    Effect.gen(function* () {
      const running = waiting(timers);
      yield* TestClock.adjust("300 millis");
      const file = fake.splits[0]?.exitFile ?? "";
      writeFileSync(file, "");
      yield* TestClock.adjust("300 millis");
      writeFileSync(file, "3\n");
      yield* TestClock.adjust("300 millis");
      expect((yield* Effect.promise(() => running)).exitCode).toBe(3);
    }),
  ));

test("the pane's command line records the exit code before the pane closes", () => {
  expect(paneCommand(["revdiff", "--output=/tmp/a b"])).toBe(
    "revdiff '--output=/tmp/a b'",
  );
  expect(paneCommand(["revdiff"], "/tmp/x/exit")).toBe(
    "revdiff; echo $? > /tmp/x/exit",
  );
});
