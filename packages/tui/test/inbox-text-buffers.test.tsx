// RIKER-0907: scrolling the Inbox ran opentui out of native text buffers
// (its cap is 65,534 alive at once) and the UI restarted. Every row's cells
// were made again on each cursor move, and the whole list on each write, so a
// long Inbox burned thousands of buffers per key. A move may only remake the
// rows whose look changed, and the list draws a bounded window of rows.

import { afterEach, expect, test } from "bun:test";
import { pressKeys } from "./support/keys";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveRenderLib } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { LIST_WINDOW } from "../src/components/expand-list";
import { resetInboxTab } from "../src/components/inbox-tab";
import { installFixture } from "@riker/fixtures/demo";
import type { Store } from "@riker/core/store";
import { frozenClock } from "@riker/core/test/support/clock";

let store: Store;

const NOW = frozenClock();

let destroy: (() => void) | undefined;
let home: string | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

// Native text buffers made since the last reset.
function countBuffers() {
  const lib = resolveRenderLib();
  const make = lib.createTextBuffer.bind(lib);
  let made = 0;
  lib.createTextBuffer = (...args: Parameters<typeof make>) => {
    made++;
    return make(...args);
  };
  restore = () => {
    lib.createTextBuffer = make;
  };
  return {
    made: () => made,
    reset: () => {
      made = 0;
    },
  };
}

const MANY = 600;
// Six hundred rows take a while to draw on a busy machine.
const SLOW = 20_000;
const SENDER = "Pat Lee";

async function boot() {
  // The Inbox keeps its filter and search across tests in one process.
  resetInboxTab();
  home = mkdtempSync(join(tmpdir(), "riker-inbox-buffers-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  // A long Inbox: untriaged messages are actionable, so all of them show.
  const base = NOW.getTime() - MANY * 1000;
  for (let i = 0; i < MANY; i++) {
    store.insertMessage({
      channel: "slack",
      externalId: `riker-0907-${i}`,
      threadKey: `slack:C9:riker-0907-${i}`,
      author: "U9",
      authorName: SENDER,
      title: "#general",
      body: `Scroll filler ${i}`,
      receivedAt: new Date(base + i * 1000).toISOString(),
    });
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
  // Draws until the frame shows what the test waits for: a loaded machine
  // can take longer than one settle.
  const until = async (ok: (frame: string) => boolean, ms = 5000) => {
    const end = performance.now() + ms;
    while (!ok(setup.captureCharFrame()) && performance.now() < end) {
      await settle();
    }
  };
  await until((f) => f.includes("Agent board") || f.includes("Home"));
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      pressKeys(setup.mockInput, k);
      await settle();
    }
  };
  await press("g,i");
  // Only this test's rows, newest first, whatever else the Inbox holds.
  await press("/");
  for (const c of SENDER) {
    setup.mockInput.pressKey(c);
  }
  setup.mockInput.pressEnter();
  await until((f) => f.includes(`Scroll filler ${MANY - 1}`));
  // Keys as fast as a held key sends them, one draw after.
  const burst = async (key: string, n: number) => {
    for (let i = 0; i < n; i++) {
      pressKeys(setup.mockInput, key);
    }
    await settle(100);
  };
  return { press, burst, until, frame: () => setup.captureCharFrame() };
}

test(
  "a cursor move in a long Inbox remakes only the rows it touched",
  async () => {
    const { press, frame } = await boot();
    expect(frame()).toContain("Scroll filler");
    const buffers = countBuffers();
    await press("j");
    // The rows the cursor left and landed on, the one sliding into the window
    // and the key hints: a few dozen, however long the Inbox (it was ~6 per
    // row, 3,700 here).
    expect(buffers.made()).toBeLessThan(80);
    buffers.reset();
    await press("j", "j", "j", "j");
    expect(buffers.made()).toBeLessThan(4 * 80);
  },
  SLOW,
);

test(
  "a write to the store does not remake the whole Inbox",
  async () => {
    const { until, frame } = await boot();
    expect(frame()).toContain("Scroll filler");
    const buffers = countBuffers();
    store.insertMessage({
      channel: "slack",
      externalId: "riker-0907-late",
      threadKey: "slack:C9:riker-0907-late",
      author: "U9",
      authorName: SENDER,
      title: "#general",
      body: "A late one",
      receivedAt: NOW.toISOString(),
    });
    await until((f) => f.includes("A late one"));
    expect(frame()).toContain("A late one");
    // However long the Inbox, a write draws at most a window of rows again
    // (it was every row: 3,700 here).
    expect(buffers.made()).toBeLessThan(LIST_WINDOW * 8);
  },
  SLOW,
);

// A held j: hundreds of moves before a draw. This one threw "Failed to
// create TextBuffer" before the window.
test(
  "the cursor walks past the drawn window and the list follows",
  async () => {
    const { burst, until, frame } = await boot();
    // Far down the list: older messages come into view.
    await burst("j", 250);
    await until((f) => /Scroll filler 3[0-9][0-9]/.test(f));
    expect(frame()).toMatch(/Scroll filler 3[0-9][0-9]/);
  },
  SLOW,
);
