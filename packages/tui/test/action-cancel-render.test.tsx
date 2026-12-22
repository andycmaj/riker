import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import { setGuideTool } from "@riker/code-review-plannotator/guide";
import { bigRepo } from "@riker/code-review-plannotator/test/support/repo";
import {
  BrainStopped,
  type AgentRuntime,
  type ThoughtResult,
} from "@riker/core/brain";
import { isRunning } from "@riker/core/action-runs";
import type { Store } from "@riker/core/store";
import { TurnRole } from "@riker/core/types";

let store: Store;

const ID = 6; // CSV import fails on a BOM: a coding task in the demo

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  setGuideTool(null);
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

// A guide at its model calls says on its turn how to cancel it; a,x on its
// row cancels it, and its turn is gone from the Canvas.
test("a,x on a task cancels the guide running there", async () => {
  home = mkdtempSync(join(tmpdir(), "riker-action-cancel-"));
  process.env.RIKER_HOME = home;
  // Every model call waits until it is aborted.
  let asked = 0;
  const brain: AgentRuntime = async (call): Promise<ThoughtResult> => {
    asked++;
    await new Promise<void>((r) =>
      call.signal?.addEventListener("abort", () => r()),
    );
    throw new BrainStopped();
  };
  const engine = installFixture("demo", { brain });
  store = engine.store;
  store.updateTask(ID, { worktree: bigRepo(1) });

  setGuideTool({
    async save() {
      throw new Error("a cancelled guide is never saved");
    },
  });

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
  for (let k = 0; k < 4; k++) {
    setup.mockInput.pressKey("j");
    await settle();
  }
  setup.mockInput.pressEnter();
  await settle();

  const started = await engine.desk.run(engine.desk.launchAction(ID, "guide"));
  if (started.type !== "started") {
    throw new Error(`not started: ${JSON.stringify(started)}`);
  }
  for (let i = 0; i < 200 && asked === 0; i++) {
    await Bun.sleep(10);
  }
  await settle();
  let shown = setup.captureCharFrame();
  expect(shown).toContain("ax cancels");

  setup.mockInput.pressKey("a");
  setup.mockInput.pressKey("x");
  const result = await started.done;
  expect(result.cancelled).toBe(true);
  await settle();
  shown = setup.captureCharFrame();
  expect(shown).toContain("RIKER-0006: cancelling");
  expect(shown).not.toContain("ax cancels");
  expect(isRunning(ID, "guide")).toBe(false);
  expect(store.turnsForTask(ID).some((t) => t.role === TurnRole.action)).toBe(
    false,
  );
});
