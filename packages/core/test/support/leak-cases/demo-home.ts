import { test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("runs in a demo home and leaves it", () => {
  process.env.RIKER_HOME = mkdtempSync(join(tmpdir(), "riker-demo-"));
});
