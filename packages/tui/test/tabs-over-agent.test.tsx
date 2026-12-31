// A task's tab (g,b g,n g,u) shows over its live agent instead of attaching
// to it, and g,a brings the agent back, attached. a,S also ends on the
// agent, attached, from any tab; a,s leaves the tab where it is. Pressed
// through the real App with a stand-in agent.

import * as Effect from "effect/Effect";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { resetTaskTabs } from "../src/components/task-tabs";
import { installFixture } from "@riker/fixtures/demo";
import type { StartResult } from "@riker/core/driver";
import type { Store } from "@riker/core/store";
import { pressKeys } from "./support/keys";

let store: Store;

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  resetTaskTabs();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

const CSV = "CSV import fails on a BOM";

// Says it is up, then logs each byte it gets.
const agent = (log: string) => [
  "sh",
  "-c",
  `stty -icanon -echo min 1; echo agent-up; while true; do dd bs=1 count=1 2>/dev/null | od -An -c | tr -d ' \\n' >> ${log}; echo >> ${log}; done`,
];

// running: false starts with the agent stopped; its start brings it up.
async function boot({ running = true } = {}) {
  home = mkdtempSync(join(tmpdir(), "riker-tabs-agent-"));
  process.env.RIKER_HOME = home;
  const log = join(home, "agent-bytes");
  const engine = installFixture("demo");
  store = engine.store;
  const csv = store.listTasks().find((t) => t.title === CSV)!;
  const isLive = engine.desk.isLive.bind(engine.desk);
  let up = running;
  engine.desk.isLive = (t) => (up && t.id === csv.id) || isLive(t);
  engine.drivers.for(csv).start = () =>
    Effect.promise(async (): Promise<StartResult> => {
      up = true;
      return { type: "started", project: null };
    });
  engine.desk.viewer = async () => ({ argv: agent(log) });
  engine.desk.vimFocused = async () => false;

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
  const press = async (key: string, modifiers?: Record<string, boolean>) => {
    pressKeys(setup.mockInput, key, modifiers);
    await settle();
  };
  const until = async (ok: () => boolean) => {
    const end = performance.now() + 3000;
    while (!ok() && performance.now() < end) {
      await settle(20);
    }
    return ok();
  };
  const bytes = () => {
    try {
      return readFileSync(log, "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  const goTo = async (words: string) => {
    await press("/");
    for (const c of words) {
      setup.mockInput.pressKey(c);
    }
    await settle();
    await press("RETURN");
  };
  return { frame, press, until, bytes, goTo };
}

test("g,b shows the Brief over a live agent; g,a brings the agent back attached", async () => {
  const { frame, press, until, bytes, goTo } = await boot();
  await goTo("CSV import");
  expect(await until(() => frame().includes("agent-up"))).toBe(true);

  await press("g,b");
  expect(await until(() => frame().includes("ga Agent"))).toBe(true);
  expect(frame()).toContain("gb Brief");
  expect(frame()).not.toContain("agent-up");
  expect(frame()).not.toContain("[attached]");

  await press("g,u");
  expect(frame()).toContain("ga Agent");
  expect(frame()).not.toContain("[attached]");

  await press("g,a");
  expect(await until(() => frame().includes("[attached]"))).toBe(true);
  expect(frame()).toContain("agent-up");
  expect(frame()).not.toContain("ga Agent");
  // None of the keys reached the agent.
  expect(bytes()).toEqual([]);
});

test("a,S from the Brief over a live agent shows the agent, attached", async () => {
  const { frame, press, until, bytes, goTo } = await boot();
  await goTo("CSV import");
  expect(await until(() => frame().includes("agent-up"))).toBe(true);

  await press("g,b");
  expect(await until(() => frame().includes("ga Agent"))).toBe(true);

  await press("a,S");
  expect(await until(() => frame().includes("[attached]"))).toBe(true);
  expect(frame()).toContain("agent-up");
  expect(frame()).not.toContain("ga Agent");
  expect(bytes()).toEqual([]);
});

test("a,S from the agent itself stays on the agent, attached", async () => {
  const { frame, press, until, bytes, goTo } = await boot();
  await goTo("CSV import");
  expect(await until(() => frame().includes("agent-up"))).toBe(true);

  await press("\\", { ctrl: true });
  expect(await until(() => !frame().includes("[attached]"))).toBe(true);
  await press("a,S");
  expect(await until(() => frame().includes("[attached]"))).toBe(true);
  expect(frame()).toContain("agent-up");
  expect(frame()).not.toContain("ga Agent");
  expect(bytes()).toEqual([]);
});

test("a,S on a stopped agent from the Brief starts it and shows it, attached", async () => {
  const { frame, press, until, bytes, goTo } = await boot({ running: false });
  await goTo("CSV import");
  await press("g,b");
  expect(await until(() => frame().includes("gb Brief"))).toBe(true);
  expect(frame()).not.toContain("agent-up");

  await press("a,S");
  expect(await until(() => frame().includes("[attached]"))).toBe(true);
  expect(frame()).toContain("agent-up");
  expect(frame()).not.toContain("ga Agent");
  expect(bytes()).toEqual([]);
});

test("a,s on a stopped agent from the Brief starts it and keeps the Brief", async () => {
  const { frame, press, until, goTo } = await boot({ running: false });
  await goTo("CSV import");
  await press("g,b");
  expect(await until(() => frame().includes("gb Brief"))).toBe(true);

  await press("a,s");
  expect(await until(() => frame().includes("ga Agent"))).toBe(true);
  expect(frame()).not.toContain("agent-up");
  expect(frame()).not.toContain("[attached]");
});
