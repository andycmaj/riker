// A write the chat does not show leaves its bubbles alone, and a new turn
// adds only its own. The chat's <For> matches turns by object, so a fresh
// object for an unchanged turn made its bubble again, Markdown and all,
// on the thread that handles keys.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveRenderLib } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import { type Store, taskRef } from "@riker/core/store";
import { TurnRole } from "@riker/core/types";
import { frozenClock } from "@riker/core/test/support/clock";

let store: Store;

const NOW = frozenClock();

let destroy: (() => void) | undefined;
let home: string | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

// Native text buffers made since the last reset.
function countBuffers() {
  const lib = resolveRenderLib();
  const make = lib.createTextBuffer.bind(lib);
  let made = 0;
  lib.createTextBuffer = (...args: Parameters<typeof make>) => {
    made++;
    return make(...args);
  };
  restore = () => {
    lib.createTextBuffer = make;
  };
  return {
    made: () => made,
    reset: () => {
      made = 0;
    },
  };
}

const TURNS = 40;

async function boot() {
  home = mkdtempSync(join(tmpdir(), "riker-chat-bubbles-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const homeId = store.homeTask().id;
  const base = NOW.getTime() - TURNS * 60_000;
  for (let i = 0; i < TURNS; i++) {
    store.addTurn({
      taskId: homeId,
      role: i % 2 ? TurnRole.agent : TurnRole.you,
      author: i % 2 ? "riker" : "owner",
      body: i % 2 ? `**Answer ${i}**\n\n- one\n- two` : `Question ${i}`,
      startedAt: new Date(base + i * 60_000).toISOString(),
    });
  }
  const setup = await testRender(() => <App engine={engine} />, {
    width: 140,
    height: 45,
  });
  destroy = () => setup.renderer.destroy();
  // Writes redraw once their burst is over (riker.tsx coalesces bumps).
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  for (let i = 0; i < 3; i++) {
    await settle();
  }
  return { settle, homeId, frame: () => setup.captureCharFrame() };
}

test("a tasks write with Home selected makes no bubble again", async () => {
  const { settle, frame } = await boot();
  expect(frame()).toContain(`Question ${TURNS - 2}`);
  const count = countBuffers();
  const other = store.listTasks().find((t) => t.kind !== "home")!;
  for (const state of ["idle", "waiting", "idle"] as const) {
    count.reset();
    store.updateTask(other.id, { agent_state: state });
    await settle();
    // The rail's row for that task may redraw; no bubble does.
    expect(count.made()).toBeLessThan(5);
  }
  expect(frame()).toContain(`Question ${TURNS - 2}`);
});

test("a new turn in Home's chat makes only its own bubble", async () => {
  const { settle, homeId, frame } = await boot();
  const count = countBuffers();
  store.addTurn({
    taskId: homeId,
    role: TurnRole.you,
    author: "owner",
    body: "One more question",
    startedAt: NOW.toISOString(),
  });
  await settle();
  expect(frame()).toContain("One more question");
  // One text for the new bubble, none for the forty before it.
  expect(count.made()).toBeLessThan(5);
});
