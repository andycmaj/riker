import * as Effect from "effect/Effect";
import { afterEach, expect, test } from "bun:test";
import { pressKeys } from "./support/keys";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import type { StartResult } from "@riker/core/driver";
import type { Store } from "@riker/core/store";

let store: Store;

const ID = 6; // CSV import fails on a BOM: a coding task in the demo
const REPOS = ["acme/first", "acme/second"];
// A repo whose checkout will not do, so its start asks where it is.
const UNMAPPED = "acme/unmapped";

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  destroy = undefined;
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

// A coding start with the driver's questions and no tmux: no repo asks
// which, an unmapped one asks where, any other asks for a branch.
async function mount(repo: string | null) {
  home = mkdtempSync(join(tmpdir(), "riker-start-repo-cancel-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  store.updateTask(ID, { repo });
  const driver = engine.drivers.for(store.getTask(ID)!);
  driver.start = (task, opts) =>
    Effect.promise(async (): Promise<StartResult> => {
      if (!task.repo) {
        return {
          type: "needs",
          need: { what: "repo", choices: [...REPOS, UNMAPPED] },
        };
      }
      if (task.repo === UNMAPPED) {
        return {
          type: "needs",
          need: {
            what: "path",
            repo: task.repo,
            problem: { kind: "unmapped" },
            candidates: [],
            clone: "~/src/acme/unmapped",
          },
        };
      }
      if (opts?.branch === undefined) {
        return {
          type: "needs",
          need: { what: "branch", repo: task.repo, suggested: "csv-bom" },
        };
      }
      return { type: "started", project: null };
    });
  const setup = await testRender(() => <App engine={engine} />, {
    width: 150,
    height: 50,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async () => {
    await Bun.sleep(60);
    await setup.renderOnce();
  };
  await settle();
  // Home is selected at start; walk down to the task and select it.
  for (let k = 0; k < 4; k++) {
    setup.mockInput.pressKey("j");
    await settle();
  }
  setup.mockInput.pressEnter();
  await settle();
  const start = async () => {
    pressKeys(setup.mockInput, "a,s");
    await settle();
    await settle();
  };
  const pick = async (downs: number) => {
    for (let k = 0; k < downs; k++) {
      setup.mockInput.pressKey("j");
      await settle();
    }
    setup.mockInput.pressEnter();
    await settle();
    await settle();
  };
  const cancel = async () => {
    setup.mockInput.pressEscape();
    await settle();
    await settle();
  };
  return { setup, start, pick, cancel };
}

test("the branch dialog names the repo the worktree is made in", async () => {
  const { setup, start, pick } = await mount(null);
  await start();
  expect(setup.captureCharFrame()).toContain("Which repo is RIKER-0006 in?");
  await pick(1);
  const frame = setup.captureCharFrame();
  expect(frame).toContain("Branch for RIKER-0006");
  expect(frame).toContain("acme/second");
});

test("cancelling the branch dialog forgets the repo just picked", async () => {
  const { setup, start, pick, cancel } = await mount(null);
  await start();
  await pick(0);
  expect(store.getTask(ID)!.repo).toBe("acme/first");
  await cancel();
  expect(store.getTask(ID)!.repo).toBeNull();

  // Starting again asks for the repo, and another one can be picked.
  await start();
  expect(setup.captureCharFrame()).toContain("Which repo is RIKER-0006 in?");
  await pick(1);
  expect(store.getTask(ID)!.repo).toBe("acme/second");
  expect(setup.captureCharFrame()).toContain("acme/second");
});

test("cancelling the checkout dialog forgets the repo just picked", async () => {
  const { setup, start, pick, cancel } = await mount(null);
  await start();
  await pick(2);
  expect(setup.captureCharFrame()).toContain(
    `Where is ${UNMAPPED} checked out?`,
  );
  await cancel();
  expect(store.getTask(ID)!.repo).toBeNull();
  await start();
  expect(setup.captureCharFrame()).toContain("Which repo is RIKER-0006 in?");
});

test("cancelling a typed checkout path forgets the repo just picked", async () => {
  const { setup, start, pick, cancel } = await mount(null);
  await start();
  await pick(2);
  // Clone, then Type a path...
  await pick(1);
  expect(setup.captureCharFrame()).toContain("~/workspace/owner/repo");
  await cancel();
  expect(store.getTask(ID)!.repo).toBeNull();
});

test("a repo the task already had stays after a cancel", async () => {
  const { setup, start, cancel } = await mount("acme/first");
  await start();
  expect(setup.captureCharFrame()).toContain("Branch for RIKER-0006");
  await cancel();
  expect(store.getTask(ID)!.repo).toBe("acme/first");
});
