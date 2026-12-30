// A work task's Canvas with no agent on it: the status lines over three
// tabs, Brief, Notes and Updates, that 1-3 switch between; no story line,
// no links line and, on a coding task, no chat box. I over it lists the
// task's fields only.

import { afterEach, expect, test } from "bun:test";
import { pressKeys } from "./support/keys";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import { EdgeKind } from "@riker/core/edges";
import { type Store, taskRef } from "@riker/core/store";
import { Kind, NoteLabel, TurnRole } from "@riker/core/types";
import { withClock } from "@riker/core/test/support/clock";

let store: Store;

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

async function boot() {
  home = mkdtempSync(join(tmpdir(), "riker-tabs-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const setup = await testRender(() => <App engine={engine} />, {
    width: 140,
    height: 45,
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
  const frameWith = async (want: string, ms = 3000) => {
    const end = performance.now() + ms;
    while (!frame().includes(want) && performance.now() < end) {
      await settle(20);
    }
    return frame();
  };
  // Found from go to, then enter on its rail row: the Canvas has the keys.
  const open = async (words: string) => {
    await press("/");
    for (const c of words) {
      setup.mockInput.pressKey(c);
    }
    setup.mockInput.pressEnter();
    await settle();
    await press("RETURN");
  };
  const keep = (name: string) => {
    if (process.env.TABS_FRAMES) {
      writeFileSync(`${process.env.TABS_FRAMES}.${name}`, `${frame()}\n`);
    }
  };
  // A left click on the first cell of `text` in the frame.
  const click = async (text: string) => {
    const lines = frame().split("\n");
    const y = lines.findIndex((l) => l.includes(text));
    await setup.mockMouse.click(lines[y].indexOf(text), y);
    await settle();
  };
  return { engine, frame, press, frameWith, open, keep, click };
}

test("a coding task's Canvas is its status over Brief, Notes and Updates", async () => {
  const { engine, frame, press, frameWith, open, keep } = await boot();
  const task = engine.desk.newTask(
    "Tabbed canvas 0331",
    Kind.coding,
    "brief-body-0331",
  );
  store.addEdge(
    task.id,
    EdgeKind.refs,
    "https://example.com/link-0331",
    "owner",
    "Link 0331",
  );
  const other = store.listTasks().find((t) => t.id !== task.id)!;
  store.addNote(
    `agent ${taskRef(other.id)}`,
    NoteLabel.note,
    "left-for-it-0331",
    other.id,
    task.id,
  );
  store.addNote(
    `agent ${taskRef(task.id)}`,
    NoteLabel.workingOn,
    "posted-by-it-0331",
    task.id,
  );

  await open("Tabbed canvas 0331");
  const brief = await frameWith("brief-body-0331");
  keep("brief");
  // Nothing has happened yet, so it opens on the Brief.
  expect(brief).toContain(" gb Brief ");
  expect(brief).toContain(" gn Notes 2 ");
  expect(brief).toContain(" gu Updates");
  expect(brief).toContain("waiting to start: held for you");
  expect(brief).not.toContain("left-for-it-0331");
  // No story line, links line or chat box over a coding task.
  expect(brief).not.toContain("story ·");
  expect(brief).not.toContain("Link 0331");
  expect(brief).not.toContain("Tell the");
  expect(brief).toContain("g go to");

  await press("g,n");
  const notes = await frameWith("posted-by-it-0331");
  keep("notes");
  expect(notes).toContain("left-for-it-0331");
  expect(notes).toContain("working on · agent");
  expect(notes).not.toContain("brief-body-0331");
  expect(notes).toContain("waiting to start: held for you");

  await press("g,u");
  const updates = frame();
  keep("updates");
  expect(updates).not.toContain("posted-by-it-0331");
  expect(updates).not.toContain("brief-body-0331");
  expect(updates).toContain("waiting to start: held for you");

  // The pick is kept per task: back on it after another, still Updates.
  await press("g,b");
  expect(await frameWith("brief-body-0331")).toContain("brief-body-0331");
});

test("a task with news opens on Updates; a non-coding task keeps its box", async () => {
  const { engine, frameWith, open } = await boot();
  // The tab picked is kept per task id for the process, and each test's
  // home numbers its tasks from the same start: step past the first's.
  engine.desk.newTask("Spacer 0331", Kind.task);
  const task = engine.desk.newTask("Errand 0331", Kind.task, "errand-brief");
  store.addTurn({
    taskId: task.id,
    role: TurnRole.agent,
    body: "update-body-0331",
  });
  await open("Errand 0331");
  const shown = await frameWith("update-body-0331");
  expect(shown).not.toContain("errand-brief");
  expect(shown).toContain("Tell the agent what's wrong");
});

test("I lists the task's fields: no links, no story", async () => {
  const { engine, frame, press, frameWith, open, keep } = await boot();
  const task = engine.desk.newTask("Info 0331", Kind.coding, "info-brief");
  store.addEdge(
    task.id,
    EdgeKind.refs,
    "https://example.com/info-link-0331",
    "owner",
    "Info link 0331",
  );
  engine.desk.editStory(task.id, "## Next steps\n- story-next-0331");
  await open("Info 0331");
  await press("t,i");
  const shown = await frameWith("waiting on", 500);
  keep("info");
  expect(frame()).toContain(`${taskRef(task.id)} · Info 0331`);
  expect(shown).toContain("ref");
  expect(shown).not.toContain("Info link 0331");
  expect(shown).not.toContain("info-link-0331");
  expect(shown).not.toContain("story-next-0331");
  expect(shown).not.toMatch(/^\s*Links\s*$/m);
});

test("Updates read as a timeline: newest at the bottom, relative times, a day's heading", async () => {
  // Local times, so the day headings hold in any time zone.
  const now = new Date(2026, 10, 13, 15, 0);
  const ago = (min: number) =>
    new Date(now.getTime() - min * 60_000).toISOString();
  await withClock(now, async () => {
    const { engine, frameWith, open, keep } = await boot();
    engine.desk.newTask("Spacer 0410", Kind.task);
    engine.desk.newTask("Spacer 0410b", Kind.task);
    const task = engine.desk.newTask("Timeline 0410", Kind.task, "brief");
    store.addTurn({
      taskId: task.id,
      role: TurnRole.you,
      body: "older-ask-0410",
      startedAt: ago(26 * 60),
    });
    store.addTurn({
      taskId: task.id,
      role: TurnRole.agent,
      author: "agent",
      body: "middle-answer-0410",
      startedAt: ago(120),
    });
    store.addTurn({
      taskId: task.id,
      role: TurnRole.you,
      body: "newest-line-0410",
      startedAt: ago(3),
    });
    await open("Timeline 0410");
    const shown = await frameWith("older-ask-0410");
    keep("timeline");
    const lines = shown.split("\n");
    const row = (s: string) => lines.findIndex((l) => l.includes(s));
    // Oldest on top and the newest at the bottom, as the chat reads, each
    // under its day.
    expect(row("Yesterday")).toBeGreaterThan(-1);
    expect(row("Yesterday")).toBeLessThan(row("older-ask-0410"));
    expect(row("older-ask-0410")).toBeLessThan(row("Today"));
    expect(row("Today")).toBeLessThan(row("middle-answer-0410"));
    expect(row("middle-answer-0410")).toBeLessThan(row("newest-line-0410"));
    // Each entry's marker and who, its time at the end of the line.
    expect(lines[row("newest-line-0410") - 1]).toMatch(/● You\s+3m\s*/);
    expect(lines.find((l) => l.includes("● agent"))).toMatch(/\s2h\s*/);
    expect(lines[row("older-ask-0410") - 1]).toMatch(/● You\s+yesterday/);
    // The rail runs beside the words.
    expect(lines[row("newest-line-0410")]).toMatch(/│\s+newest-line-0410/);
  });
});

test("space shows earlier answers on Updates whole, and folds them again", async () => {
  const now = new Date(2026, 10, 13, 15, 0);
  const ago = (min: number) =>
    new Date(now.getTime() - min * 60_000).toISOString();
  await withClock(now, async () => {
    const { engine, frame, press, frameWith, open, keep, click } = await boot();
    for (const n of ["a", "b", "c"]) {
      engine.desk.newTask(`Spacer 0410${n}`, Kind.task);
    }
    const task = engine.desk.newTask("Folding 0410", Kind.task, "brief");
    store.addTurn({
      taskId: task.id,
      role: TurnRole.agent,
      author: "agent",
      body: "first-answer-0410\n\nfirst-detail-0410",
      startedAt: ago(30),
    });
    store.addTurn({
      taskId: task.id,
      role: TurnRole.you,
      body: "follow-up-0410",
      startedAt: ago(20),
    });
    store.addTurn({
      taskId: task.id,
      role: TurnRole.agent,
      author: "agent",
      body: "second-answer-0410",
      startedAt: ago(10),
    });
    await open("Folding 0410");
    const folded = await frameWith("first-answer-0410");
    keep("folded");
    // The earlier answer folds to its first line, marked so.
    expect(folded).not.toContain("first-detail-0410");
    expect(folded).toContain("space show 1 earlier answer whole");
    expect(folded).toContain("▸");

    await press(" ");
    const whole = await frameWith("first-detail-0410");
    keep("whole");
    expect(whole).toContain("first-detail-0410");
    expect(whole).toContain("space fold earlier answers");
    expect(whole).toContain("▾");

    await press(" ");
    await settleUntilGone(frame, "first-detail-0410");
    expect(frame()).not.toContain("first-detail-0410");

    // A click on a folded answer's header opens that one alone.
    await click("▸");
    expect(await frameWith("first-detail-0410")).toContain("▾");
    expect(frame()).toContain("space show 1 earlier answer whole");
  });
});

test("a long Updates opens at the newest, and follows the turns that come in", async () => {
  const now = new Date(2026, 10, 13, 15, 0);
  const ago = (min: number) =>
    new Date(now.getTime() - min * 60_000).toISOString();
  await withClock(now, async () => {
    const { engine, frameWith, open, keep } = await boot();
    for (const n of ["a", "b", "c", "d"]) {
      engine.desk.newTask(`Spacer 0514${n}`, Kind.task);
    }
    const task = engine.desk.newTask("Long 0514", Kind.task, "brief");
    for (let i = 0; i < 30; i++) {
      store.addTurn({
        taskId: task.id,
        role: TurnRole.you,
        body: `line-${String(i).padStart(2, "0")}-0514`,
        startedAt: ago(60 - i),
      });
    }
    await open("Long 0514");
    const shown = await frameWith("line-29-0514");
    keep("long");
    // More than the Canvas holds: the newest shows, the oldest is above.
    expect(shown).toContain("line-29-0514");
    expect(shown).not.toContain("line-00-0514");

    store.addTurn({
      taskId: task.id,
      role: TurnRole.you,
      body: "line-30-0514",
      startedAt: ago(0),
    });
    expect(await frameWith("line-30-0514")).toContain("line-30-0514");
  });
});

async function settleUntilGone(frame: () => string, gone: string) {
  const end = performance.now() + 3000;
  while (frame().includes(gone) && performance.now() < end) {
    await Bun.sleep(20);
  }
}
