// `riker-tools move <verb> --file` as an agent runs it: riker-tools reads
// the file, from any path, and the queued move carries its text. The test
// stands in for the running Riker, finishing the move riker-tools queued.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "@riker/core/db";
import { paths } from "@riker/core/paths";
import { makeStore, type Store } from "@riker/core/store";
import { seenBefore } from "@riker/core/test/support/wait";

const TOOLS = join(import.meta.dir, "../src/riker-tools.ts");

const BRIEF = `# What to change\n\nQuotes "here", $HOME and \`ticks\`.\n`;

// A home whose database exists, so riker-tools and the test never both
// migrate a new one at once.
let store: Store;
function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), "riker-move-file-"));
  process.env.RIKER_HOME = home;
  store = makeStore(openDb(paths.db()));
  return home;
}

async function queued(home: string, argv: string[], ok: boolean) {
  const proc = Bun.spawn(["bun", TOOLS, "move", ...argv], {
    env: {
      ...process.env,
      RIKER_HOME: home,
      RIKER_TASK_ID: "",
      RIKER_ASKED_BY: "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  // Looked for until it is there or riker-tools has ended, so a slow start
  // under load changes how long the wait takes, never how it ends.
  const move = await seenBefore(() => store.pendingMoves()[0], proc.exited);
  if (!move) {
    proc.kill();
    await proc.exited;
    throw new Error(
      `nothing queued: ${await new Response(proc.stderr).text()}`,
    );
  }
  const args = JSON.parse(move.args) as Record<string, string>;
  store.claimMove(move.id);
  store.finishMove(move.id, ok, ok ? "made" : "refused");
  return { verb: move.verb, args, code: await proc.exited };
}

describe("riker-tools move --file", () => {
  test("move brief reads a file outside drafts/docs and leaves it", async () => {
    const home = newHome();
    const file = join(home, "work", "437", "brief.md");
    mkdirSync(join(home, "work", "437"), { recursive: true });
    writeFileSync(file, BRIEF);
    const got = await queued(
      home,
      ["brief", "RIKER-0437", "--file", file],
      true,
    );
    expect(got).toEqual({
      verb: "brief",
      args: { task: "RIKER-0437", text: BRIEF },
      code: 0,
    });
    expect(existsSync(file)).toBe(true);
  }, 30_000);

  test("move new and propose_doc carry the text, never the path", async () => {
    const home = newHome();
    const file = join(home, "brief.md");
    writeFileSync(file, BRIEF);
    const made = await queued(home, ["new", "A title", "--file", file], true);
    expect(made.args).toEqual({ title: "A title", brief: BRIEF });
    const doc = await queued(
      home,
      ["propose_doc", "--doc", "JOB", "--file", file],
      true,
    );
    expect(doc.args).toEqual({ doc: "JOB", text: BRIEF });
  }, 30_000);

  test("a drafts/docs file goes only once the move is made", async () => {
    const home = newHome();
    const drafts = join(home, "drafts", "docs");
    mkdirSync(drafts, { recursive: true });
    const draft = join(drafts, "JOB.md");
    writeFileSync(draft, BRIEF);
    const argv = ["propose_doc", "--doc", "JOB", "--file", "JOB.md"];
    const refused = await queued(home, argv, false);
    expect(refused.code).toBe(1);
    expect(existsSync(draft)).toBe(true);
    const made = await queued(home, argv, true);
    expect(made).toMatchObject({ args: { text: BRIEF }, code: 0 });
    expect(existsSync(draft)).toBe(false);
  }, 30_000);
});
