// riker-tools' entry loads: it reaches core in its own order, so an import
// cycle read at module level can break it while every core test passes.
// --help loads every command and answers before the home is read.

import { expect, test } from "bun:test";
import { join } from "node:path";

test("the riker-tools entry loads", () => {
  const run = Bun.spawnSync({
    cmd: [
      process.execPath,
      join(import.meta.dir, "../src/riker-tools.ts"),
      "--help",
    ],
    stderr: "pipe",
    stdout: "pipe",
  });
  expect(run.stderr.toString()).toBe("");
  expect(run.stdout.toString()).toContain("knowledge");
  expect(run.exitCode).toBe(0);
});
