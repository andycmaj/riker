// k,j typed fast goes back to the rail (an escape sequence) from the chat
// box, the Canvas, the Board and any attached terminal but one where vim has
// the keys. The box keeps a lone k as typed and takes it back out when j
// follows; a list moves on k at once; a terminal never sees the sequence,
// and gets a lone k once the window passes. Pressed through the real App.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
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

// A stand-in agent: says it is up, then logs each byte it gets. Run as
// `bin`, which ps reports as its command (a link named nvim is vim).
const agent = (log: string, bin = "sh") => [
  bin,
  "-c",
  `stty -icanon -echo min 1; echo agent-up; while true; do dd bs=1 count=1 2>/dev/null | od -An -c | tr -d ' \\n' >> ${log}; echo >> ${log}; done`,
];

async function boot(
  keys?: KeysConfig,
  vim?: { focused: boolean; asks?: number },
) {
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
  engine.desk.vimFocused = async () => {
    if (vim) {
      vim.asks = (vim.asks ?? 0) + 1;
    }
    return vim?.focused ?? false;
  };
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
  const intoEditor = async (bin?: string) => {
    await goTo("Badge printer");
    await type("ai");
    const was = process.env.VISUAL;
    process.env.VISUAL = `${agent(log, bin)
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
  // A link named nvim to sh: what ps sees is vim.
  const fakeVim = () => {
    const bin = join(home!, "nvim");
    symlinkSync("/bin/sh", bin);
    return bin;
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
    goTo,
    fakeVim,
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

test("k,j in an $EDITOR that is not vim goes to the rail; the editor sees nothing", async () => {
  const s = await boot();
  await s.intoEditor();
  await Bun.sleep(50);
  await s.type("kj");
  expect(s.onRail()).toBe(true);
  await Bun.sleep(300);
  expect(s.bytes()).toEqual([]);
});

test("k,j in vim as $EDITOR reaches it at once", async () => {
  const s = await boot();
  await s.intoEditor(s.fakeVim());
  // The first answer from ps.
  await Bun.sleep(200);
  await s.type("kj");
  expect(await s.until(() => s.bytes().length === 2)).toBe(true);
  expect(s.bytes()).toEqual(["k", "j"]);
  expect(s.onRail()).toBe(false);
  expect(s.frame()).toContain("Editing ");
});

// vim in the agent's window: the editor claude opens with ctrl+g, or a diff
// viewer split off it (annodiff in nvim). Its kj is its own.
test("k,j on an attached agent where vim has the keys reaches vim at once", async () => {
  const vim = { focused: true };
  const s = await boot(undefined, vim);
  await s.attach();
  await Bun.sleep(50);
  await s.type("kj");
  expect(await s.until(() => s.bytes().length === 2)).toBe(true);
  expect(s.bytes()).toEqual(["k", "j"]);
  expect(s.frame()).toContain("[attached]");
});

test("once vim goes, k,j detaches from the agent again", async () => {
  const vim = { focused: true };
  const s = await boot(undefined, vim);
  await s.attach();
  vim.focused = false;
  await Bun.sleep(600);
  await s.type("kj");
  expect(s.onRail()).toBe(true);
  await Bun.sleep(300);
  expect(s.bytes()).toEqual([]);
});

// Each ask is a ps and a tmux call: an idle attached agent asks at attach
// and then only every few seconds, and the keys typed ask for themselves.
test("an attached agent nobody types in rarely asks whether vim has the keys", async () => {
  const vim = { focused: false, asks: 0 };
  const s = await boot(undefined, vim);
  await s.attach();
  await Bun.sleep(1200);
  expect(vim.asks).toBe(1);
  await s.type("x");
  expect(vim.asks).toBe(2);
});

test("k,j on the Canvas (no agent attached) goes to the rail", async () => {
  const s = await boot();
  await s.goTo("Badge printer");
  await s.press("TAB");
  expect(s.onRail()).toBe(false);
  await s.type("kj");
  expect(s.onRail()).toBe(true);
});

test("a lone k on the Canvas scrolls and you stay there", async () => {
  const s = await boot();
  await s.goTo("Badge printer");
  await s.press("TAB");
  await s.type("k");
  await Bun.sleep(250);
  await s.type("j");
  expect(s.onRail()).toBe(false);
});

test("k,j on the Board goes to Chat's rail", async () => {
  const s = await boot();
  await s.press("g");
  await s.press("o");
  expect(s.frame()).toContain("Columns");
  expect(s.onRail()).toBe(false);
  await s.type("kj");
  expect(s.onRail()).toBe(true);
});
