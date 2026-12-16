// Going places by key: [ goes back (closing a dialog, leaving the Canvas
// first), g,h goes Home, g,r to the rail and g,i to the Board's Inbox. The
// chat box and an attached agent take every letter: ctrl+\ detaches first.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import type { Store } from "@riker/core/store";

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
const BADGE = "Badge printer quote from Marcus";

// A stand-in agent: says it is up, then logs each byte it gets, in octal
// (033 is Esc and ctrl+[, 001 ctrl+a), to a file that outlives its viewer.
const agent = (log: string) => [
  "sh",
  "-c",
  `stty -icanon -echo min 1; echo agent-up; while true; do dd bs=1 count=1 2>/dev/null | od -An -c | tr -d ' \\n' >> ${log}; echo >> ${log}; done`,
];

async function boot() {
  home = mkdtempSync(join(tmpdir(), "riker-back-"));
  process.env.RIKER_HOME = home;
  const log = join(home, "agent-bytes");
  const engine = installFixture("demo");
  store = engine.store;
  const csv = store.listTasks().find((t) => t.title === CSV);
  if (!csv) {
    throw new Error("demo has no CSV task");
  }
  const isLive = engine.desk.isLive.bind(engine.desk);
  engine.desk.isLive = (t) => t.id === csv.id || isLive(t);
  engine.desk.viewer = async () => ({ argv: agent(log) });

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
    setup.mockInput.pressKey(key, mods);
    await settle();
  };
  // A sequence's keys, well inside its window.
  const seq = async (keys: string) => {
    for (const k of keys.split(",")) {
      setup.mockInput.pressKey(k);
    }
    await settle();
  };
  const type = async (text: string) => {
    for (const c of text) {
      setup.mockInput.pressKey(c);
    }
    await settle();
  };
  const until = async (ok: () => boolean) => {
    const end = performance.now() + 3000;
    while (!ok() && performance.now() < end) {
      await settle(20);
    }
    return ok();
  };
  const goTo = async (words: string) => {
    await press("/");
    await type(words);
    await press("RETURN");
  };
  const bytes = () => {
    try {
      return readFileSync(log, "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  // What the Canvas shows: its header line names the selected row.
  const canvasHead = () => {
    const line = frame().split("\n")[2] ?? "";
    return line.slice(48);
  };
  const shows = (title: string) => canvasHead().includes(title);
  const onHome = () => canvasHead().includes("Home · the Assistant");
  // The rail's footer leads with its filter key; the Canvas's never does.
  const onRail = () => /f filter · /.test(frame());
  const attach = async () => {
    await goTo("CSV import");
    expect(await until(() => frame().includes("agent-up"))).toBe(true);
    await press("TAB");
    expect(await until(() => frame().includes("[attached]"))).toBe(true);
  };
  return {
    press,
    seq,
    type,
    frame,
    until,
    goTo,
    bytes,
    shows,
    onHome,
    onRail,
    attach,
  };
}

// The history: Home at start, then the task gone to.
test("[ from the rail goes back", async () => {
  const s = await boot();
  await s.goTo("Badge printer");
  expect(s.shows(BADGE)).toBe(true);
  await s.press("[");
  expect(s.onHome()).toBe(true);
  expect(s.onRail()).toBe(true);
  await s.press("]");
  expect(s.shows(BADGE)).toBe(true);
});

test("[ from the Canvas goes back and lands on the rail", async () => {
  const s = await boot();
  await s.goTo("Badge printer");
  await s.press("TAB");
  expect(s.onRail()).toBe(false);
  await s.press("[");
  expect(s.onHome()).toBe(true);
  expect(s.onRail()).toBe(true);
});

test("[ in the chat box is typed", async () => {
  const s = await boot();
  await s.goTo("Badge printer");
  await s.seq("a,i");
  await s.type("half a thought[");
  expect(s.frame()).toContain("half a thought[");
  expect(s.shows(BADGE)).toBe(true);
});

test("[ from a dialog with no box (connections) closes it and goes back", async () => {
  const s = await boot();
  await s.goTo("Badge printer");
  await s.seq("r,c");
  expect(s.frame()).toContain("Connections");
  await s.press("[");
  expect(s.frame()).not.toContain("Run the Advisor");
  expect(s.onHome()).toBe(true);
});

test("g,h goes Home from a task; g,r from the Canvas to the rail", async () => {
  const s = await boot();
  await s.goTo("Badge printer");
  await s.press("TAB");
  await s.seq("g,r");
  expect(s.onRail()).toBe(true);
  await s.seq("g,h");
  expect(s.onHome()).toBe(true);
});

test("g,i opens the Board's Inbox from Chat; g,r comes back to the rail", async () => {
  const s = await boot();
  await s.seq("g,i");
  expect(s.frame()).toContain("Agent board");
  expect(s.frame()).toContain("gi Inbox");
  await s.seq("g,r");
  expect(s.frame()).not.toContain("Agent board");
  expect(s.onRail()).toBe(true);
});

test("attached, g,h goes to the agent; ctrl+\\ then g,h goes Home", async () => {
  const s = await boot();
  await s.attach();
  await s.seq("g,h");
  expect(await s.until(() => s.bytes().length === 2)).toBe(true);
  expect(s.bytes()).toEqual(["g", "h"]);
  expect(s.frame()).toContain("[attached]");
  await s.press("\\", { ctrl: true });
  expect(s.frame()).not.toContain("[attached]");
  await s.seq("g,h");
  expect(s.onHome()).toBe(true);
  expect(s.bytes()).toEqual(["g", "h"]);
});
