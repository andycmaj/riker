// k,j typed fast in the chat box or on an attached agent goes back to the
// rail (an escape sequence). The box keeps a lone k as typed and takes it
// back out when j follows; the agent never sees the sequence, and gets a
// lone k once the window passes. Pressed through the real App.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import type { Store } from "@riker/core/store";
import type { KeysConfig } from "@riker/core/config";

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

// A stand-in agent: says it is up, then logs each byte it gets.
const agent = (log: string) => [
  "sh",
  "-c",
  `stty -icanon -echo min 1; echo agent-up; while true; do dd bs=1 count=1 2>/dev/null | od -An -c | tr -d ' \\n' >> ${log}; echo >> ${log}; done`,
];

async function boot(keys?: KeysConfig, split?: { focused: boolean }) {
  home = mkdtempSync(join(tmpdir(), "riker-chord-"));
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
  engine.desk.splitFocused = async () => split?.focused ?? false;
  if (keys) {
    const config = engine.desk.config.bind(engine.desk);
    engine.desk.config = () => ({ ...config(), keys });
  }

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
  // All at once: well inside the chord's time.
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
  const bytes = () => {
    try {
      return readFileSync(log, "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  const onRail = () => /f filter · /.test(frame());
  // From the rail: / is go to anything.
  const goTo = async (words: string) => {
    await press("/");
    await type(words);
    await press("RETURN");
  };
  // Drafts outlive a test (kept per task in the module), so each test
  // types a word of its own.
  const intoBox = async (word: string) => {
    await goTo("Badge printer");
    await type("ai");
    await type(word);
    expect(frame()).toContain(word);
    expect(onRail()).toBe(false);
  };
  const attach = async () => {
    await goTo("CSV import");
    expect(await until(() => frame().includes("agent-up"))).toBe(true);
    await press("TAB");
    expect(await until(() => frame().includes("[attached]"))).toBe(true);
  };
  // $EDITOR from the chat box (ctrl+g), standing in as the agent does: the
  // Canvas holds it attached until it exits.
  const intoEditor = async () => {
    await goTo("Badge printer");
    await type("ai");
    const was = process.env.VISUAL;
    process.env.VISUAL = `${agent(log)
      .map((a) => `'${a.replace(/'/g, "'\\''")}'`)
      .join(" ")} #`;
    try {
      await press("g", { ctrl: true });
    } finally {
      if (was === undefined) {
        delete process.env.VISUAL;
      } else {
        process.env.VISUAL = was;
      }
    }
    expect(await until(() => frame().includes("agent-up"))).toBe(true);
    expect(frame()).toContain("Editing ");
  };
  return {
    press,
    type,
    frame,
    until,
    bytes,
    onRail,
    intoBox,
    attach,
    intoEditor,
  };
}

test("k,j in the chat box goes to the rail and types nothing", async () => {
  const s = await boot();
  await s.intoBox("plumtree");
  await s.type("kj");
  expect(s.onRail()).toBe(true);
  expect(s.frame()).toContain("plumtree");
  expect(s.frame()).not.toContain("plumtreek");
});

test("a lone k in the chat box is typed and you stay in the box", async () => {
  const s = await boot();
  await s.intoBox("peartree");
  await s.type("k");
  expect(s.frame()).toContain("peartreek");
  await Bun.sleep(250);
  await s.type("j");
  expect(s.onRail()).toBe(false);
  expect(s.frame()).toContain("peartreekj");
});

test("k,j in a dialog (go to) is typed there", async () => {
  const s = await boot();
  await s.press("/");
  await s.type("kj");
  expect(s.frame()).toContain("kj");
  expect(s.frame()).toContain("Go to");
});

test("k,j unbound in config: it is just typed", async () => {
  const s = await boot({ bind: { "escape.rail": null } });
  await s.intoBox("datetree");
  await s.type("kj");
  expect(s.onRail()).toBe(false);
  expect(s.frame()).toContain("datetreekj");
});

test("k,j on an attached agent detaches to the rail; the agent sees nothing", async () => {
  const s = await boot();
  await s.attach();
  await s.type("kj");
  expect(s.frame()).not.toContain("[attached]");
  expect(s.onRail()).toBe(true);
  await Bun.sleep(300);
  expect(s.bytes()).toEqual([]);
});

test("a lone k on an attached agent reaches it after the window", async () => {
  const s = await boot();
  await s.attach();
  await s.type("k");
  expect(await s.until(() => s.bytes().includes("k"))).toBe(true);
  expect(s.frame()).toContain("[attached]");
});

test("k then another letter reaches the agent in order, at once", async () => {
  const s = await boot();
  await s.attach();
  await s.type("kx");
  expect(await s.until(() => s.bytes().length === 2)).toBe(true);
  expect(s.bytes()).toEqual(["k", "x"]);
  expect(s.frame()).toContain("[attached]");
});

test("k,j in $EDITOR on the Canvas reaches the editor at once", async () => {
  const s = await boot();
  await s.intoEditor();
  await s.type("kj");
  expect(await s.until(() => s.bytes().length === 2)).toBe(true);
  expect(s.bytes()).toEqual(["k", "j"]);
  expect(s.onRail()).toBe(false);
  expect(s.frame()).toContain("Editing ");
});

// A diff viewer split off the agent's window (annodiff in nvim) has the
// keys: its kj is its own.
test("k,j on an attached agent whose split has focus reaches the split at once", async () => {
  const split = { focused: true };
  const s = await boot(undefined, split);
  await s.attach();
  await Bun.sleep(50);
  await s.type("kj");
  expect(await s.until(() => s.bytes().length === 2)).toBe(true);
  expect(s.bytes()).toEqual(["k", "j"]);
  expect(s.frame()).toContain("[attached]");
});

test("once the split goes, k,j detaches from the agent again", async () => {
  const split = { focused: true };
  const s = await boot(undefined, split);
  await s.attach();
  split.focused = false;
  await Bun.sleep(600);
  await s.type("kj");
  expect(s.onRail()).toBe(true);
  await Bun.sleep(300);
  expect(s.bytes()).toEqual([]);
});
