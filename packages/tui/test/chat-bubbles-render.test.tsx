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
import {
  addTurn,
  ensureManager,
  homeTask,
  listProjects,
  tasksForProject,
} from "@riker/core/store";
import { TurnRole } from "@riker/core/types";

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
    addTurn({ taskId, role: TurnRole.you, author: "you", body: q });
    addTurn({ taskId, role: TurnRole.agent, author, body: a });
  }
}

async function start() {
  home = mkdtempSync(join(tmpdir(), "riker-chat-bubbles-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  const setup = await testRender(() => <App engine={engine} />, {
    width: 140,
    height: 70,
  });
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
  seed(homeTask().id, SELF);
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
  ui.keep();

  // Space folds nothing: there is nothing to fold.
  await ui.press("ESCAPE");
  await ui.press(" ");
  expect(ui.frame()).toContain("GAMMADETAIL");
});

test("a project's Canvas is its manager's conversation, with no task list", async () => {
  const ui = await start();
  const project = listProjects().find((p) => tasksForProject(p.id).length > 0);
  if (!project) {
    throw new Error("the demo has no project with tasks");
  }
  const manager = ensureManager(project.id);
  seed(manager.id, `manager ${project.name}`);
  const someTask = tasksForProject(project.id).find(
    (t) => t.id !== manager.id,
  )!;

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
