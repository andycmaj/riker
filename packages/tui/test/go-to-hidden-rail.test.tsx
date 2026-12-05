// Go to (ctrl+\) with the rail hidden must not focus the unmounted rail,
// which would leave nothing focused and every key dead.

import { afterEach, expect, test } from "bun:test";
import { pressKeys } from "./support/keys";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

async function boot() {
  home = mkdtempSync(join(tmpdir(), "riker-go-to-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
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
  const press = async (key: string, mods?: { ctrl?: boolean }) => {
    pressKeys(setup.mockInput, key, mods);
    await settle();
  };
  const goTo = async (words: string) => {
    await press("/");
    for (const c of words) {
      setup.mockInput.pressKey(c);
    }
    setup.mockInput.pressEnter();
    await settle();
  };
  const frame = () => setup.captureCharFrame();
  return { press, goTo, renderer: setup.renderer, frame };
}

// The rail's foot ends with the inbox badge.
const railShown = (frame: string) => /○ slack\s+✉ \d+/.test(frame);

test("go to from the Canvas with the rail hidden keeps a pane focused", async () => {
  const { press, goTo, renderer, frame } = await boot();
  expect(railShown(frame())).toBe(true);
  await press("e", { ctrl: true });
  expect(railShown(frame())).toBe(false);
  await goTo("ledger fixes");
  expect(frame()).toContain("ledger fixes");
  expect(renderer.currentFocusedRenderable).not.toBeNull();
  // The keys still work: ctrl+e toggles the rail.
  const before = frame();
  await press("e", { ctrl: true });
  expect(frame()).not.toBe(before);
  expect(renderer.currentFocusedRenderable).not.toBeNull();
});
