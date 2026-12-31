// The Inbox's keys, pressed through the real keymap on the demo day, and
// the keys its hints name.

import { afterEach, expect, test } from "bun:test";
import { pressKeys } from "./support/keys";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { formatKey } from "@andycmaj/opentui-app";
import { App } from "../src/app";
import { resetInboxTab } from "../src/components/inbox-tab";
import { installFixture } from "@riker/fixtures/demo";
import type { Store } from "@riker/core/store";
import { TaskStatus } from "@riker/core/types";
import { frozenClock } from "@riker/core/test/support/clock";

let store: Store;

const NOW = frozenClock();

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  // The Inbox's filter and search outlive a test; leave them as they open.
  resetInboxTab();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

async function boot() {
  resetInboxTab();
  home = mkdtempSync(join(tmpdir(), "riker-inbox-keys-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const setup = await testRender(() => <App engine={engine} />, {
    width: 160,
    height: 45,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  await settle();
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      if (k === "return") {
        setup.mockInput.pressEnter();
      } else {
        pressKeys(setup.mockInput, k);
      }
      await settle();
    }
  };
  // The Inbox's / search, so the row under test is the first one.
  const find = async (words: string) => {
    await press("/");
    for (const c of words) {
      setup.mockInput.pressKey(c);
    }
    setup.mockInput.pressEnter();
    await settle();
  };
  const frame = () => setup.captureCharFrame();
  await press("g,i");
  return { press, find, frame, settle };
}

// The demo's Ruth Okafor message made task 2, "Copier renewal".
const RUTH = "Ruth Okafor";
const RUTH_TASK = 2;

test("g,t opens the task even when it is done and off the rail", async () => {
  const { press, find, frame } = await boot();
  store.updateTask(RUTH_TASK, { status: TaskStatus.done });
  await find(RUTH);
  expect(frame()).toContain("RIKER-0002");
  await press("g,t");
  // The Canvas shows the task, not the overview's greeting.
  expect(frame()).toContain("Copier renewal - how many seats?");
  expect(frame()).not.toContain("Good ");
});

test("i,x dismisses every message that joined a task, and the task stays", async () => {
  const { press, find, frame } = await boot();
  const joined = ["Zebra one", "Zebra two"].map((body, i) => {
    const m = store.insertMessage({
      channel: "slack",
      externalId: `riker-0140-joined-${i}`,
      threadKey: "slack:C9:riker-0140",
      author: "U9",
      authorName: "Ruth Okafor",
      title: "#renewals",
      body,
      receivedAt: new Date(NOW.getTime() + i * 1000).toISOString(),
    })!;
    store.fileMessage(m.id, null, "joined RIKER-0002", RUTH_TASK);
    return m;
  });
  // One row for the task, newest first, saying how many.
  await find("Zebra");
  expect(frame()).toContain("Zebra two");
  expect(frame()).not.toContain("Zebra one");
  expect(frame()).toContain("2 joined a task");
  await press("i,x");
  for (const m of joined) {
    expect(store.getMessage(m.id)!.read_at).not.toBeNull();
  }
  expect(store.getTask(RUTH_TASK)!.status).toBe(TaskStatus.open);
  expect(frame()).toContain("Nothing matches");
});

// The demo's first idea is about task 2; it made nothing.
test("an idea's task column says it is only about that task", async () => {
  const { find, frame } = await boot();
  await find("seat count");
  expect(frame()).toContain("about RIKER-0002");
});

test("i,x dismisses a message triage could not place", async () => {
  const { press, find, frame } = await boot();
  await find("payroll export is short");
  expect(frame()).toContain("triage failed");
  await press("i,x");
  expect(frame()).not.toContain("triage failed");
  expect(frame()).toContain("Nothing matches");
});

// A hint names the key the keymap binds now, never one written by hand.
test("an open message's hints name the keys that do what they say", async () => {
  const { press, find, frame } = await boot();
  store.insertMessage({
    channel: "slack",
    externalId: "riker-0506-hints",
    threadKey: "slack:C9:riker-0506",
    author: "U9",
    authorName: "Ruth Okafor",
    title: "#renewals",
    body: `Quokka ${"long body ".repeat(40)}`,
    receivedAt: NOW.toISOString(),
  });
  await find("Quokka");
  await press("return");
  expect(frame()).toContain(`${formatKey("i,u")} runs it now`);
  expect(frame()).toContain(`${formatKey("i,b")} shows the whole message`);
  expect(frame()).not.toContain("Shift+");
});

test("the empty Inbox names the search and filter keys", async () => {
  const { press, find, frame } = await boot();
  await find("zzz-no-such-row");
  expect(frame()).toContain(`${formatKey("/")} clears the search`);
  await press("/");
  // Everything archived, so each filter but archived is empty.
  store.archiveBefore("9999-01-01T00:00:00.000Z", NOW.toISOString());
  await press("g,i");
  expect(frame()).toContain(`${formatKey("i,f")} shows the rest`);
  await press("i,f");
  expect(frame()).toContain(`${formatKey("i,f")} shows the next`);
});
