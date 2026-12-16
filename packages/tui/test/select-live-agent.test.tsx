// Selecting a task whose agent session is live shows the agent's pane from
// the first frame, connecting until its viewer is up, and never the task's
// tabs first. Driven through the real App with a stand-in agent whose
// viewer answers late, as tmux does.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import type { Store } from "@riker/core/store";
import { pressKeys } from "./support/keys";

let store: Store;

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

const CSV = "CSV import fails on a BOM";
const PYDANTIC = "Bump pydantic to 2.9";
const VIEWER_MS = 200;

// Says which task it shows, then waits.
const agent = (name: string) => [
  "sh",
  "-c",
  `echo agent-up-${name}; while true; do sleep 1; done`,
];

// The task tabs' bar: drawn only when the Canvas shows the tabs.
const TAB_BAR = "gb Brief";

async function boot(options: { refuse?: boolean } = {}) {
  home = mkdtempSync(join(tmpdir(), "riker-select-live-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const csv = store.listTasks().find((t) => t.title === CSV)!;
  const other = store.listTasks().find((t) => t.title === PYDANTIC)!;
  const live = new Set([csv.id, other.id]);
  const isLive = engine.desk.isLive.bind(engine.desk);
  engine.desk.isLive = (t) => live.has(t.id) || isLive(t);
  engine.desk.viewer = async (taskId: number) => {
    await Bun.sleep(VIEWER_MS);
    if (options.refuse) {
      return { refused: "Riker is running in that window" };
    }
    return { argv: agent(taskId === csv.id ? "csv" : "other") };
  };
  engine.desk.splitFocused = async () => false;

  const setup = await testRender(() => <App engine={engine} />, {
    width: 160,
    height: 45,
  });
  destroy = () => setup.renderer.destroy();
  const frames: string[] = [];
  const settle = async (ms = 20) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
    frames.push(setup.captureCharFrame());
  };
  await settle();
  const frame = () => setup.captureCharFrame();
  const press = async (key: string) => {
    pressKeys(setup.mockInput, key);
    await settle();
  };
  const until = async (ok: () => boolean) => {
    const end = performance.now() + 3000;
    while (!ok() && performance.now() < end) {
      await settle(10);
    }
    return ok();
  };
  const goTo = async (words: string) => {
    await press("/");
    for (const c of words) {
      setup.mockInput.pressKey(c);
    }
    await settle();
    frames.length = 0;
    await press("RETURN");
  };
  return { frame, frames, press, until, goTo };
}

test("selecting a task with a live agent never draws its tabs first", async () => {
  const { frame, frames, until, goTo } = await boot();
  await goTo("CSV import");
  expect(frames[0]).toContain("connecting");
  expect(await until(() => frame().includes("agent-up-csv"))).toBe(true);
  expect(frames.some((f) => f.includes(TAB_BAR))).toBe(false);
});

test("moving from one live agent to another never draws the tabs between", async () => {
  const { frame, frames, until, goTo } = await boot();
  await goTo("CSV import");
  expect(await until(() => frame().includes("agent-up-csv"))).toBe(true);

  await goTo(PYDANTIC);
  expect(await until(() => frame().includes("agent-up-other"))).toBe(true);
  expect(frames.some((f) => f.includes(TAB_BAR))).toBe(false);
});

test("a live agent Riker cannot show falls back to the tabs", async () => {
  const { frame, until, goTo } = await boot({ refuse: true });
  await goTo("CSV import");
  expect(await until(() => frame().includes(TAB_BAR))).toBe(true);
  expect(frame()).not.toContain("connecting");
});
