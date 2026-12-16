import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { EdgeKind } from "@riker/core/edges";
import { installFixture } from "@riker/fixtures/demo";
import type { Store } from "@riker/core/store";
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

// The demo day: one Code Review (web#88), and four open PRs of the
// owner's, ledger#219 RIKER-0006's and infra#14 no task's.
async function demo() {
  home = mkdtempSync(join(tmpdir(), "riker-review-lens-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const setup = await testRender(() => <App engine={engine} />, {
    width: 160,
    height: 80,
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
  const rail = () =>
    setup
      .captureCharFrame()
      .split("\n")
      .map((l) => l.slice(0, 48).trimEnd())
      .join("\n");
  return { rail, press };
}

const reviewOf = (key: string) =>
  store
    .listTasks()
    .find((t) =>
      store
        .edgesOfTask(t.id, [EdgeKind.reviews, EdgeKind.selfReviews])
        .some((e) => e.to_key === key),
    );

test("the tasks leave Code Reviews to f,r, and say how many wait", async () => {
  const { rail, press } = await demo();
  expect(rail()).toContain("Tasks (");
  expect(rail()).not.toContain("Code Reviews (");
  expect(rail()).toMatch(/1 code review · f,?r/);
  await press("f,r");
  expect(rail()).toContain("Code Reviews (1)");
  expect(rail()).toContain("web#88: Add dark mode");
  expect(rail()).not.toContain("Tasks (");
  await press("f,r");
  expect(rail()).toContain("Tasks (");
  expect(rail()).not.toContain("Code Reviews (");
});

test("t,c on a PR a task has makes a review of it, and the reviews lens shows it", async () => {
  const { rail, press } = await demo();
  await press("f,p");
  await press("g,g");
  await press("j");
  await press("t,c");
  const review = reviewOf("github:northwind/ledger#219");
  expect(review).toMatchObject({
    kind: "coding",
    repo: "northwind/ledger",
    branch: "pr:219",
    from_task_id: 6,
  });
  // The owner's own PR: RIKER-0006 still works on it.
  expect(store.holderOf("github:northwind/ledger#219")?.id).toBe(6);
  expect(rail()).toContain("Code Reviews (2)");
  expect(rail()).toContain("ledger#219");
});

test("t,c on a PR no task has makes a review with no source", async () => {
  const { rail, press } = await demo();
  await press("f,p");
  await press("g,g");
  await press("t,c");
  const review = reviewOf("github:northwind/infra#14");
  expect(review).toMatchObject({ repo: "northwind/infra", from_task_id: null });
  expect(rail()).toContain("infra#14");
  expect(rail()).toContain("Code Reviews (2)");
});

test("going to a Code Review from the tasks brings the reviews lens, and back from a task it does not list", async () => {
  const { rail, press } = await demo();
  const goTo = async (words: string) => {
    await press("/");
    for (const c of words) {
      await press(c);
    }
    await press("enter");
  };
  await goTo("dark mode");
  expect(rail()).toContain("Code Reviews (1)");
  expect(rail()).toMatch(/▸.*web#88/);
  // A task on an open PR is listed under the reviews: the lens stays.
  await goTo("retry webhook");
  expect(rail()).toContain("Code Reviews (1)");
  expect(rail()).toMatch(/▸.*Retry webhook/);
  // One whose only PR merged is not.
  await goTo("bump pydantic");
  expect(rail()).toContain("Tasks (");
  expect(rail()).toMatch(/▸.*Bump pydantic/);
  await goTo("dark mode");
  await goTo("rotate staging");
  expect(rail()).toContain("Tasks (");
  expect(rail()).not.toContain("Code Reviews (");
});

test("the reviews lens lists, under the reviews, the tasks working on a PR", async () => {
  const { rail, press } = await demo();
  await press("f,r");
  const lens = rail();
  expect(lens).toContain("Code Reviews (1)");
  expect(lens).toContain("Tasks on PRs (2)");
  const under = lens.slice(lens.indexOf("Tasks on PRs"));
  expect(under).toContain("CSV import fails on a BOM");
  expect(under).toContain("ledger#219");
  expect(under).toContain("schemas#57");
  expect(under).toContain("Retry webhook deliveries");
  // Its only PR, ledger#215, merged.
  expect(under).not.toContain("Bump pydantic to 2.9");
  expect(under).not.toContain("web#88");
});
