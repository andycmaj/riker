import type { Store } from "@riker/core/store";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { installFixture } from "@riker/fixtures/demo";
import { App } from "../src/app";
import { pressKeys } from "./support/keys";

let store: Store;

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  destroy = undefined;
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

// The demo day lists four open PRs of the owner's: infra#14 (no task),
// ledger#219 (RIKER-0006's), web#95 (no task) and web#91 (RIKER-0012's).
async function demo() {
  home = mkdtempSync(join(tmpdir(), "riker-pr-lens-"));
  process.env.RIKER_HOME = home;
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
  const press = async (key: string) => {
    if (key === "enter") {
      setup.mockInput.pressEnter();
    } else {
      pressKeys(setup.mockInput, key);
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
  return { rail, frame: () => setup.captureCharFrame(), press };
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
