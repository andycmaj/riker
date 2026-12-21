// A file a browser shows asks where it opens, terminal-browser here or the
// system opener, while terminal-browser is on PATH and the terminal answers
// the kitty graphics probe; otherwise the opener takes it at once. Pressed
// through the real keymap on the demo day.

import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import { EdgeKind } from "@riker/core/edges";
import * as store from "@riker/core/store";
import { PROBE_ID } from "../src/terminal/graphics";

let destroy: (() => void) | undefined;
let home: string | undefined;
const path = process.env.PATH;
afterEach(() => {
  destroy?.();
  destroy = undefined;
  process.env.PATH = path;
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

async function boot(file: string) {
  home = mkdtempSync(join(tmpdir(), "riker-browse-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  const setup = await testRender(() => <App engine={engine} />, {
    width: 160,
    height: 45,
  });
  destroy = () => {
    setup.renderer.destroy();
    engine.stop();
  };
  const page = join(home, file);
  writeFileSync(page, "<h1>page</h1>");
  const homeTask = store.homeTask();
  for (const link of store.linksForTask(homeTask.id)) {
    store.removeEdge(homeTask.id, EdgeKind.refs, link.url);
  }
  store.addEdge(homeTask.id, EdgeKind.refs, page, "you", "the page");
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  await settle();
  return { setup, settle, page, frame: () => setup.captureCharFrame() };
}

type Setup = Awaited<ReturnType<typeof boot>>["setup"];

// The terminal on stdout: it answers the graphics probe on the renderer's
// stdin, OK when it draws kitty graphics, and DA1 either way.
function fakeTerminal(setup: Setup, kitty: boolean) {
  const probes: string[] = [];
  const realWrite = process.stdout.write.bind(process.stdout);
  const write = spyOn(process.stdout, "write").mockImplementation(((
    data: string | Uint8Array,
    ...rest: unknown[]
  ) => {
    const text = typeof data === "string" ? data : Buffer.from(data).toString();
    if (!text.includes(`_Gi=${PROBE_ID},a=q`)) {
      return (realWrite as (...a: unknown[]) => boolean)(data, ...rest);
    }
    probes.push(text);
    const reply =
      (kitty ? `\x1b_Gi=${PROBE_ID};OK\x1b\\` : "") + "\x1b[?62;22c";
    setTimeout(() => setup.renderer.stdin.emit("data", Buffer.from(reply)), 0);
    return true;
  }) as typeof process.stdout.write);
  return { probes, restore: () => write.mockRestore() };
}

// A terminal-browser that is never run: only found on PATH.
function fakeBrowserOnPath(dir: string) {
  const bin = join(dir, "terminal-browser");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  process.env.PATH = `${dir}:/usr/bin:/bin`;
}

function spyOpener() {
  const opened: string[] = [];
  const realSpawn = Bun.spawn;
  const openers = new Set(["open", "xdg-open", "wslview"]);
  const spawn = spyOn(Bun, "spawn").mockImplementation(((
    cmd: string[],
    opts?: object,
  ) => {
    if (Array.isArray(cmd) && openers.has(cmd[0] ?? "")) {
      opened.push(cmd.at(-1) ?? "");
      return { unref() {} };
    }
    return realSpawn(cmd, opts);
  }) as unknown as typeof Bun.spawn);
  return { opened, restore: () => spawn.mockRestore() };
}

test("with terminal-browser on PATH, a page asks where it opens", async () => {
  const opener = spyOpener();
  let terminal: ReturnType<typeof fakeTerminal> | undefined;
  try {
    const { setup, settle, page, frame } = await boot("page.html");
    terminal = fakeTerminal(setup, true);
    fakeBrowserOnPath(home!);
    setup.mockInput.pressKey("l");
    setup.mockInput.pressKey("1");
    await settle();
    const shown = frame();
    expect(shown).toContain("Open page.html");
    expect(shown).toContain("terminal-browser");
    expect(shown).toContain("here, full screen");
    expect(shown).toContain("System browser");
    expect(opener.opened).toEqual([]);
    setup.mockInput.pressKey("j");
    setup.mockInput.pressEnter();
    await settle();
    expect(opener.opened).toEqual([page]);
    expect(frame()).not.toContain("Open page.html");
    expect(terminal.probes).toHaveLength(1);
  } finally {
    terminal?.restore();
    opener.restore();
  }
});

test("an image a browser shows asks too", async () => {
  const opener = spyOpener();
  let terminal: ReturnType<typeof fakeTerminal> | undefined;
  try {
    const { setup, settle, frame } = await boot("shot.png");
    terminal = fakeTerminal(setup, true);
    fakeBrowserOnPath(home!);
    setup.mockInput.pressKey("l");
    setup.mockInput.pressKey("1");
    await settle();
    expect(frame()).toContain("Open shot.png");
    setup.mockInput.pressKey("escape");
    await settle();
    expect(opener.opened).toEqual([]);
  } finally {
    terminal?.restore();
    opener.restore();
  }
});

test("in a terminal without kitty graphics, the opener takes it at once", async () => {
  const opener = spyOpener();
  let terminal: ReturnType<typeof fakeTerminal> | undefined;
  try {
    const { setup, settle, page, frame } = await boot("page.html");
    terminal = fakeTerminal(setup, false);
    fakeBrowserOnPath(home!);
    setup.mockInput.pressKey("l");
    setup.mockInput.pressKey("1");
    await settle();
    expect(terminal.probes).toHaveLength(1);
    expect(frame()).not.toContain("Open page.html");
    expect(opener.opened).toEqual([page]);
  } finally {
    terminal?.restore();
    opener.restore();
  }
});

test("without terminal-browser, the opener takes it at once", async () => {
  const opener = spyOpener();
  try {
    const { setup, settle, page, frame } = await boot("page.html");
    process.env.PATH = "/usr/bin:/bin";
    setup.mockInput.pressKey("l");
    setup.mockInput.pressKey("1");
    await settle();
    expect(frame()).not.toContain("Open page.html");
    expect(opener.opened).toEqual([page]);
  } finally {
    opener.restore();
  }
});
