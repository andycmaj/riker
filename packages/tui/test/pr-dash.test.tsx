import { afterEach, expect, test } from "bun:test";
import { pressKeys } from "./support/keys";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { RGBA } from "@opentui/core";
import { getTheme } from "@andycmaj/opentui-app";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import { EdgeKind } from "@riker/core/edges";
import type { Store } from "@riker/core/store";

let store: Store;

let destroy: (() => void) | undefined;
let home: string | undefined;
const path = process.env.PATH;
afterEach(() => {
  destroy?.();
  process.env.PATH = path;
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

// The demo's rail from the top, j by j: Home, the two Wins, the ledger
// fixes project, the CSV task (two PRs), its two PR rows, ..., the
// pydantic task (one PR) and its PR row.
const CSV_TASK = 4;
const CSV_FIRST_PR = 5;
const CSV_SECOND_PR = 6;
const PYDANTIC_TASK = 10;

// The demo with a stand-in ghdash on PATH that writes down each PR it was
// handed and stays up. `seed` writes more of the day before it draws.
async function demoAt(row: number, seed?: () => void) {
  home = mkdtempSync(join(tmpdir(), "riker-pr-dash-"));
  process.env.RIKER_HOME = home;
  const bin = join(home, "bin");
  const opened = join(home, "ghdash-opened");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "ghdash"),
    `#!/bin/sh\necho "$1" >> '${opened}'\nsleep 30\n`,
  );
  chmodSync(join(bin, "ghdash"), 0o755);
  process.env.PATH = `${bin}:${path}`;
  const engine = installFixture("demo");
  store = engine.store;
  seed?.();
  const setup = await testRender(() => <App engine={engine} />, {
    width: 160,
    height: 60,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async () => {
    await Bun.sleep(40);
    await setup.renderOnce();
  };
  await setup.renderOnce();
  await settle();
  const press = async (key: string, modifiers?: Record<string, boolean>) => {
    if (key === "enter") {
      setup.mockInput.pressEnter();
    } else {
      pressKeys(setup.mockInput, key, modifiers);
    }
    await settle();
  };
  for (let i = 0; i < row; i++) {
    await press("j");
  }
  const opens = () =>
    existsSync(opened) ? readFileSync(opened, "utf8").trim().split("\n") : [];
  // What ghdash was last opened on, once the nth one has started; null if
  // it never was.
  const dash = async (nth = 1) => {
    for (let i = 0; i < 50 && opens().length < nth; i++) {
      await Bun.sleep(20);
    }
    return opens()[nth - 1] ?? null;
  };
  // The PR on the rail row under the cursor, as the row says it: the
  // focused rail lights that row in the theme's primary. Only the lit
  // text counts, since the Canvas's header names the task's PRs on a line
  // the rail lights elsewhere.
  const lit = RGBA.fromHex(getTheme("default").primary ?? "");
  const cursorPr = () => {
    for (const line of setup.captureSpans().lines) {
      const text = line.spans
        .filter((sp) => sp.bg.equals(lit))
        .map((sp) => sp.text)
        .join("");
      const pr = text.match(/(ledger|schemas)#\d+/)?.[0];
      if (pr) {
        return pr;
      }
    }
    return null;
  };
  return {
    frame: () => setup.captureCharFrame(),
    press,
    dash,
    opens,
    cursorPr,
  };
}

test("P on a task with one PR opens it", async () => {
  const { frame, press, dash } = await demoAt(PYDANTIC_TASK);
  await press("o,p");
  expect(frame()).not.toContain("PRs · RIKER-");
  expect(await dash()).toBe("https://github.com/northwind/ledger/pull/215");
});

test("P on a task with several PRs asks which, and opens the pick", async () => {
  const { frame, press, dash } = await demoAt(CSV_TASK);
  await press("o,p");
  const picker = frame();
  expect(picker).toContain("PRs · RIKER-0006");
  expect(picker).toContain("northwind/ledger#219");
  expect(picker).toContain("northwind/schemas#57");
  await press("j");
  await press("enter");
  expect(await dash()).toBe("https://github.com/northwind/schemas/pull/57");
});

test("P on one of a task's PR rows opens that PR", async () => {
  for (const [row, url] of [
    [CSV_FIRST_PR, "https://github.com/northwind/ledger/pull/219"],
    [CSV_SECOND_PR, "https://github.com/northwind/schemas/pull/57"],
  ] as const) {
    const { frame, press, dash } = await demoAt(row);
    await press("o,p");
    expect(frame()).not.toContain("PRs · RIKER-");
    expect(await dash()).toBe(url);
    destroy?.();
    destroy = undefined;
  }
});

// The CSV task with four more PRs it works on: ledger#301..304.
const MORE = [301, 302, 303, 304];
const url = (label: string) => {
  const [repo, n] = label.split("#");
  return `https://github.com/northwind/${repo}/pull/${n}`;
};
function morePrs(read: boolean) {
  const csv = store.listTasks().find((t) => t.title.startsWith("CSV import"));
  if (!csv) {
    throw new Error("the demo has no CSV task");
  }
  for (const n of MORE) {
    const key = `github:northwind/ledger#${n}`;
    store.addEdge(csv.id, EdgeKind.worksOn, key, "riker");
    if (read) {
      store.setPrStatus({
        subject_key: key,
        repo: "northwind/ledger",
        number: n,
        url: url(`ledger#${n}`),
        state: "open",
        checks: "pass",
        review: "none",
        mergeable: "clean",
        queue: "none",
        queue_position: null,
        queue_reason: null,
        fetched_at: "2026-01-01T00:00:00.000Z",
        error: null,
      });
    }
  }
  return csv.id;
}

test("P on each of many PR rows in turn opens the one under the cursor", async () => {
  const { press, dash, cursorPr } = await demoAt(CSV_FIRST_PR, () =>
    morePrs(false),
  );
  const labels = [
    "ledger#219",
    "schemas#57",
    ...MORE.map((n) => `ledger#${n}`),
  ];
  for (const [i, label] of labels.entries()) {
    expect(cursorPr()).toBe(label);
    await press("o,p");
    expect(await dash(i + 1)).toBe(url(label));
    // Off ghdash, back to the rail, and on to the next PR row.
    await press("\\", { ctrl: true });
    await press("g,r");
    await press("j");
  }
});

test("P on a PR row a +N row opened opens that PR, after a reorder too", async () => {
  let csv = 0;
  const { frame, press, dash, opens, cursorPr } = await demoAt(CSV_TASK, () => {
    csv = morePrs(true);
    // Every PR read before the owner last looked: all quiet, under +N.
    store.markTaskSeen(csv, "2999-01-01T00:00:00.000Z");
  });
  await press("j");
  expect(frame()).toContain("+ 6 more, quiet");
  await press(" ");
  // The +N row's rows open above it: 219, 57, 301..304, then the +N row.
  await press("k");
  await press("k");
  expect(cursorPr()).toBe("ledger#303");
  await press("o,p");
  expect(await dash(1)).toBe(url("ledger#303"));
  await press("\\", { ctrl: true });
  await press("g,r");
  expect(cursorPr()).toBe("ledger#303");
  await press("k");
  expect(cursorPr()).toBe("ledger#302");
  // Everything reads as new now: the rail lists every PR, the +N row gone,
  // and the rows move under the cursor.
  store.markTaskSeen(csv, "2000-01-01T00:00:00.000Z");
  await press("g,r");
  expect(frame()).not.toContain("more, quiet");
  expect(cursorPr()).toBe("ledger#302");
  await press("o,p");
  expect(await dash(2)).toBe(url("ledger#302"));
  expect(opens()).toHaveLength(2);
});
