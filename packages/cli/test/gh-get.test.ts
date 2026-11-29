// `riker-tools gh-get` as an agent runs it. What it refuses never reaches
// gh; what it sends is the client's (client.test.ts).

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TOOLS = join(import.meta.dir, "../src/riker-tools.ts");

function run(args: string[]) {
  const home = mkdtempSync(join(tmpdir(), "riker-gh-get-"));
  // No gh on PATH: a refused path must fail before gh would run.
  const proc = Bun.spawnSync([process.execPath, TOOLS, "gh-get", ...args], {
    env: { ...process.env, RIKER_HOME: home, PATH: "/nowhere" },
  });
  return { code: proc.exitCode, err: proc.stderr.toString() };
}

describe("riker-tools gh-get", () => {
  test("refuses GraphQL and anything shaped like a flag", () => {
    expect(run(["graphql"])).toMatchObject({
      code: 2,
      err: expect.stringContaining("GraphQL is not offered"),
    });
    expect(run(["--", "-XPOST"])).toMatchObject({
      code: 2,
      err: expect.stringContaining("a path, not a flag"),
    });
  }, 30_000);
});
