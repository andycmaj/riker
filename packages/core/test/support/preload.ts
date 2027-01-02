// Every test starts from seams that reach nothing outside the test
// (seams.ts): no claude, no tmux, no ps, no model download, and the real
// riker-tools path, as the dev launcher would say. A test that called a seam
// it gave no fake fails, even when the code under test swallowed the throw.
import { afterEach, beforeEach } from "bun:test";
import { type PlainWork, plainWorkRunning } from "../../src/runner";
import { refusedCalls, resetSeams } from "./seams";
// The run's temp folder, and what it must not leave behind.
import "./leaks";

resetSeams();

beforeEach(() => resetSeams());

// Work a test left on a plain runner, named once by the test that left it.
// A warning until the tests that build an Engine move to its layer, where
// runEngine fails on it.
const warned = new WeakSet<PlainWork>();

afterEach(() => {
  const left = plainWorkRunning().filter((w) => !warned.has(w));
  for (const w of left) {
    warned.add(w);
  }
  if (left.length > 0) {
    console.warn(
      `the test left work running on plainRunner: ${left.map((w) => w.label).join(", ")}`,
    );
  }
});

afterEach(() => {
  const refused = refusedCalls();
  if (refused.length > 0) {
    throw new Error([...new Set(refused)].join("; "));
  }
});
