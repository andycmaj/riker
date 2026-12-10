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
import { whichKeyLeft } from "@andycmaj/opentui-app";
import { WHICH_KEY_INSET } from "../src/components/footer";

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
  // Past whichKeyMs; a prefix that runs nothing waits for its next key.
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

test("pulls left on a terminal too narrow to hold it in the Canvas", async () => {
  const frame = await pendingG(80);
  const col = popupColumn(frame);
  const top = frame.split("\n").find((l) => l.includes("─ g ─")) ?? "";
  expect(col).toBeLessThan(RAIL_WIDTH + 2 + WHICH_KEY_INSET);
  // Its right corner lands on the screen's last column.
  expect(top.trimEnd().endsWith("┐")).toBe(true);
  expect(top.trimEnd().length).toBe(80);
});

test("starts at column 0 when wider than the screen", () => {
  const wanted = RAIL_WIDTH + 2 + WHICH_KEY_INSET;
  expect(whichKeyLeft(wanted, 40, 70)).toBe(30);
  expect(whichKeyLeft(wanted, 40, 160)).toBe(wanted);
  expect(whichKeyLeft(wanted, 90, 70)).toBe(0);
});
