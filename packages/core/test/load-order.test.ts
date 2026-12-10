// A module that is the first of core a process (or a lone test file) loads
// must evaluate: a cycle that reads an import at module level before its
// owner has run throws "Cannot access ... before initialization", but only
// for some entry orders, so a whole-suite run can hide it.

import { expect, test } from "bun:test";
import { join } from "node:path";

const SRC = join(import.meta.dir, "../src");

const ENTRIES = ["hooks", "adopt", "background", "turn-check", "strays"];

for (const entry of ENTRIES) {
  test(`${entry} loads first`, () => {
    const run = Bun.spawnSync({
      cmd: [
        process.execPath,
        "-e",
        `await import(${JSON.stringify(join(SRC, entry))})`,
      ],
      stderr: "pipe",
      stdout: "pipe",
    });
    expect(run.stderr.toString()).not.toContain("before initialization");
    expect(run.exitCode).toBe(0);
  });
}
