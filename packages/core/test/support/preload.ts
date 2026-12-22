// Every test starts from seams that reach nothing outside the test
// (seams.ts): no claude, no tmux, no ps, no model download, and the real
// riker-tools path, as the dev launcher would say. A test that called a seam
// it gave no fake fails, even when the code under test swallowed the throw.
import { afterEach, beforeEach } from "bun:test";
import { refusedCalls, resetSeams } from "./seams";
// The run's temp folder, and what it must not leave behind.
import "./leaks";

resetSeams();

beforeEach(() => resetSeams());

afterEach(() => {
  const refused = refusedCalls();
  if (refused.length > 0) {
    throw new Error([...new Set(refused)].join("; "));
  }
});
