import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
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

describe("the plain runner's work", () => {
  test("idle waits for spawned and tracked work, work they start included", async () => {
    const runner = plainRunner();
    const answers: (() => void)[] = [];
    const held = () => new Promise<void>((r) => answers.push(r));
    runner.spawn("one", () =>
      held().then(() => {
        runner.spawn("two", held);
      }),
    );
    const tracked = runner.track(held);
    let quiet = false;
    const waited = runner.idle().then(() => {
      quiet = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(quiet).toBe(false);
    answers.shift()!();
    answers.shift()!();
    await tracked;
    await new Promise((r) => setImmediate(r));
    expect(quiet).toBe(false);
    answers.shift()!();
    await waited;
    expect(quiet).toBe(true);
  });

  test("idle waits for tracked work alone", async () => {
    const runner = plainRunner();
    let answer = () => {};
    const tracked = runner.track(() => new Promise<void>((r) => (answer = r)));
    let quiet = false;
    const waited = runner.idle().then(() => {
      quiet = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(quiet).toBe(false);
    answer();
    await tracked;
    await waited;
    expect(quiet).toBe(true);
  });

  test("a tracked rejection is the caller's; a spawned one is logged", async () => {
    const runner = plainRunner();
    const boom = new Error("boom");
    await expect(runner.track(() => Promise.reject(boom))).rejects.toBe(boom);
    runner.spawn("fails", () => Promise.reject(boom));
    await runner.idle();
  });

  test("stop clears timeouts as well as loops", () => {
    const runner = plainRunner();
    let ran = 0;
    runner.after(1, () => {
      ran++;
    });
    runner.stop();
    return new Promise<void>((resolve) => {
      runner.after(5, () => {
        expect(ran).toBe(0);
        resolve();
      });
    });
  });
});
