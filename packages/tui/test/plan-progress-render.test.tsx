// The Plan tab opens on a bar filled with the steps done and the count
// beside it, the same count the project row gives. A narrow pane keeps the
// count and shrinks or drops the bar; a plan with no steps has no bar.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { planProgress } from "../src/components/plan-tab";
import { installFixture } from "@riker/fixtures/demo";
import {
  planCounts,
  planFile,
  STEPS_CLOSE,
  STEPS_OPEN,
} from "@riker/core/plan";
import { pressKeys } from "./support/keys";

let destroy: (() => void) | undefined;
let home: string | undefined;
const close = () => {
  destroy?.();
  destroy = undefined;
};
afterEach(() => {
  close();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

describe("planProgress", () => {
  test("fills in proportion, never empty or full when partly done", () => {
    expect(planProgress(13, 18, 60)).toEqual({
      filled: "█".repeat(29),
      empty: "░".repeat(11),
      count: "13/18 steps done",
    });
    expect(planProgress(1, 100, 30)!.filled).toBe("█");
    expect(planProgress(99, 100, 30)!.empty).toBe("░");
    expect(planProgress(0, 3, 30)!.filled).toBe("");
    expect(planProgress(3, 3, 30)!.empty).toBe("");
  });

  test("a narrow width shrinks the bar, then drops it, never the count", () => {
    const wide = planProgress(2, 4, 80)!;
    const narrow = planProgress(2, 4, 25)!;
    expect(wide.filled.length + wide.empty.length).toBe(40);
    expect(narrow.filled.length + narrow.empty.length).toBe(10);
    expect(narrow.count).toBe("2/4 steps done");
    expect(planProgress(2, 4, 10)).toEqual({
      filled: "",
      empty: "",
      count: "2/4 steps done",
    });
  });

  test("no steps, no bar", () => {
    expect(planProgress(0, 0, 80)).toBeNull();
  });
});

async function openPlan(steps: string, width: number) {
  home = mkdtempSync(join(tmpdir(), "riker-plan-progress-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  const store = engine.store;
  const p = store.createProject({
    name: "barplan",
    tmuxSession: "barplan",
    repos: [],
  });
  const file = planFile(store, p);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `# barplan\n\nWhat it is for.\n\n${steps}`);

  const setup = await testRender(() => <App engine={engine} />, {
    width,
    height: 40,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  const frame = () => setup.captureCharFrame();
  await settle();
  pressKeys(setup.mockInput, "/");
  await settle();
  for (const c of "barplan") {
    setup.mockInput.pressKey(c);
  }
  setup.mockInput.pressEnter();
  await settle();
  pressKeys(setup.mockInput, "p,p");
  const end = performance.now() + 3000;
  while (!frame().includes("What it is for.") && performance.now() < end) {
    await settle(20);
  }
  return { frame: frame(), counts: planCounts(store, p) };
}

const barLine = (frame: string) =>
  frame.split("\n").find((l) => /[█░]+ \d+\/\d+ steps done/.test(l));
// The scrollbar draws █ too, so a bar's cells are the run before its count.
const cells = (frame: string) =>
  barLine(frame)?.match(/[█░]+(?= \d)/)?.[0].length ?? 0;

const STEPS = `${STEPS_OPEN}\n- [x] First\n- [x] Second\n- [ ] Third\n- [ ] Fourth\n${STEPS_CLOSE}\n`;

test("the Plan tab shows a bar and the project row's count", async () => {
  const { frame, counts } = await openPlan(STEPS, 150);
  expect(counts).toBe("plan 2/4 steps done");
  const bar = barLine(frame);
  expect(bar).toBeDefined();
  expect(bar).toMatch(/█+░+ 2\/4 steps done/);
  const filled = bar!.match(/█+(?=░)/)![0].length;
  const empty = bar!.match(/░+(?= )/)![0].length;
  expect(filled).toBe(empty);
});

test("a narrow pane keeps the count and shrinks, then drops, the bar", async () => {
  const wide = (await openPlan(STEPS, 150)).frame;
  close();
  const narrower = (await openPlan(STEPS, 100)).frame;
  close();
  const narrowest = (await openPlan(STEPS, 70)).frame;
  expect(barLine(narrower)).toContain(" 2/4 steps done");
  expect(cells(narrower)).toBeGreaterThan(0);
  expect(cells(narrower)).toBeLessThan(cells(wide));
  expect(barLine(narrowest)).toBeUndefined();
  expect(narrowest).toMatch(/(?<!plan )2\/4 steps done/);
});

test("a plan with no steps shows no bar", async () => {
  const { frame } = await openPlan(`${STEPS_OPEN}\n${STEPS_CLOSE}\n`, 150);
  expect(frame).toContain("What it is for.");
  expect(barLine(frame)).toBeUndefined();
  expect(frame).not.toContain("░");
  // The header's own "plan 0/0 steps done" is not the bar's count.
  expect(frame).not.toMatch(/(?<!plan )0\/0 steps done/);
});
