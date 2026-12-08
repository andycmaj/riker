// The which-key popup floats over the bottom left of the Canvas: its frame
// starts just inside the Canvas, right of the rail, and moves with it when
// the rail hides. On a terminal too narrow to hold it there it pulls back
// left rather than run off the edge.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import { RAIL_WIDTH } from "../src/components/rail";
import { WHICH_KEY_INSET, whichKeyLeft } from "../src/components/which-key";

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

async function boot(width: number) {
  home = mkdtempSync(join(tmpdir(), "riker-which-key-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  const setup = await testRender(() => <App engine={engine} />, {
    width,
    height: 45,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  await settle();
  return { setup, settle, frame: () => setup.captureCharFrame() };
}

// The popup's title row: its top border carries the pending key, " g ".
function popupColumn(frame: string): number | undefined {
  for (const line of frame.split("\n")) {
    const at = line.indexOf("─ g ─");
    if (at >= 0) {
      return line.lastIndexOf("┌", at);
    }
  }
  return undefined;
}

async function pendingG(width: number, railHidden = false) {
  const { setup, settle, frame } = await boot(width);
  if (railHidden) {
    setup.mockInput.pressKey("e", { ctrl: true });
    await settle();
  }
  setup.mockInput.pressKey("g");
  // Past the default whichKeyMs (300), inside sequenceMs (1000).
  await settle(450);
  return frame();
}

test("shows at the Canvas's bottom left, right of the rail", async () => {
  const frame = await pendingG(160);
  const col = popupColumn(frame);
  expect(col).toBe(RAIL_WIDTH + 2 + WHICH_KEY_INSET);
  // Lower half, above the footer: not at the top of the Canvas.
  const lines = frame.split("\n");
  const row = lines.findIndex((l) => l.includes("─ g ─"));
  expect(row).toBeGreaterThan(lines.length / 2);
});

test("moves to the screen's left edge with the rail hidden", async () => {
  const frame = await pendingG(160, true);
  expect(popupColumn(frame)).toBe(WHICH_KEY_INSET);
});

test("pulls left on a terminal too narrow to hold it in the Canvas", () => {
  // The Canvas starts at 48; a 40-wide popup on 70 columns starts at 30.
  expect(whichKeyLeft(48, 40, 70)).toBe(30);
  // Room enough: inset into the Canvas.
  expect(whichKeyLeft(48, 40, 160)).toBe(48 + WHICH_KEY_INSET);
  // Wider than the screen: column 0, clipped on the right.
  expect(whichKeyLeft(48, 90, 70)).toBe(0);
});
