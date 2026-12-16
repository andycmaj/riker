import type { Store } from "@riker/core/store";
import { afterEach, expect, test } from "bun:test";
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
import { installFixture } from "@riker/fixtures/demo";
import { App } from "../src/app";
import { pressKeys } from "./support/keys";

let store: Store;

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

// The demo day lists four open PRs of the owner's: infra#14 (no task),
// ledger#219 (RIKER-0006's), web#95 (no task) and web#91 (RIKER-0012's).
// A stand-in ghdash on PATH writes down each PR it was handed and stays up.
async function demo() {
  home = mkdtempSync(join(tmpdir(), "riker-pr-lens-"));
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
  // The rail's columns only: the Canvas sits beside it.
  const rail = () =>
    setup
      .captureCharFrame()
      .split("\n")
      .map((l) => l.slice(0, 48).trimEnd())
      .join("\n");
  // What ghdash was last opened on, once it has started; null if never.
  const dash = async () => {
    for (let i = 0; i < 50 && !existsSync(opened); i++) {
      await Bun.sleep(20);
    }
    return existsSync(opened)
      ? (readFileSync(opened, "utf8").trim().split("\n").at(-1) ?? null)
      : null;
  };
  return { rail, frame: () => setup.captureCharFrame(), press, dash };
}

test("f,p lists the owner's open PRs by repo, and again goes back", async () => {
  const { rail, press } = await demo();
  await press("f,p");
  const lens = rail();
  expect(lens).toContain("My open PRs 4 in 3 repos");
  const headings = lens.match(/northwind\/\w+ \(\d\)/g);
  expect(headings).toEqual([
    "northwind/infra (1)",
    "northwind/ledger (1)",
    "northwind/web (2)",
  ]);
  expect(lens).toMatch(/Bump terraform to 1\.9\s+no task/);
  expect(lens).toContain("RIKER-0006");
  expect(lens).toContain("#219 · ✗ ci · ✓ approved");
  expect(lens).toContain("#95 · ● ci · ✗ changes · 3d");
  expect(lens).not.toContain("Tasks (");
  await press("f,p");
  expect(rail()).toContain("Tasks (");
  expect(rail()).not.toContain("My open PRs");
});

test("enter on a PR a task has goes to that task's PR row on the tasks", async () => {
  const { rail, frame, press } = await demo();
  await press("f,p");
  await press("g,g");
  await press("j");
  await press("enter");
  expect(rail()).not.toContain("My open PRs");
  expect(rail()).toMatch(/▸ +\S* *ledger#219 \(✗ ci\)/);
  expect(frame()).toContain("RIKER-0006  CSV import fails on a BOM");
});

test("enter on a PR no task has offers a coding task, and lands on it", async () => {
  const { rail, frame, press } = await demo();
  await press("f,p");
  await press("g,g");
  await press("enter");
  expect(frame()).toContain("Make a task for infra#14?");
  await press("enter");
  const made = store
    .listTasks()
    .find((t) => t.url === "https://github.com/northwind/infra/pull/14");
  expect(made).toMatchObject({
    kind: "coding",
    repo: "northwind/infra",
    branch: "tf-1.9",
  });
  expect(rail()).not.toContain("My open PRs");
  expect(rail()).toMatch(/▸ +\S* *infra#14 \(draft\)/);
});

test("o,p on a PR no task has opens it in ghdash, on the Canvas", async () => {
  const { frame, press, dash } = await demo();
  await press("f,p");
  await press("g,g");
  await press("o,p");
  expect(await dash()).toBe("https://github.com/northwind/infra/pull/14");
  expect(frame()).toContain("northwind/infra#14 · Bump terraform to 1.9");
  expect(frame()).not.toContain("No task has this PR");
  // Off ghdash and back to the rail: the key again gives the Canvas back.
  await press("\\", { ctrl: true });
  await press("o,p");
  expect(frame()).toContain("No task has this PR");
});

test("o,p on a PR a task has opens that PR", async () => {
  const { press, dash } = await demo();
  await press("f,p");
  await press("g,g");
  await press("j");
  await press("o,p");
  expect(await dash()).toBe("https://github.com/northwind/ledger/pull/219");
});

test("the PR lens lists, under its repos, the other tasks on a PR", async () => {
  const { rail, press } = await demo();
  await press("f,p");
  const lens = rail();
  expect(lens).toContain("My open PRs 4 in 3 repos");
  expect(lens).toContain("Tasks on PRs (2)");
  const under = lens.slice(lens.indexOf("Tasks on PRs"));
  // The pydantic bump works on ledger#215, not one of the owner's open
  // PRs; the Code Review reviews web#88.
  expect(under).toContain("Bump pydantic to 2.9");
  expect(under).toContain("ledger#215");
  expect(under).toContain("web#88: Add dark mode");
  // RIKER-0006 and RIKER-0012 are rows of their PRs already.
  expect(under).not.toContain("CSV import");
  expect(under).not.toContain("Retry webhook");
});
