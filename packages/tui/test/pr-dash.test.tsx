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
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";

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

// The demo with a stand-in ghdash on PATH that writes down the PR it was
// handed and stays up.
async function demoAt(row: number) {
  home = mkdtempSync(join(tmpdir(), "riker-pr-dash-"));
  process.env.RIKER_HOME = home;
  const bin = join(home, "bin");
  const opened = join(home, "ghdash-opened");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "ghdash"),
    `#!/bin/sh\necho "$1" > '${opened}'\nsleep 30\n`,
  );
  chmodSync(join(bin, "ghdash"), 0o755);
  process.env.PATH = `${bin}:${path}`;
  const engine = installFixture("demo");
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
  const press = async (key: string, shift = false) => {
    if (key === "enter") {
      setup.mockInput.pressEnter();
    } else {
      pressKeys(setup.mockInput, key, shift ? { shift: true } : undefined);
    }
    await settle();
  };
  for (let i = 0; i < row; i++) {
    await press("j");
  }
  // What ghdash was opened on, once it has started; null if it never was.
  const dash = async () => {
    for (let i = 0; i < 50 && !existsSync(opened); i++) {
      await Bun.sleep(20);
    }
    return existsSync(opened) ? readFileSync(opened, "utf8").trim() : null;
  };
  return { frame: () => setup.captureCharFrame(), press, dash };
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
