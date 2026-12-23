// A move's --file is read by the caller, any path it can read, and the
// engine never opens a path a move names: a path that reaches it is
// refused before any file is touched.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { Engine } from "../src/engine";
import { readMoveFiles } from "../src/move-files";
import { MOVES } from "../src/moves";
import { docDraftsDir } from "../src/paths";
import { type Store, taskRef } from "../src/store";
import { Kind, MoveStatus } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { testSeams, useMux } from "./support/seams";
import { askMove } from "./support/move-files";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";

let store: Store;

let engine: Engine;

beforeEach(() => {
  store = freshHome({ repos: { "acme/api": "/src/api" } });
  fakeBrain(() => null);
  useMux(new FakeMux());
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

function write(path: string, text: string): string {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, text);
  return path;
}

const home = () => process.env.RIKER_HOME!;

const FILE_MOVES = Object.entries(MOVES).filter(([, spec]) =>
  Object.values(spec.args).some((a) => a.fileInto),
);

describe("the engine never opens a path a move names", () => {
  const SPIED = [
    "readFileSync",
    "openSync",
    "existsSync",
    "statSync",
    "realpathSync",
    "createReadStream",
  ] as const;
  let spies: ReturnType<typeof spyOn>[] = [];
  let bunFile: ReturnType<typeof spyOn>;

  afterEach(() => {
    for (const spy of spies) {
      spy.mockRestore();
    }
    bunFile?.mockRestore();
    spies = [];
  });

  test("every move that takes --file has a text arg it reads into", () => {
    expect(FILE_MOVES.map(([verb]) => verb).sort()).toEqual(
      [
        "brief",
        "new",
        "note",
        "plan",
        "propose_doc",
        "request_plan_changes",
        "review_closed",
        "sync_propose",
      ].sort(),
    );
    for (const [verb, spec] of Object.entries(MOVES)) {
      for (const [name, arg] of Object.entries(spec.args)) {
        if (name === "file") {
          expect({ verb, into: arg.fileInto }).toMatchObject({
            verb,
            into: expect.any(String),
          });
        }
        if (arg.fileInto) {
          expect(spec.args[arg.fileInto]).toBeDefined();
        }
      }
    }
  });

  test("a path given to any file move is refused, and no file call sees it", async () => {
    const task = engine.desk.newTask("Target", Kind.coding, "old brief");
    const ref = taskRef(task.id);
    const secret = write(join(home(), "secret", "key.md"), "SECRET-MARKER\n");
    spies = SPIED.map((name) => spyOn(fs, name));
    bunFile = spyOn(Bun, "file");
    for (const [verb, spec] of FILE_MOVES) {
      const [name] = Object.entries(spec.args).find(([, a]) => a.fileInto)!;
      const args: Record<string, string> = {
        task: ref,
        title: "x",
        doc: "JOB",
        project: "nope",
        base: "0",
        [name]: secret,
      };
      const direct = await engine.runMove(verb, args, "assistant");
      expect({ verb, ...direct }).toEqual({
        verb,
        ok: false,
        result: expect.stringContaining("not a path"),
      });
      // The same through the bus, as a move row any process can write.
      const row = store.enqueueMove(verb, args, "assistant");
      await engine.drainMoves();
      expect(store.getMove(row.id)).toMatchObject({
        status: MoveStatus.failed,
        result: expect.stringContaining("not a path"),
      });
    }
    const touched = () =>
      [...spies, bunFile].flatMap((s) =>
        s.mock.calls.filter((call: unknown[]) =>
          call.some((a) => String(a).includes("secret")),
        ),
      );
    expect(touched()).toEqual([]);
    expect(store.getTask(task.id)!.summary).toBe("old brief");
    // The spies do see a read of that path, as riker-tools makes it.
    await readMoveFiles(
      MOVES.note!,
      { file: secret },
      { cwd: home(), stdin: () => Promise.resolve("") },
    );
    expect(touched().length).toBeGreaterThan(0);
  });
});

describe("riker-tools reads the file", () => {
  const io = (cwd = home(), stdin = "") => ({
    cwd,
    stdin: () => Promise.resolve(stdin),
  });

  test("any readable path: the text replaces --file, the file stays", async () => {
    const file = write(join(home(), "work", "437", "brief.md"), "# Why\n\nx\n");
    const got = await readMoveFiles(
      MOVES.brief!,
      { task: "RIKER-1", file },
      io(),
    );
    expect(got.values).toEqual({ task: "RIKER-1", text: "# Why\n\nx\n" });
    expect(got.drafts).toEqual([]);
  });

  test("a relative path reads from where the caller stands, else drafts", async () => {
    write(join(home(), "work", "here.md"), "from cwd");
    write(join(docDraftsDir(), "there.md"), "from drafts");
    const cwd = join(home(), "work");
    const here = await readMoveFiles(MOVES.new!, { file: "here.md" }, io(cwd));
    expect(here).toEqual({ values: { brief: "from cwd" }, drafts: [] });
    const there = await readMoveFiles(
      MOVES.new!,
      { file: "there.md" },
      io(cwd),
    );
    expect(there).toEqual({
      values: { brief: "from drafts" },
      drafts: [join(docDraftsDir(), "there.md")],
    });
  });

  test("- reads stdin", async () => {
    const got = await readMoveFiles(
      MOVES.propose_doc!,
      { doc: "JOB", file: "-" },
      io(home(), "# JOB\n"),
    );
    expect(got.values).toEqual({ doc: "JOB", text: "# JOB\n" });
  });

  test("refuses both, a missing file and an empty one", async () => {
    const empty = write(join(home(), "empty.md"), "  \n");
    const cases: [Record<string, string>, string][] = [
      [{ text: "y", file: empty }, "give --text or --file, not both"],
      [{ file: join(home(), "nope.md") }, "cannot read"],
      [{ file: empty }, "is empty"],
    ];
    for (const [args, want] of cases) {
      expect(readMoveFiles(MOVES.brief!, args, io())).rejects.toThrow(want);
    }
  });

  test("a draft goes once the move is made; a refused move keeps it", async () => {
    const task = engine.desk.newTask("Target", Kind.general, "old");
    const ref = taskRef(task.id);
    const draft = write(join(docDraftsDir(), "b.md"), "# new brief\n");
    const refused = await askMove(engine, "brief", {
      task: "RIKER-9999",
      file: draft,
    });
    expect(refused.ok).toBe(false);
    expect(fs.existsSync(draft)).toBe(true);
    expect(
      (await askMove(engine, "brief", { task: ref, file: draft })).ok,
    ).toBe(true);
    expect(store.getTask(task.id)!.summary).toBe("# new brief");
    expect(fs.existsSync(draft)).toBe(false);
  });
});
