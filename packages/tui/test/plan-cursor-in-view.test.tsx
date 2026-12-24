// The Plan tab's viewport follows its cursor: the step under it is on screen
// after every key that moves it, one at a time or faster than a frame.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import {
  planFile,
  STEPS_CLOSE,
  STEPS_OPEN,
  writeStepFile,
} from "@riker/core/plan";
import type { Engine } from "@riker/core/engine";
import { Kind } from "@riker/core/types";
import { ProjectTab, setProjectTab } from "../src/components/plan-tab";
import { pressKeys } from "./support/keys";

let destroy: (() => void) | undefined;
let home: string | undefined;
let projectIds: number[] = [];
afterEach(() => {
  destroy?.();
  // The tab is kept per project id for the session, other tests' too, and
  // p,p on the Plan goes back to the chat.
  for (const id of projectIds) {
    setProjectTab(id, ProjectTab.chat);
  }
  projectIds = [];
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

const STEPS = 30;
const name = (n: number) => `Step number ${String(n).padStart(2, "0")}`;
const BRIEF =
  "What to change\nX.\n\nWhere\npackages/core/src/poll.ts\n\nWhy\nY.\n";

function makePlan(engine: Engine, project: string, brief: string) {
  const { store } = engine;
  const p = store.createProject({
    name: project,
    tmuxSession: project,
    repos: [],
  });
  projectIds.push(p.id);
  const steps = Array.from({ length: STEPS }, (_, i) => {
    const t = engine.desk.newTask(name(i + 1), Kind.coding, "", {
      projectId: p.id,
    });
    writeStepFile(store, p, t.id, brief);
    return `- [ ] [${name(i + 1)}](steps/${t.id}.md)`;
  });
  const file = planFile(store, p);
  mkdirSync(dirname(file), { recursive: true });
  const write = (intro: string) =>
    writeFileSync(
      file,
      `# ${project}\n\n${intro}\n\n${STEPS_OPEN}\n${steps.join("\n")}\n${STEPS_CLOSE}\n`,
    );
  write("");
  return { id: p.id, write };
}

async function openPlan(brief = BRIEF) {
  home = mkdtempSync(join(tmpdir(), "riker-plan-cursor-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  const { store } = engine;
  const { write } = makePlan(engine, "longplan", brief);
  const other = makePlan(engine, "otherplan", brief);

  const setup = await testRender(() => <App engine={engine} />, {
    width: 150,
    height: 45,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      pressKeys(setup.mockInput, k);
    }
    await settle(10);
    await settle(10);
  };
  // The step the cursor's mark is on, if that row is on screen.
  const under = () =>
    /▸ \[.\] (Step number \d+)/.exec(setup.captureCharFrame())?.[1] ?? null;
  const goTo = async (project: string) => {
    await press("/");
    for (const c of project) {
      setup.mockInput.pressKey(c);
    }
    setup.mockInput.pressEnter();
    await settle();
  };
  await settle();
  await goTo("longplan");
  await press("p,p");
  const end = performance.now() + 3000;
  while (!under() && performance.now() < end) {
    await settle(20);
  }
  await press("tab");
  // The cursor is kept the same way.
  await press("g,g");
  const rewrite = (intro: string) => {
    write(intro);
    // A write to the store has the plan's file read again.
    store.updateTask(store.listTasks()[0].id, { title: "Another title" });
  };
  return { setup, settle, press, under, rewrite, goTo, other };
}

test("j and k keep the cursor's step on screen", async () => {
  const { press, under } = await openPlan();
  expect(under()).toBe(name(1));
  for (let n = 2; n <= STEPS; n++) {
    await press("j");
    expect(under()).toBe(name(n));
  }
  for (let n = STEPS - 1; n >= 1; n--) {
    await press("k");
    expect(under()).toBe(name(n));
  }
}, 30_000);

test("keys faster than a frame keep the cursor's step on screen", async () => {
  const { setup, press, settle, under } = await openPlan();
  const burst = async (key: string, times: number) => {
    for (let i = 0; i < times; i++) {
      pressKeys(setup.mockInput, key);
      // The timers a key queued run, with no frame drawn between keys.
      await Bun.sleep(1);
    }
    await settle();
    await settle();
  };
  await burst("j", 14);
  expect(under()).toBe(name(15));
  await burst("k", 9);
  expect(under()).toBe(name(6));
  await press("G");
  expect(under()).toBe(name(STEPS));
  await press("g,g");
  expect(under()).toBe(name(1));
}, 30_000);

test("a page takes the cursor along, down to the end and back", async () => {
  const { press, under } = await openPlan();
  const seen: (string | null)[] = [];
  for (let i = 0; i < 14; i++) {
    await press("\x1b[6~");
    seen.push(under());
  }
  expect(seen).not.toContain(null);
  expect(under()! > name(26)).toBe(true);
  seen.length = 0;
  for (let i = 0; i < 14; i++) {
    await press("\x1b[5~");
    seen.push(under());
  }
  expect(seen).not.toContain(null);
  expect(under()! < name(5)).toBe(true);
}, 30_000);

test("the cursor stays on screen when every step folds or the tab reopens", async () => {
  const { press, under } = await openPlan();
  await press(...Array.from({ length: 19 }, () => "j"));
  expect(under()).toBe(name(20));
  await press("p,z");
  expect(under()).toBe(name(20));
  await press("p,z");
  expect(under()).toBe(name(20));
  await press("p,p");
  expect(under()).toBeNull();
  await press("p,p");
  expect(under()).toBe(name(20));
}, 30_000);

test("a new reading leaves the view, and the next key follows", async () => {
  const { press, settle, under, rewrite } = await openPlan();
  await press(...Array.from({ length: 19 }, () => "j"));
  rewrite("A line over the steps.");
  await settle(1500);
  await settle();
  expect(under()).toBe(name(20));
  await press("j");
  expect(under()).toBe(name(21));
}, 30_000);

test("a page inside a brief longer than the view stays there", async () => {
  const lines = Array.from({ length: 70 }, (_, i) => `Line ${i + 1}.`);
  const { setup, press, under } = await openPlan(lines.join("\n"));
  await press("\x1b[6~");
  expect(under()).toBeNull();
  expect(setup.captureCharFrame()).toContain("Line 45.");
  await press("j");
  expect(under()).toBe(name(2));
}, 30_000);

test("going to another project's Plan shows its own cursor", async () => {
  const { setup, press, under, goTo, other } = await openPlan();
  await press(...Array.from({ length: 19 }, () => "j"));
  setProjectTab(other.id, ProjectTab.plan);
  await press("g,r");
  await goTo("otherplan");
  expect(setup.captureCharFrame()).toContain("tmux otherplan");
  expect(under()).toBe(name(1));
  await press("g,r");
  await goTo("longplan");
  expect(setup.captureCharFrame()).toContain("tmux longplan");
  expect(under()).toBe(name(20));
}, 30_000);
