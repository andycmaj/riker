// A task's story and a project's journal read as markdown over
// the Canvas (V), and e there opens $EDITOR in the app: a story rewrite
// saves as the owner's new version.

import { afterEach, expect, test } from "bun:test";
import { pressKeys } from "./support/keys";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import { writeJournal } from "@riker/core/journal";
import { EdgeKind } from "@riker/core/edges";
import { type Store, taskRef } from "@riker/core/store";
import { frozenClock } from "@riker/core/test/support/clock";

let store: Store;

const NOW = frozenClock();

let destroy: (() => void) | undefined;
let home: string | undefined;
const editorBefore = process.env.EDITOR;
const visualBefore = process.env.VISUAL;
afterEach(() => {
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
  process.env.EDITOR = editorBefore;
  if (visualBefore === undefined) {
    delete process.env.VISUAL;
  } else {
    process.env.VISUAL = visualBefore;
  }
});

async function boot() {
  home = mkdtempSync(join(tmpdir(), "riker-reader-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const setup = await testRender(() => <App engine={engine} />, {
    width: 140,
    height: 50,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  await settle();
  const frame = () => setup.captureCharFrame();
  const press = async (
    key: string,
    mods?: { ctrl?: boolean; shift?: boolean },
  ) => {
    pressKeys(setup.mockInput, key, mods);
    await settle();
  };
  const goTo = async (words: string) => {
    await press("/");
    for (const c of words) {
      setup.mockInput.pressKey(c);
    }
    setup.mockInput.pressEnter();
    await settle();
    // Off the chat box: keys are keys, not letters typed.
    await press("ESCAPE");
  };
  const frameWith = async (want: string, ms = 3000) => {
    const end = performance.now() + ms;
    while (!frame().includes(want) && performance.now() < end) {
      await settle(20);
    }
    return frame();
  };
  return { engine, frame, press, goTo, frameWith };
}

test("V reads a task's story as markdown, and e rewrites it in $EDITOR", async () => {
  const { engine, frame, press, goTo, frameWith } = await boot();
  const task = store
    .listTasks()
    .find((t) => t.title === "CSV import fails on a BOM")!;
  engine.desk.editStory(
    task.id,
    "## Pinned by the owner\n- story-pin-0241\n## Next steps\n- story-next-0241\n- second step",
  );
  await goTo("CSV import");
  await press("o,s");
  const shown = await frameWith("story-next-0241");
  if (process.env.READER_FRAMES) {
    writeFileSync(process.env.READER_FRAMES, `${shown}\n`);
  }
  expect(shown).toContain(`${taskRef(task.id)} story`);
  // Rendered, not raw: the headings lose their hashes.
  expect(shown).toContain("Pinned by the owner");
  expect(shown).not.toContain("## Pinned");
  expect(shown).toContain("story-pin-0241");
  expect(shown).toContain("c copy · e edit · esc");

  // An editor that adds a line under Next steps and saves.
  const script = join(home!, "fake-editor.sh");
  writeFileSync(
    script,
    `#!/bin/sh\nperl -0pi -e 's/- second step/- second step\\n- edited-in-editor-0241/' "$1"\n`,
  );
  chmodSync(script, 0o755);
  delete process.env.VISUAL;
  process.env.EDITOR = script;
  await press("e");
  const end = performance.now() + 5000;
  while (
    !store.currentStory(task.id)?.next.includes("edited-in-editor-0241") &&
    performance.now() < end
  ) {
    await Bun.sleep(30);
  }
  const cur = store.currentStory(task.id)!;
  expect(cur.by).toBe("owner");
  expect(cur.next).toBe("story-next-0241\nsecond step\nedited-in-editor-0241");
  expect(cur.pinned).toBe("story-pin-0241");
  expect(frame()).not.toContain("c copy · e edit · esc");
});

test("o,j on a project reads its journal as markdown, markers left out", async () => {
  const { frame, press, goTo, frameWith } = await boot();
  const project = store.listProjects().find((p) => p.name === "ledger fixes")!;
  writeJournal(
    store,
    project,
    "2026-11-24 10:00  RIKER-0001  journal-entry-0241  (agent)\nOutcome: ready for review\n\nDid:\n- wrote the reader",
    NOW.toISOString(),
  );
  await goTo("ledger fixes");
  expect(frame()).toContain("Project · ledger fixes");
  await press("o,j");
  const shown = await frameWith("journal-entry-0241");
  if (process.env.READER_FRAMES) {
    writeFileSync(`${process.env.READER_FRAMES}.journal`, `${shown}\n`);
  }
  expect(shown).toContain("ledger fixes journal");
  expect(shown).toContain("wrote the reader");
  expect(shown).not.toContain("riker:journal");
  // The project's docs to open, but not the journal file that is open.
  expect(shown).toMatch(/1 {2}month-end close runbook/);
  expect(shown).not.toMatch(/\d {2}Journal/);
  expect(shown).not.toContain("### ");
  await press("ESCAPE");
  expect(frame()).not.toContain("journal-entry-0241");
});

test("a task's project keys act on its project: o,j reads, p,i talks", async () => {
  const { frame, press, goTo, frameWith } = await boot();
  const task = store
    .listTasks()
    .find((t) => t.title === "CSV import fails on a BOM")!;
  const project = store.getProject(task.project_id!)!;
  writeJournal(
    store,
    project,
    "2026-11-24 10:00  RIKER-0001  task-journal-0241  (agent)",
    NOW.toISOString(),
  );
  await goTo("CSV import");
  await press("o,j");
  const shown = await frameWith("task-journal-0241");
  expect(shown).toContain(`${project.name} journal`);
  await press("ESCAPE");
  expect(frame()).not.toContain(`Project · ${project.name}`);
  await press("p,i");
  expect(await frameWith(`Project · ${project.name}`)).toContain(
    `Project · ${project.name}`,
  );
});

test("e on the journal edits a copy; an entry Riker wrote meanwhile is kept", async () => {
  const { frame, press, goTo, frameWith } = await boot();
  const project = store.listProjects().find((p) => p.name === "ledger fixes")!;
  const file = writeJournal(
    store,
    project,
    "2026-11-24 10:00  RIKER-0001  made  (first)",
    NOW.toISOString(),
  );
  // The editor adds a note at the end of its copy, and while it is open an
  // entry lands in the file (what the engine does).
  const script = join(home!, "fake-editor.sh");
  writeFileSync(
    script,
    `#!/bin/sh\nprintf '\\nowner-note-0241\\n' >> "$1"\nperl -0pi -e 's/(<!-- riker:journal -->\\n)/$1<!-- riker:entry 2026-11 -->\\nengine-entry-0241\\n\\n/' "${file}"\n`,
  );
  chmodSync(script, 0o755);
  delete process.env.VISUAL;
  process.env.EDITOR = script;
  await goTo("ledger fixes");
  await press("o,j");
  await frameWith("ledger fixes journal");
  await press("e");
  const end = performance.now() + 5000;
  while (
    !readFileSync(file, "utf8").includes("owner-note-0241") &&
    performance.now() < end
  ) {
    await Bun.sleep(30);
  }
  const now = readFileSync(file, "utf8");
  expect(now).toContain("owner-note-0241");
  expect(now).toContain("engine-entry-0241");
  expect(now).toContain("(first)");
  const toast = (await frameWith("Riker wrote")).replace(/\s+/g, " ");
  if (process.env.READER_FRAMES) {
    writeFileSync(`${process.env.READER_FRAMES}.merge`, `${frame()}\n`);
  }
  expect(toast).toContain("Riker wrote");
});

test("the story reader lists every link by what ties it, and a number opens one", async () => {
  const { engine, frame, press, goTo, frameWith } = await boot();
  const task = store
    .listTasks()
    .find((t) => t.title === "CSV import fails on a BOM")!;
  store.addEdge(
    task.id,
    EdgeKind.refs,
    "https://example.com/spec-0241",
    "owner",
    "Spec doc 0241",
  );
  store.addProjectEdge(
    task.project_id!,
    "https://example.com/runbook-0241",
    "owner",
    "Runbook 0241",
  );
  const opened = join(home!, "opened.txt");
  const opener = join(home!, "fake-opener.sh");
  writeFileSync(opener, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${opened}"\n`);
  chmodSync(opener, 0o755);
  engine.desk.setSetting(["opener"], [opener]);
  await goTo("CSV import");
  await press("o,s");
  const shown = await frameWith("Runbook 0241");
  if (process.env.READER_FRAMES) {
    writeFileSync(`${process.env.READER_FRAMES}.links`, `${shown}\n`);
  }
  const rows = shown.split("\n");
  const row = (label: string) => rows.find((l) => l.includes(label)) ?? "";
  // Every link under the edge that ties it, numbered straight through:
  // the PRs it works on, the thread it came from, its links (the demo's
  // two first), then the project's docs.
  const at = (text: string) => rows.findIndex((l) => l.includes(text));
  expect(at("Works on")).toBeLessThan(at("PR northwind/ledger#219"));
  expect(row("PR northwind/ledger#219")).toMatch(/1 {2}PR/);
  expect(row("PR northwind/schemas#57")).toMatch(/2 {2}PR/);
  expect(at("Came from")).toBeLessThan(at("northwind/ledger#201"));
  expect(row("northwind/ledger#201")).toMatch(/3 {2}northwind/);
  expect(at("Links")).toBeLessThan(at("Spec doc 0241"));
  expect(row("Spec doc 0241")).toMatch(/6 {2}Spec doc 0241/);
  // The demo project has two docs of its own before it.
  expect(at("Project docs")).toBeLessThan(at("Runbook 0241"));
  expect(row("Runbook 0241")).toMatch(/9 {2}Runbook/);
  expect(shown).toContain("1-9 open");
  await press("6");
  const end = performance.now() + 3000;
  const read = () => {
    try {
      return readFileSync(opened, "utf8");
    } catch {
      return "";
    }
  };
  while (!read() && performance.now() < end) {
    await Bun.sleep(20);
  }
  expect(read()).toBe("https://example.com/spec-0241\n");
  // Still open: a number is not a Board tab here.
  expect(frame()).toContain("Spec doc 0241");
  await press("8");
  while (!read().includes("close-checklist") && performance.now() < end) {
    await Bun.sleep(20);
  }
  expect(read()).toBe(
    "https://example.com/spec-0241\nhttps://docs.google.com/spreadsheets/d/close-checklist\n",
  );
});

test("V with no story yet says when one comes", async () => {
  const { press, goTo, frameWith } = await boot();
  await goTo("CSV import");
  await press("o,s");
  expect(await frameWith("No story")).toContain("e starts one in $EDITOR");
});
