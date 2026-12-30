// The Board's Docs tab (6) and the Wins tab beside it, both drawn by the
// shared list (components/expand-list.tsx), pressed through the real keymap
// on the demo day.

import { afterEach, expect, test } from "bun:test";
import { pressKeys } from "./support/keys";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import { EdgeKind } from "@riker/core/edges";
import { type Store, taskRef } from "@riker/core/store";
import { localDay } from "@riker/core/rail";
import { isClosed } from "@riker/core/rows";
import { TaskStatus } from "@riker/core/types";
import { shiftDay, winsDay } from "@riker/core/wins-board";
import { setBoardTab } from "../src/components/board-tab";
import { BoardTab } from "../src/keymap";
import { TEST_NOW, withClock } from "@riker/core/test/support/clock";

let store: Store;

let destroy: (() => void) | undefined;
let home: string | undefined;
// Test files share one process: leave the Board on its first tab.
afterEach(() => {
  setBoardTab(BoardTab.wins);
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

async function boot() {
  home = mkdtempSync(join(tmpdir(), "riker-board-docs-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const setup = await testRender(() => <App engine={engine} />, {
    width: 160,
    height: 45,
  });
  // The engine's timers outlive the renderer: a later file's brain would
  // hear this one's Advisor (a pinned Win moves its work picture).
  destroy = () => {
    setup.renderer.destroy();
    engine.stop();
  };
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  await settle();
  // "return" is Enter and "shift+x" is X: pressKey takes a key, not a name.
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      if (k === "return") {
        setup.mockInput.pressEnter();
      } else if (k.startsWith("shift+")) {
        pressKeys(setup.mockInput, k.slice(6).toUpperCase(), { shift: true });
      } else {
        pressKeys(setup.mockInput, k);
      }
      await settle();
    }
  };
  const type = async (text: string) => {
    for (const c of text) {
      setup.mockInput.pressKey(c);
    }
    setup.mockInput.pressEnter();
    await settle();
  };
  // The tab keeps its search across tab switches (and so across tests).
  const find = async (words: string) => {
    if (setup.captureCharFrame().includes('/ "')) {
      await press("/");
    }
    await press("/");
    await type(words);
  };
  const frame = () => setup.captureCharFrame();
  // A Board tab's g sequence opens the Board too.
  const TAB: Record<string, string> = {
    "1": "g,w",
    "2": "g,o",
    "3": "g,k",
    "4": "g,i",
    "5": "g,$",
    "6": "g,d",
  };
  const board = async (tab: string) => {
    await press(TAB[tab] ?? tab);
  };
  return { press, type, find, frame, settle, board };
}

test("Wins still lists today's Wins and what else got done", async () => {
  const { board, frame } = await boot();
  await board("1");
  expect(frame()).toContain("Today ·");
  expect(frame()).toContain("Wins");
  expect(frame()).toContain("Also done today");
});

test("Wins keeps each task's whole ref on its row's one line", async () => {
  const { board, frame } = await boot();
  await board("1");
  const row = frame()
    .split("\n")
    .find((l) => l.includes("September overtime by site"));
  expect(row).toContain(taskRef(5));
});

// The tab's rows in the order j walks them: each day's Wins, then what
// else got done, today first.
function rowIndex(taskId: number, day: string, today: string): number {
  const rows = [today, shiftDay(today, -1)].flatMap((d) => {
    const w = winsDay(store, d, TEST_NOW);
    return [...w.wins, ...w.also].map((r) => `${d}:${r.task.id}`);
  });
  return rows.indexOf(`${day}:${taskId}`);
}

test("t,w on yesterday's open Win pins it for today; with five today it says so", () =>
  withClock(TEST_NOW, async () => {
    const { press, board, frame } = await boot();
    const today = localDay(TEST_NOW);
    const yday = shiftDay(today, -1);
    const open = store
      .listTasks()
      .filter((t) => !isClosed(t) && !store.winsOn(today).includes(t.id));
    const [carry, refused] = open;
    store.addWin(yday, carry.id);
    await board("1");
    // The tab's hint names it.
    expect(frame()).toContain("h earlier · tw win today");

    const walkTo = async (taskId: number) => {
      const at = rowIndex(taskId, yday, today);
      expect(at).toBeGreaterThanOrEqual(0);
      await press("g,g");
      for (let i = 0; i < at; i++) {
        await press("j");
      }
    };
    await walkTo(carry.id);
    await press("t,w");
    expect(store.winsOn(today)).toContain(carry.id);
    // The toast wraps: "RIKER-0007 is a Win today (3/5)".
    expect(frame()).toContain(`${taskRef(carry.id)} is a Win today (`);
    // Yesterday's Win is not touched, and nothing is left to carry.
    expect(store.winsOn(yday)).toContain(carry.id);
    expect(frame()).not.toContain("tw win today");

    // Today full: t,w says so and pins nothing.
    for (const t of open.slice(2, 2 + (5 - store.winsOn(today).length))) {
      store.addWin(today, t.id);
    }
    store.addWin(yday, refused.id);
    await walkTo(refused.id);
    await press("t,w");
    expect(frame()).toContain("Today has 5 Wins");
    expect(store.winsOn(today)).not.toContain(refused.id);
    expect(store.winsOn(today)).toHaveLength(5);
  }));

test("t,w on one of today's Wins unpins it; w,c is no key", () =>
  withClock(TEST_NOW, async () => {
    const { press, board, frame } = await boot();
    const today = localDay(TEST_NOW);
    const open = store
      .listTasks()
      .filter((t) => !isClosed(t) && !store.winsOn(today).includes(t.id));
    store.addWin(today, open[0].id);
    const pinned = store.winsOn(today);
    await board("1");
    const first = winsDay(store, today, TEST_NOW).wins[0].task.id;
    expect(rowIndex(first, today, today)).toBe(0);

    await press("g,g", "w,c");
    expect(store.winsOn(today)).toEqual(pinned);

    await press("g,g", "t,w");
    expect(store.winsOn(today)).not.toContain(first);
    // The toast wraps: "RIKER-0005 is no longer a Win today".
    expect(frame()).toContain(`${taskRef(first)} is no longer a`);
  }));

test("a dropped Win stays on the Wins tab but frees its slot: one more can be pinned", () =>
  withClock(TEST_NOW, async () => {
    const { board, frame } = await boot();
    const today = localDay(TEST_NOW);
    const open = store
      .listTasks()
      .filter((t) => !isClosed(t) && !store.winsOn(today).includes(t.id));
    for (const t of open.slice(0, 5 - store.winsOn(today).length)) {
      store.addWin(today, t.id);
    }
    expect(store.winsOn(today)).toHaveLength(5);
    const dropped = store.winsOn(today)[0];
    store.updateTask(dropped, {
      status: TaskStatus.dropped,
      closed_by: "agent",
    });
    await board("1");
    expect(
      winsDay(store, today, TEST_NOW).wins.map((r) => r.task.id),
    ).toContain(dropped);
    expect(frame()).toContain("1 more can be pinned");
  }));

test("Docs lists the demo's PRs, issues and project doc, one row per address", async () => {
  const { board, find, frame } = await boot();
  await board("6");
  expect(frame()).toContain("gd Docs");
  expect(frame()).toContain("month-end close runbook");
  expect(frame()).toContain("northwind/ledger#219");
  // The demo's PR #88 is a task's URL, its thread and the PR it reviews:
  // one row.
  await find("northwind/web#88");
  const rows = frame()
    .split("\n")
    .filter((l) => l.includes("northwind/web#88") && !l.includes('/ "'));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toContain("PR");
  expect(rows[0]).toContain("github.com");
});

test("Enter shows the address and owners; L attaches it elsewhere; x takes it off", async () => {
  const { press, type, find, frame, board } = await boot();
  const task = store.createTask({
    title: "Read the spec",
    kind: "general",
    channel: "owner",
  });
  const other = store.createTask({
    title: "Also needs it",
    kind: "general",
    channel: "owner",
  });
  store.addEdge(
    task.id,
    EdgeKind.refs,
    "https://docs.example.test/zebra-spec",
    "you",
    "zebra spec",
  );
  await board("6");
  await find("zebra");
  expect(frame()).toContain("zebra spec");
  await press("return");
  expect(frame()).toContain("https://docs.example.test/zebra-spec");
  expect(frame()).toContain(
    `${taskRef(task.id)} Read the spec · link · by you`,
  );

  await press("D,a");
  await type(taskRef(other.id));
  expect(store.linksForTask(other.id).map((l) => [l.url, l.title])).toEqual([
    ["https://docs.example.test/zebra-spec", "zebra spec"],
  ]);
  // One row, two owners.
  expect(frame()).toContain(`${taskRef(other.id)} +1`);

  await press("D,x");
  // Two owners can lose it: pick one, then say yes.
  expect(frame()).toContain("Take it off");
  await press("return");
  expect(frame()).toContain("Yes, take it off");
  await press("return");
  const left = [task.id, other.id].map((id) => store.linksForTask(id).length);
  expect(left.sort((a, b) => a - b)).toEqual([0, 1]);
});

test("f cycles kinds; a PR its branch opened has nothing to take off", async () => {
  const { press, board, find, frame } = await boot();
  await board("6");
  await find("ledger#219");
  await press("D,k");
  expect(frame()).toMatch(/ PR \d+ /);
  expect(frame()).toContain("northwind/ledger#219");
  // x is not offered on it (nothing attached it by hand).
  expect(frame()).not.toContain("x remove");
  await press("D,k");
  expect(frame()).toContain(" issue 0 ");
  expect(frame()).toContain("Nothing matches");
  for (let i = 0; i < 5; i++) {
    await press("D,k");
  }
  expect(frame()).toContain("northwind/ledger#219");
});
