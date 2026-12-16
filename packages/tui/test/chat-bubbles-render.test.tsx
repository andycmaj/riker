// Home's log and a project manager's read as a text thread of bubbles, each
// its own card with nothing folded, and a project's Canvas shows its
// manager's conversation, never its task list.

import { afterEach, expect, test } from "bun:test";
import { pressKeys } from "./support/keys";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import { SELF } from "@riker/core/brand";
import type { Store } from "@riker/core/store";
import { TurnRole } from "@riker/core/types";

let store: Store;

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

function seed(taskId: number, author: string) {
  for (const [q, a] of [
    ["first question alpha", "Alpha answer\n\nALPHADETAIL further down"],
    ["second question beta", "Beta answer\n\nBETADETAIL further down"],
    ["third question gamma", "Gamma answer\n\nGAMMADETAIL further down"],
  ]) {
    store.addTurn({ taskId, role: TurnRole.you, author: "you", body: q });
    store.addTurn({ taskId, role: TurnRole.agent, author, body: a });
  }
}

async function start(size = { width: 140, height: 70 }) {
  home = mkdtempSync(join(tmpdir(), "riker-chat-bubbles-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const setup = await testRender(() => <App engine={engine} />, size);
  destroy = () => setup.renderer.destroy();
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  const press = async (
    key: string,
    mods?: { ctrl?: boolean; meta?: boolean },
  ) => {
    pressKeys(setup.mockInput, key, mods);
    await settle();
  };
  const type = async (text: string) => {
    for (const c of text) {
      setup.mockInput.pressKey(c);
    }
    await settle();
  };
  const frame = () => setup.captureCharFrame();
  // BUBBLE_FRAMES=<file> keeps the last frame for a look.
  const keep = () => {
    if (process.env.BUBBLE_FRAMES) {
      writeFileSync(process.env.BUBBLE_FRAMES, `${frame()}\n`);
    }
  };
  // The background behind a text, and behind the Canvas's own hint line.
  const bg = (want: string) => {
    for (const line of setup.captureSpans().lines) {
      const span = line.spans.find((s) => s.text.includes(want));
      if (span) {
        return span.bg.toInts();
      }
    }
    throw new Error(`no span holds ${want}`);
  };
  const canvasBg = () => bg("@");
  await settle();
  return { press, type, frame, settle, keep, bg, canvasBg };
}

test("Home shows every turn, each its own card: questions left, answers right", async () => {
  home = undefined;
  const ui = await start();
  seed(store.homeTask().id, SELF);
  await ui.press("g,h");
  await ui.settle(120);

  const f = ui.frame();
  for (const word of ["ALPHADETAIL", "BETADETAIL", "GAMMADETAIL"]) {
    expect(f).toContain(word);
  }
  const line = (text: string) => f.split("\n").find((l) => l.includes(text))!;
  const col = (text: string) => line(text).indexOf(text);
  expect(col("Alpha answer")).toBeGreaterThan(col("first question alpha") + 20);
  expect(col("GAMMADETAIL")).toBeGreaterThan(col("third question gamma") + 20);

  // No box around a question and its answers: the bubble's own rule is the
  // only one in front of its words.
  const before = (text: string) => line(text).slice(0, col(text));
  const canvasPart = (text: string) =>
    before(text).slice(before(text).lastIndexOf("│") + 1);
  expect(canvasPart("first question alpha").match(/┃/g)?.length).toBe(1);

  // Each bubble is a card: the card background, not the Canvas's.
  const ask = ui.bg("first question alpha");
  expect(ui.bg("Alpha answer")).toEqual(ask);
  expect(ui.bg("ALPHADETAIL")).toEqual(ask);
  expect(ui.canvasBg()).not.toEqual(ask);

  // Both sides pad alike: one bare row of rule over the header and one under
  // the last words, then the gap before the next bubble.
  const rows = f.split("\n");
  const at = (text: string) => rows.findIndex((l) => l.includes(text));
  const bare = (i: number) =>
    /┃/.test(rows[i]!) && !/\w/.test(rows[i]!.slice(46));
  const ruleless = (i: number) => !/┃/.test(rows[i]!.slice(46));
  for (const [header, last] of [
    ["first question alpha", "first question alpha"],
    ["Alpha answer", "ALPHADETAIL"],
  ] as const) {
    const top = at(header) - 1;
    expect(bare(top - 1)).toBe(true);
    expect(ruleless(top - 2)).toBe(true);
    expect(bare(at(last) + 1)).toBe(true);
    expect(ruleless(at(last) + 2)).toBe(true);
  }
  ui.keep();

  // Space folds nothing: there is nothing to fold.
  await ui.press("ESCAPE");
  await ui.press(" ");
  expect(ui.frame()).toContain("GAMMADETAIL");
});

test("every bubble from the owner or a thread keeps its header over its words in a long log", async () => {
  const ui = await start({ width: 119, height: 61 });
  await ui.press("g,h");
  await ui.settle(120);
  const id = store.homeTask().id;
  // A tall bubble far up and a long run after it, arriving while Home is
  // open: the shape that once set a bubble's words over its header.
  const tall = Array.from({ length: 60 }, (_, i) => `tall line ${i}`);
  store.addTurn({
    taskId: id,
    role: TurnRole.you,
    author: "you",
    body: tall.join("\n"),
  });
  for (let i = 0; i < 80; i++) {
    store.addTurn({
      taskId: id,
      role: TurnRole.you,
      author: "you",
      body: `filler ask ${i}`,
    });
    store.addTurn({
      taskId: id,
      role: TurnRole.agent,
      author: SELF,
      body: `filler answer ${i}`,
    });
  }
  const said = (body: string) =>
    store.addTurn({ taskId: id, role: TurnRole.you, author: "you", body });
  said("consecutive one");
  said("consecutive two");
  store.addTurn({
    taskId: id,
    role: TurnRole.agent,
    author: SELF,
    body: "an answer",
  });
  store.addTurn({
    taskId: id,
    role: TurnRole.incoming,
    author: "Dana",
    body: "heard from a thread",
  });
  said("right after the thread");
  store.addTurn({
    taskId: id,
    role: TurnRole.agent,
    author: SELF,
    body: "a second answer",
  });
  said("last word");
  await ui.settle(300);
  await ui.settle(100);
  ui.keep();

  const lines = ui.frame().split("\n");
  const above = (body: string) => {
    const at = lines.findIndex((l) => l.includes(body));
    expect(at).toBeGreaterThan(0);
    return lines[at - 1]!;
  };
  for (const body of [
    "consecutive one",
    "consecutive two",
    "right after the thread",
    "last word",
  ]) {
    expect(above(body)).toMatch(/┃ +You · /);
  }
  expect(above("heard from a thread")).toMatch(/┃ +Dana · /);
});

test("a project's Canvas is its manager's conversation, with no task list", async () => {
  const ui = await start();
  const project = store
    .listProjects()
    .find((p) => store.tasksForProject(p.id).length > 0);
  if (!project) {
    throw new Error("the demo has no project with tasks");
  }
  const manager = store.ensureManager(project.id);
  seed(manager.id, `manager ${project.name}`);
  const someTask = store
    .tasksForProject(project.id)
    .find((t) => t.id !== manager.id)!;

  await ui.press("/");
  await ui.type(project.name);
  await ui.press("RETURN");
  await ui.settle(120);

  const f = ui.frame();
  expect(f).toContain(`Project · ${project.name}`);
  expect(f).toContain("first question alpha");
  expect(f).toContain("ALPHADETAIL");
  expect(f).toContain("GAMMADETAIL");
  // The rail lists the task; the Canvas, right of it, does not.
  const canvasCol = f
    .split("\n")
    .find((l) => l.includes(`Project · ${project.name}`))!
    .indexOf("Project");
  const onCanvas = f
    .split("\n")
    .map((l) => l.slice(canvasCol))
    .join("\n");
  expect(onCanvas).not.toContain(someTask.title.slice(0, 20));
});
