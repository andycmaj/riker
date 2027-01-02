// `riker-tools note` as an agent runs it: its own process on the home's
// database. --file carries text a shell would mangle (quotes, $, newlines).

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "@riker/core/db";
import { paths } from "@riker/core/paths";
import { makeStore } from "@riker/core/store";
import { seenBefore } from "@riker/core/test/support/wait";

const TOOLS = join(import.meta.dir, "../src/riker-tools.ts");

function run(home: string, args: string[], stdin?: string) {
  const proc = Bun.spawnSync(["bun", TOOLS, "note", ...args], {
    env: {
      ...process.env,
      RIKER_HOME: home,
      RIKER_TASK_ID: "",
      RIKER_ASKED_BY: "",
    },
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
  });
  return {
    code: proc.exitCode,
    out: proc.stdout.toString(),
    err: proc.stderr.toString(),
  };
}

function notes(home: string) {
  process.env.RIKER_HOME = home;
  const db = openDb(paths.db());
  const out = makeStore(db)
    .listNotes(10)
    .map((n) => ({ label: n.label, body: n.body }));
  db.close();
  return out;
}

const tricky = `ready: "quoted", $HOME and \`ticks\`\nsecond line`;

describe("riker-tools note", () => {
  test("--file posts the file's text as it is", () => {
    const home = mkdtempSync(join(tmpdir(), "riker-note-"));
    const file = join(home, "note.txt");
    writeFileSync(file, `${tricky}\n`);
    const r = run(home, ["--label", "ready", "--file", file]);
    expect(r).toMatchObject({ code: 0, out: "posted\n" });
    expect(notes(home)).toEqual([{ label: "ready", body: tricky }]);
  }, 30_000);

  test("an older brief's label is posted as ready; a wrong one names them", () => {
    const home = mkdtempSync(join(tmpdir(), "riker-note-"));
    expect(run(home, ["--label", "ready to push", "done"]).code).toBe(0);
    const wrong = run(home, ["--label", "finished", "done"]);
    expect(wrong.code).toBe(1);
    expect(wrong.err).toContain("note | working on | blocked | ready");
    expect(notes(home)).toEqual([{ label: "ready", body: "done" }]);
  }, 30_000);

  test("--file - reads stdin, and a plain body still works", () => {
    const home = mkdtempSync(join(tmpdir(), "riker-note-"));
    expect(run(home, ["--file", "-"], tricky).code).toBe(0);
    expect(run(home, ["plain words"]).code).toBe(0);
    expect(
      notes(home)
        .map((n) => n.body)
        .sort(),
    ).toEqual([tricky, "plain words"].sort());
  }, 30_000);

  test("no body and no file, or a file that is not there, is refused", () => {
    const home = mkdtempSync(join(tmpdir(), "riker-note-"));
    const none = run(home, []);
    expect(none.code).toBe(1);
    expect(none.err).toContain("--file <path>");
    const missing = run(home, ["--file", join(home, "nope.txt")]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("cannot read");
  }, 30_000);
});

// `move note` is asked of the running Riker: the test stands in for it,
// reading the move riker-tools queued and finishing it.
// The first move queued in a home, read without migrating: the test opening
// the database for real while riker-tools migrates it fails one of the two.
function firstMove(db: string): { verb: string; args: string } | null {
  try {
    const ro = new Database(db, { readonly: true });
    try {
      return ro
        .query<{ verb: string; args: string }, []>(
          "SELECT verb, args FROM moves ORDER BY id LIMIT 1",
        )
        .get();
    } finally {
      ro.close();
    }
  } catch {
    // riker-tools has not made the database, or its tables, yet.
    return null;
  }
}

describe("riker-tools move note --file", () => {
  test("the file's text rides the move as its text, quotes and $ intact", async () => {
    const home = mkdtempSync(join(tmpdir(), "riker-note-"));
    // The database exists first, so riker-tools and the test never both
    // migrate a new one at once.
    process.env.RIKER_HOME = home;
    const store = makeStore(openDb(paths.db()));
    const file = join(home, "note.txt");
    writeFileSync(file, tricky);
    const proc = Bun.spawn(
      ["bun", TOOLS, "move", "note", "RIKER-0310", "--file", file],
      {
        env: {
          ...process.env,
          RIKER_HOME: home,
          RIKER_TASK_ID: "",
          RIKER_ASKED_BY: "",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    process.env.RIKER_HOME = home;
    // Looked for until it is there or riker-tools has ended: riker-tools
    // gives up on a move nobody picks up, and a slow start under load must
    // not hide what it asked.
    const seen = await seenBefore(() => firstMove(paths.db()), proc.exited);
    expect(seen?.verb).toBe("note");
    expect(JSON.parse(seen!.args)).toEqual({
      task: "RIKER-0310",
      text: tricky,
    });
    store.abandonMove(store.pendingMoves()[0].id, "the test is not Riker");
    expect(await proc.exited).toBe(1);
  }, 30_000);

  test("text and --file both is refused", () => {
    const home = mkdtempSync(join(tmpdir(), "riker-note-"));
    const file = join(home, "note.txt");
    writeFileSync(file, "x");
    const proc = Bun.spawnSync(
      ["bun", TOOLS, "move", "note", "RIKER-0310", "inline", "--file", file],
      { env: { ...process.env, RIKER_HOME: home } },
    );
    expect(proc.exitCode).toBe(1);
    expect(proc.stderr.toString()).toContain("not both");
  }, 30_000);
});
