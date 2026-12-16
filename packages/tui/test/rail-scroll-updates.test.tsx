// The rail keeps where the owner scrolled it while updates arrive: a write
// that rebuilds the rail moves no row on screen, and rows added above the
// ones in view push the view down with them. Only the cursor moving brings
// its row into view.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { RAIL_WIDTH } from "../src/components/rail-row-shell";
import { installFixture } from "@riker/fixtures/demo";
import type { Store } from "@riker/core/store";
import { Kind } from "@riker/core/types";

// Eighty wheel steps take about 5 s, bun's default limit, on a busy machine.
const SCROLL_MS = 20_000;
let store: Store;

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

async function boot() {
  home = mkdtempSync(join(tmpdir(), "riker-rail-scroll-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const setup = await testRender(() => <App engine={engine} />, {
    width: 140,
    height: 24,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  await settle();
  // The rail column, between the filter bar and the status line.
  const rail = () =>
    setup
      .captureCharFrame()
      .split("\n")
      .slice(3, 20)
      .map((l) => l.slice(0, RAIL_WIDTH).trimEnd());
  const wheel = async (direction: "up" | "down", times: number) => {
    for (let i = 0; i < times; i++) {
      await setup.mockMouse.scroll(10, 10, direction);
      await settle();
    }
  };
  return { setup, settle, rail, wheel };
}

test("a write while the rail is scrolled leaves it where it was", async () => {
  const { settle, rail, wheel } = await boot();
  const top = rail();
  await wheel("down", 3);
  const scrolled = rail();
  expect(scrolled).not.toEqual(top);

  // Any write rebuilds the rail; this one changes no row in view.
  const offscreen = store
    .listTasks()
    .find((t) => !scrolled.some((l) => l.includes(t.title.slice(0, 20))));
  if (!offscreen) {
    throw new Error("every task is in view");
  }
  store.updateTask(offscreen.id, { agent_state: "idle" });
  await settle();
  expect(rail()).toEqual(scrolled);

  // And again, as a stream of updates would.
  for (let i = 0; i < 3; i++) {
    store.updateTask(offscreen.id, {
      agent_state: i % 2 === 0 ? "working" : "idle",
    });
    await settle();
  }
  expect(rail()).toEqual(scrolled);
});

test(
  "rows added above the view keep the rows in view on screen",
  async () => {
    const { settle, rail, wheel } = await boot();
    await wheel("down", 40);
    const before = rail();
    expect(before.join("\n")).not.toContain("System");

    // System tasks sit under their own heading above Tasks, far above the
    // rail's bottom.
    for (const title of ["Same person one?", "Same person two?"]) {
      store.createTask({ title, kind: Kind.system, channel: "owner" });
    }
    await settle();
    await settle();
    expect(rail()).toEqual(before);

    // The new rows are there, above.
    await wheel("up", 40);
    expect(rail().join("\n")).toContain("System");
  },
  SCROLL_MS,
);

// A next step makes its row a line taller: one found for a row above the
// view moves nothing in it, though a note rebuilds no rail.
test(
  "a next step that shows up above the view keeps the rows in view",
  async () => {
    const { settle, rail, wheel } = await boot();
    for (const title of ["Same person one?", "Same person two?"]) {
      store.createTask({ title, kind: Kind.system, channel: "owner" });
    }
    await settle();
    await wheel("down", 40);
    const before = rail();
    const above = store
      .listTasks()
      .find((t) => t.title === "Same person one?")!;
    store.addNote("agent", "note", "Next: merge the two", above.id);
    await settle();
    await settle();
    expect(rail()).toEqual(before);
    await wheel("up", 40);
    expect(rail().join("\n")).toContain("next: merge the two");
  },
  SCROLL_MS,
);

test("moving the cursor still brings its row into view", async () => {
  const { setup, settle, rail, wheel } = await boot();
  const top = rail();
  await wheel("down", 5);
  expect(rail()).not.toEqual(top);
  // The cursor is still on the first row; k keeps it there and shows it.
  setup.mockInput.pressKey("g");
  setup.mockInput.pressKey("g");
  await settle();
  setup.mockInput.pressKey("k");
  await settle();
  expect(rail()[0]).toEqual(top[0]);
});

// A row with a detail line is three lines tall: the cursor walking down
// onto one scrolls all three into view, its ref line included. The row is
// below the view at first, so the step it shows up on is the one the
// cursor lands on it.
test("the cursor walking down shows all three lines of a detailed row", async () => {
  const { setup, settle, rail } = await boot();
  const shown = () => rail().some((l) => l.includes("Ledger 2.4"));
  expect(shown()).toBe(false);
  for (let i = 0; i < 40 && !shown(); i++) {
    setup.mockInput.pressKey("j");
    await settle();
  }
  const lines = rail();
  const at = lines.findIndex((l) => l.includes("Ledger 2.4"));
  expect(at).toBeGreaterThanOrEqual(0);
  expect(lines[at + 1]).toContain("blocked by RIKER-0003");
  expect(lines[at + 2]).toContain("RIKER-0010");
});
