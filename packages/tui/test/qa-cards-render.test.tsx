// Home's log and a project manager's read as Q/A cards: only the last card
// is open, alt+j/k in the box and j/k on the Canvas move the cursor, space
// opens or folds the card under it only while the box is empty, and a
// project's Canvas shows its manager's conversation, never its task list.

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
    ["first question alpha", "Alpha answer\n\nALPHADETAIL below the fold"],
    ["second question beta", "Beta answer\n\nBETADETAIL below the fold"],
    ["third question gamma", "Gamma answer\n\nGAMMADETAIL below the fold"],
  ]) {
    addTurn({ taskId, role: TurnRole.you, author: "you", body: q });
    addTurn({ taskId, role: TurnRole.agent, author, body: a });
  }
}

async function start() {
  home = mkdtempSync(join(tmpdir(), "riker-qa-cards-"));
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
  // QA_FRAMES=<file> keeps the last frame for a look.
  const keep = () => {
    if (process.env.QA_FRAMES) {
      writeFileSync(process.env.QA_FRAMES, `${frame()}\n`);
    }
  };
  await settle();
  return { press, type, frame, settle, keep };
}

test("Home folds all but the last Q/A; alt+j/k and space work from the box", async () => {
  home = undefined;
  const ui = await start();
  seed(homeTask().id, SELF);
  await ui.press("g,h");
  await ui.settle(120);

  let f = ui.frame();
  expect(f).toContain("first question alpha");
  expect(f).toContain("Alpha answer");
  expect(f).not.toContain("ALPHADETAIL");
  expect(f).not.toContain("BETADETAIL");
  expect(f).toContain("GAMMADETAIL");
  // Read like a text thread: the question on the left, the answer on the
  // right, open or folded.
  const col = (text: string) =>
    f
      .split("\n")
      .find((l) => l.includes(text))!
      .indexOf(text);
  expect(col("GAMMADETAIL")).toBeGreaterThan(col("third question gamma") + 20);
  expect(col("Alpha answer")).toBeGreaterThan(col("first question alpha") + 20);

  // alt+k onto the second card; space, with the box empty, opens it.
  await ui.press("k", { meta: true });
  await ui.press(" ");
  f = ui.frame();
  expect(f).toContain("BETADETAIL");
  expect(f).toContain("GAMMADETAIL");

  // Once the box holds text, space types and the card stays as it is.
  await ui.type("hi there");
  await ui.press(" ");
  f = ui.frame();
  expect(f).toContain("hi there");
  expect(f).toContain("BETADETAIL");

  // alt+j back down to the last card, then fold it from the Canvas (esc
  // leaves the box; space there needs no empty box).
  await ui.press("j", { meta: true });
  await ui.press("ESCAPE");
  await ui.press(" ");
  f = ui.frame();
  expect(f).not.toContain("GAMMADETAIL");

  // j/k on the Canvas move card to card; g,g goes to the first.
  await ui.press("g,g");
  await ui.press(" ");
  ui.keep();
  f = ui.frame();
  expect(f).toContain("ALPHADETAIL");
});

test("a project's Canvas is its manager's conversation, as cards, with no task list", async () => {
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
  expect(f).not.toContain("ALPHADETAIL");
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
