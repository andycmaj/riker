// A task's tab (g,b g,n g,u) shows over its live agent instead of attaching
// to it, and g,a brings the agent back, attached. Pressed through the real
// App with a stand-in agent.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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

// Says it is up, then logs each byte it gets.
const agent = (log: string) => [
  "sh",
  "-c",
  `stty -icanon -echo min 1; echo agent-up; while true; do dd bs=1 count=1 2>/dev/null | od -An -c | tr -d ' \\n' >> ${log}; echo >> ${log}; done`,
];

async function boot() {
  home = mkdtempSync(join(tmpdir(), "riker-tabs-agent-"));
  process.env.RIKER_HOME = home;
  const log = join(home, "agent-bytes");
  const engine = installFixture("demo");
  store = engine.store;
  const csv = store.listTasks().find((t) => t.title === CSV)!;
  const isLive = engine.desk.isLive.bind(engine.desk);
  engine.desk.isLive = (t) => t.id === csv.id || isLive(t);
  engine.desk.viewer = async () => ({ argv: agent(log) });
  engine.desk.splitFocused = async () => false;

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
  const press = async (key: string) => {
    pressKeys(setup.mockInput, key);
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
