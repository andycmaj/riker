// A review row's a,f, the Inbox's a,f and a project's p,f, pressed through
// the real keymap on the demo day.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { EdgeKind } from "@riker/core/edges";
import { reviewNodes } from "@riker/core/reviews";
import type { Store } from "@riker/core/store";
import { TurnRole } from "@riker/core/types";
import { frozenClock } from "@riker/core/test/support/clock";
import { installFixture } from "@riker/fixtures/demo";
import { App } from "../src/app";
import { resetInboxTab } from "../src/components/inbox-tab";
import { pressKeys } from "./support/keys";

const NOW = frozenClock().toISOString();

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

async function boot() {
  resetInboxTab();
  home = mkdtempSync(join(tmpdir(), "riker-send-feedback-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  // The demo's first PR a task works on, with a review on it.
  const work = store
    .listTasks()
    .flatMap((t) =>
      store
        .edgesOfTask(t.id, [EdgeKind.worksOn])
        .map((e) => ({ task: t, key: e.to_key })),
    )[0]!;
  const [, repo, number] = work.key.match(/^github:(.+)#(\d+)$/)!;
  store.setPrReviews(
    { repo: repo!, number: Number(number), key: work.key },
    reviewNodes(
      [
        {
          id: 901,
          state: "CHANGES_REQUESTED",
          body: "Zebra stripes, please.",
          submittedAt: NOW,
          author: "octo",
          bot: false,
          trusted: true,
          commit: null,
          comments: 0,
        },
      ],
      [],
      { since: "", headAt: null, me: new Set(), ignoreBots: new Set() },
    ),
    NOW,
  );
  const setup = await testRender(() => <App engine={engine} />, {
    width: 160,
    height: 80,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async () => {
    await Bun.sleep(40);
    await setup.renderOnce();
  };
  await settle();
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      if (k === "enter") {
        setup.mockInput.pressEnter();
      } else {
        pressKeys(setup.mockInput, k);
      }
      await settle();
    }
  };
  const frame = () => setup.captureCharFrame();
  return { setup, press, settle, frame, work: { ...work, repo, number } };
}

const lines = (taskId: number) =>
  store
    .turnsForTask(taskId)
    .filter((t) => t.role === TurnRole.trigger && / sent you /.test(t.body));

test("a,f on a review row sends it once, and asks before sending it again", async () => {
  const { press, frame, work } = await boot();
  const key = `${work.key}/review/901`;
  // Down the rail: only the review's own row takes the key.
  await press("g,g", "a,f");
  for (let i = 0; i < 60 && !store.reviewSend(key)?.task_id; i++) {
    await press("j", "a,f");
  }
  expect(store.reviewSend(key)).toMatchObject({
    task_id: work.task.id,
    by: "owner",
  });
  expect(lines(work.task.id)).toHaveLength(1);
  await press("a,f");
  expect(frame()).toContain("Send it again");
  await press("enter");
  expect(lines(work.task.id)).toHaveLength(1);
  // Open on the Canvas, the review says where it went.
  await press("enter");
  expect(frame()).toContain("Zebra stripes, please.");
  expect(frame()).toMatch(/sent to RIKER-\d+'s agent/);
});

test("a,f on an Inbox comment sends it to the task on its PR", async () => {
  const { setup, press, settle, frame, work } = await boot();
  const m = store.insertMessage({
    channel: "github",
    externalId: "gh:zebra",
    threadKey: work.key,
    author: "octo",
    authorName: "octo",
    title: `${work.repo}#${work.number} PR: Zebra crossing (commented)`,
    body: "Zebra question",
    url: `https://github.com/${work.repo}/pull/${work.number}#issuecomment-77`,
    receivedAt: NOW,
    meta: { repo: work.repo, number: Number(work.number), type: "PullRequest" },
  })!;
  store.fileMessage(m.id, null, "joined", work.task.id);
  await press("g,i", "/");
  for (const c of "Zebra") {
    setup.mockInput.pressKey(c);
  }
  setup.mockInput.pressEnter();
  await settle();
  // A comment that joined a task is not under the filter the tab opens on.
  for (let i = 0; i < 8 && !frame().includes("Zebra crossing"); i++) {
    await press("i,f");
  }
  await press("a,f");
  expect(store.reviewSend(`${work.key}/comment/77`)).toMatchObject({
    task_id: work.task.id,
    text: expect.stringContaining("> Zebra question"),
  });
});

test("p,f turns forwarding on for the row's project", async () => {
  const { press, frame } = await boot();
  const on = () => store.listProjects().filter((p) => p.forward_reviews === 1);
  expect(on()).toHaveLength(0);
  await press("g,g", "p,f");
  for (let i = 0; i < 60 && on().length === 0; i++) {
    await press("j", "p,f");
  }
  expect(on()).toHaveLength(1);
  expect(frame()).toContain("reviews: on (project)");
});
