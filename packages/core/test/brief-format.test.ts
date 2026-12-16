// A brief written as short labeled paragraphs (BRIEF_STYLE) keeps its line
// breaks from the move that makes it, through the store, to every place it
// is read back: the agent's prompt, riker-tools task, a task action.

import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { codingBrief, codingLaunch, turnPrompt } from "../src/agents";
import { assistantSystem } from "../src/assistant";
import { Engine } from "../src/engine";
import { taskDetail } from "../src/lookup";
import { managerSystem } from "../src/manager";
import { BRIEF_OMITS, BRIEF_STYLE, MOVES } from "../src/moves";
import { docDraftsDir } from "../src/paths";
import { labeled } from "../src/rows";
import { type Store, taskRef, parseTaskRef } from "../src/store";
import { MoveStatus, NoteLabel } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { askMove } from "./support/move-files";
import { config, fakeBrain, freshHome, testConfig } from "./support/helpers";
import { testSeams, useMux } from "./support/seams";

let store: Store;

const BRIEF = [
  "What to change",
  "Show the brief with its paragraph breaks.",
  "",
  "Where",
  "packages/tui/src/components/canvas.tsx",
  "  keep this indent",
  "",
  "Owner's words",
  "favor whitespace over more symbols",
].join("\n");

let engine: Engine;

beforeEach(() => {
  store = freshHome({ repos: { "acme/api": "/src/api" } });
  fakeBrain(() => null);
  useMux(new FakeMux());
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

function draft(name: string, text: string): string {
  const file = join(docDraftsDir(), name);
  writeFileSync(file, text);
  return file;
}

async function made(args: Record<string, string>) {
  const out = await askMove(engine, "new", {
    title: "Readable briefs",
    kind: "coding",
    repo: "acme/api",
    ...args,
  });
  expect(out.ok).toBe(true);
  const ref = out.result.match(/RIKER-\d+/)![0];
  return store.getTask(parseTaskRef(ref)!)!;
}

describe("a brief with blank lines", () => {
  test("survives the moves bus inline, as riker-tools sends it", async () => {
    // riker-tools enqueues the args as given and the engine drains them.
    const move = store.enqueueMove(
      "new",
      {
        title: "Readable briefs",
        kind: "coding",
        repo: "acme/api",
        brief: `${BRIEF}\n`,
      },
      "assistant",
    );
    await engine.drainMoves();
    const row = store.getMove(move.id)!;
    expect(row.status).toBe(MoveStatus.done);
    const task = store.getTask(
      parseTaskRef(row.result!.match(/RIKER-\d+/)![0])!,
    )!;
    expect(task.summary).toBe(BRIEF);
  });

  test("comes from a draft file, which goes once the task is made", async () => {
    const file = draft(
      "brief.txt",
      `# 12 starts a line, which Bash denies inline\n\n${BRIEF}\n`,
    );
    const task = await made({ file });
    expect(task.summary).toBe(
      `# 12 starts a line, which Bash denies inline\n\n${BRIEF}`,
    );
    expect(existsSync(file)).toBe(false);
  });

  test("a refused move keeps its draft to call again with", async () => {
    const file = draft("kept.txt", BRIEF);
    const out = await askMove(engine, "new", {
      title: "x",
      project: "nope",
      file,
    });
    expect(out.ok).toBe(false);
    expect(existsSync(file)).toBe(true);
  });

  test("takes --brief or --file, not both", async () => {
    const file = draft("both.txt", BRIEF);
    expect(
      (await askMove(engine, "new", { title: "x", brief: "y", file })).result,
    ).toBe("give --brief or --file, not both");
  });

  test("comes from a file anywhere the caller can read, which it keeps", async () => {
    const outside = join(process.env.RIKER_HOME!, "work", "437", "brief.md");
    mkdirSync(dirname(outside), { recursive: true });
    writeFileSync(outside, `# Heading\n\n${BRIEF}\n`);
    const task = await made({ file: outside });
    expect(task.summary).toBe(`# Heading\n\n${BRIEF}`);
    expect(existsSync(outside)).toBe(true);
  });

  test("move brief rewrites it from a file or inline, breaks kept", async () => {
    const task = await made({ brief: "one line" });
    const ref = taskRef(task.id);
    const file = draft("again.txt", BRIEF);
    expect((await askMove(engine, "brief", { task: ref, file })).ok).toBe(true);
    expect(store.getTask(task.id)!.summary).toBe(BRIEF);
    expect(existsSync(file)).toBe(false);
    expect(
      (
        await engine.runMove("brief", {
          task: ref,
          text: `${BRIEF}\n\nWhy\nmore`,
        })
      ).ok,
    ).toBe(true);
    expect(store.getTask(task.id)!.summary).toBe(`${BRIEF}\n\nWhy\nmore`);
    expect((await engine.runMove("brief", { task: ref })).result).toBe(
      "brief needs --text or --file",
    );
  });

  test("reaches the coding agent's prompt file unchanged", async () => {
    const task = await made({ brief: BRIEF });
    expect(codingBrief(store, config(), task)).toContain(
      `## The task\n${taskRef(task.id)}: Readable briefs\n${BRIEF}\n`,
    );
    const launch = codingLaunch(store, config(), task);
    const file =
      launch.argv[launch.argv.indexOf("--append-system-prompt-file") + 1];
    expect(readFileSync(file, "utf8")).toContain(`\n${BRIEF}\n`);
  });

  test("sits under its label where a task is read back, never run into it", async () => {
    const task = await made({ brief: BRIEF });
    expect(taskDetail(store, task)).toContain(`\nSummary:\n${BRIEF}\n`);
    expect(turnPrompt(store, task, [], "test")).toContain(
      `\nSummary:\n${BRIEF}\n`,
    );
  });
});

describe("how briefs are asked for", () => {
  test("the Assistant is told the style; a coding agent does not pay for it", async () => {
    expect(assistantSystem(config())).toContain(BRIEF_STYLE);
    const task = await made({ brief: "x" });
    expect(codingBrief(store, config(), task)).not.toContain(BRIEF_STYLE);
  });

  test("brief writers leave delivery to the brain docs", () => {
    for (const word of ["push", "PR", "merges", "done", "CODING.md"]) {
      expect(BRIEF_OMITS).toContain(word);
    }
    expect(assistantSystem(config())).toContain(BRIEF_OMITS);
    const project = store.createProject({
      name: "Briefs",
      tmuxSession: "briefs",
      repos: ["acme/api"],
    });
    expect(managerSystem(store, config(), project)).toContain(BRIEF_OMITS);
    expect(MOVES.new.args.brief.help).toContain("CODING.md");
    expect(MOVES.brief.args.text.help).toContain("CODING.md");
  });

  test("a coding brief names every note label it asks for", async () => {
    const brief = codingBrief(store, config(), await made({ brief: "x" }));
    for (const label of Object.values(NoteLabel)) {
      if (label !== NoteLabel.note) {
        const arg = label.includes(" ") ? `"${label}"` : label;
        expect(brief).toContain(`--label ${arg}`);
      }
    }
  });

  test("a one-line field stays on its label's line", () => {
    expect(labeled("Summary", "fix the build")).toBe("Summary: fix the build");
    expect(labeled("Summary", "a\n\nb")).toBe("Summary:\na\n\nb");
  });
});
