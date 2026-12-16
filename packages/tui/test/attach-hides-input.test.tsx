// A coding task has no chat box: its agent is talked to in its terminal.
// Attached, every key goes to the agent; detached, i opens no box and tab
// cycles past where it would be.

import type { Store } from "@riker/core/store";
import { afterEach, expect, test } from "bun:test";
import { pressKeys } from "./support/keys";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";

let store: Store;

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

// A stand-in agent: says it is up, then echoes each byte it gets.
const AGENT = [
  "sh",
  "-c",
  "stty -icanon -echo min 1; echo agent-up; while true; do c=$(dd bs=1 count=1 2>/dev/null); printf 'got[%s]' \"$c\"; done",
];

async function boot() {
  home = mkdtempSync(join(tmpdir(), "riker-attach-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const csv = store
    .listTasks()
    .find((t) => t.title === "CSV import fails on a BOM");
  if (!csv) {
    throw new Error("demo has no CSV task");
  }
  const isLive = engine.desk.isLive.bind(engine.desk);
  engine.desk.isLive = (t) => t.id === csv.id || isLive(t);
  engine.desk.viewer = async () => ({ argv: AGENT });

  const setup = await testRender(() => <App engine={engine} />, {
    width: 160,
    height: 45,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  await settle();
  const frame = () => setup.captureCharFrame();
  const press = async (key: string, mods?: { ctrl?: boolean }) => {
    pressKeys(setup.mockInput, key, mods);
    await settle();
  };
  const type = async (text: string) => {
    for (const c of text) {
      setup.mockInput.pressKey(c);
    }
    await settle();
  };
  const frameWith = async (want: string) => {
    const end = performance.now() + 3000;
    while (!frame().includes(want) && performance.now() < end) {
      await settle(20);
    }
    return frame();
  };
  return { press, type, frame, frameWith, settle };
}

test("a coding task has no chat box, attached or not", async () => {
  const { press, type, frame, frameWith } = await boot();
  await press("/");
  await type("CSV import");
  await press("RETURN");
  expect(await frameWith("agent-up")).toContain("agent-up");
  expect(frame()).not.toContain("Tell the");

  // Enter from the rail attaches: keys go to the agent.
  await press("RETURN");
  expect(await frameWith("[attached]")).toContain("[attached]");
  await type("zq");
  expect(await frameWith("got[q]")).toContain("got[z]");

  // Detached on the rail: the footer offers no a,i, and a,i opens no box.
  await press("\\", { ctrl: true });
  expect(frame()).not.toContain("[attached]");
  expect(frame()).not.toContain("ai type");
  await press("a,i");
  expect(frame()).not.toContain("Tell the");
  expect(frame()).not.toContain("esc leave");
});
