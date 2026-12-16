// A coding task's Canvas header says what its rail row says under the
// title: its next step, else the lane's stock words.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { pressKeys } from "./support/keys";
import { App } from "../src/app";
import { RAIL_WIDTH } from "../src/components/rail-row-shell";
import { installFixture } from "@riker/fixtures/demo";
import { type Store, taskRef } from "@riker/core/store";
import { Kind, Priority } from "@riker/core/types";

let store: Store;

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

async function boot(kind: Kind) {
  home = mkdtempSync(join(tmpdir(), "riker-canvas-next-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const task = store.createTask({
    title: "Retry failed sends",
    kind,
    channel: "owner",
    priority: Priority.urgent,
  });
  store.updateTask(task.id, { agent_state: "ready" });
  const setup = await testRender(() => <App engine={engine} />, {
    width: 160,
    height: 60,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async () => {
    await Bun.sleep(60);
    await setup.renderOnce();
  };
  await settle();
  const lines = () => setup.captureCharFrame().split("\n");
  // The go-to list: it finds the task wherever its row is.
  pressKeys(setup.mockInput, "/");
  await settle();
  for (const c of "Retry failed") {
    setup.mockInput.pressKey(c);
  }
  await settle();
  setup.mockInput.pressEnter();
  await settle();
  const canvas = () =>
    lines()
      .map((l) => l.slice(RAIL_WIDTH))
      .join("\n");
  return { task, settle, canvas };
}

test("a coding task's header says its next step, whole where the rail cuts it", async () => {
  const { task, settle, canvas } = await boot(Kind.coding);
  expect(canvas()).toContain("Retry failed sends");
  expect(canvas()).toContain("ready: yours to close");

  const step = "ask Ruth which of the two queues the retries should go to";
  store.addNote("agent", "note", `Pushed. Next: ${step}`, task.id);
  await settle();
  expect(canvas()).toContain(`next: ${step}`);
  expect(canvas()).not.toContain("yours to close");

  // Its question, once: not again as "agent <question>".
  store.updateTask(task.id, {
    agent_state: "waiting",
    agent_says: "Which queue?",
  });
  await settle();
  expect(canvas().split("Which queue?")).toHaveLength(2);
});

test("another kind's header is as it was", async () => {
  const { canvas } = await boot(Kind.general);
  expect(canvas()).toContain("Retry failed sends");
  expect(canvas()).not.toContain("yours to close");
});
