import { test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SCRATCH_MARK } from "../../../src/scratch-home";
import { realTmp } from "../leaks";

test("makes a folder where the run's TMPDIR does not reach", () => {
  mkdirSync(join(realTmp, "riker-stray-1"));
  // A home a live run holds is that run's, not a leak.
  const held = join(realTmp, "riker-demo-held");
  mkdirSync(held);
  writeFileSync(join(held, SCRATCH_MARK), `${process.pid}\n`);
});
