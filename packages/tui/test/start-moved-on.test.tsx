import * as Effect from "effect/Effect";
import { afterEach, expect, test } from "bun:test";
import { pressKeys } from "./support/keys";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import type { StartResult } from "@riker/core/driver";
import type { Store } from "@riker/core/store";

let store: Store;

const ID = 6; // CSV import fails on a BOM: a coding task in the demo

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  destroy = undefined;
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

async function mount() {
  home = mkdtempSync(join(tmpdir(), "riker-start-moved-on-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const task = store.getTask(ID)!;
  const driver = engine.drivers.for(task);
  let letGo!: () => void;
  driver.start = () =>
    Effect.promise(async (): Promise<StartResult> => {
      await new Promise<void>((r) => (letGo = r));
      return { type: "started", project: null };
    });
  // The viewer attach: counted, and none to open (no tmux in a test).
  const viewers: number[] = [];
  engine.desk.viewer = async (taskId: number) => {
    viewers.push(taskId);
    return null;
  };
  const setup = await testRender(() => <App engine={engine} />, {
    width: 150,
    height: 50,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async () => {
    await Bun.sleep(60);
    await setup.renderOnce();
  };
  await settle();
  const selectRow = async (downs: number) => {
    for (let k = 0; k < downs; k++) {
      setup.mockInput.pressKey("j");
      await settle();
    }
    setup.mockInput.pressEnter();
    await settle();
  };
  return {
    engine,
    task,
    setup,
    settle,
    selectRow,
    viewers,
    letGo: () => letGo(),
  };
}

// RIKER-0934: s starts the agent, which can take a while. Moving on to
// another task meanwhile must not be undone when the start answers: the
// Canvas stays on where you went and no viewer attaches for the started task.
test("a start that answers after you moved on leaves you where you are", async () => {
  const { engine, task, setup, settle, selectRow, viewers, letGo } =
    await mount();
  // Home is selected at start; walk down to the task and select it.
  await selectRow(4);
  expect(setup.captureCharFrame()).toContain(task.title);

  pressKeys(setup.mockInput, "a,s");
  await settle();
  expect(engine.desk.isStarting(ID)).toBe(true);

  // Move on: back to the rail, up past the project to another task, and
  // select it.
  setup.mockInput.pressEscape();
  await settle();
  for (let k = 0; k < 2; k++) {
    setup.mockInput.pressKey("k");
    await settle();
  }
  setup.mockInput.pressEnter();
  await settle();
  const elsewhere = setup.captureCharFrame();
  expect(elsewhere).toContain("Erin wants September overtime");

  letGo();
  await settle();
  await settle();
  expect(engine.desk.isStarting(ID)).toBe(false);
  expect(viewers).not.toContain(ID);
  const after = setup.captureCharFrame();
  // The Canvas still shows the task you moved to, not the started one.
  expect(after).toContain("Erin wants September overtime");
  expect(after).not.toContain("CSV import fails on a byte-order mark");
});

// The usual case still goes on to the task's viewer.
test("a start that answers while you stay attaches the viewer", async () => {
  const { engine, setup, settle, selectRow, viewers, letGo } = await mount();
  await selectRow(4);
  pressKeys(setup.mockInput, "a,s");
  await settle();
  letGo();
  await settle();
  await settle();
  expect(engine.desk.isStarting(ID)).toBe(false);
  expect(viewers).toContain(ID);
});

// The footer lists the focused pane's keys; only the rail's has its filters.
function footer(frame: string): string {
  return frame.split("\n").find((l) => l.includes("? help")) ?? "";
}

// A focused Canvas with a live agent is attached, so a plain start hands the
// keys back to the rail, even from the Canvas.
test("a start leaves focus on the rail", async () => {
  const { setup, settle, selectRow, letGo } = await mount();
  await selectRow(4);
  expect(footer(setup.captureCharFrame())).not.toContain("f filter");
  pressKeys(setup.mockInput, "a,s");
  await settle();
  letGo();
  await settle();
  await settle();
  expect(footer(setup.captureCharFrame())).toContain("f filter");
});

test("start and attach focuses the Canvas", async () => {
  const { setup, settle, viewers, letGo } = await mount();
  for (let k = 0; k < 4; k++) {
    setup.mockInput.pressKey("j");
    await settle();
  }
  expect(footer(setup.captureCharFrame())).toContain("f filter");
  pressKeys(setup.mockInput, "a,S");
  await settle();
  letGo();
  await settle();
  await settle();
  expect(viewers).toContain(ID);
  expect(footer(setup.captureCharFrame())).not.toContain("f filter");
});
