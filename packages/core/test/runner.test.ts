import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { plainRunner, type Runner } from "../src/runner";

// Never called: tsc checks these lines, and each @ts-expect-error fails
// typecheck if its line ever compiles.
function wrongBodies(runner: Runner): void {
  // @ts-expect-error a Promise would be dropped unawaited
  runner.every("x", 1, () => Promise.resolve());
  // @ts-expect-error an async body is a Promise too
  runner.every("x", 1, async () => {});
  // @ts-expect-error an Effect would be built and never run
  runner.every("x", 1, () => Effect.void);
  // @ts-expect-error a value is a sign the body was meant for something else
  runner.every("x", 1, () => 1);
  // @ts-expect-error after holds the same as every
  runner.after(1, () => Effect.void);
}

describe("the runner's loop and timeout bodies", () => {
  test("take a body that returns nothing", () => {
    const runner = plainRunner();
    let ran = 0;
    const cancel = runner.after(60_000, () => {
      ran++;
    });
    runner.every("x", 60_000, () => {
      ran++;
    });
    cancel();
    runner.stop();
    expect(ran).toBe(0);
    expect(typeof wrongBodies).toBe("function");
  });
});
