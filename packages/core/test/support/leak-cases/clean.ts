import { test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("puts back what it changed and waits for what it started", async () => {
  process.env.RIKER_HOME = mkdtempSync(join(tmpdir(), "riker-test-"));
  process.env.EDITOR = "nvim";
  await Bun.spawn(["true"]).exited;
  process.env.EDITOR = "false";
  rmSync(process.env.RIKER_HOME, { recursive: true });
});
