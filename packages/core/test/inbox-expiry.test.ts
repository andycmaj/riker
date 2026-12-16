import { beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, mergeConfig } from "../src/config";
import { Engine } from "../src/engine";
import {
  expireInbox,
  inboxCount,
  inboxRows,
  InboxFilter,
  inFilter,
} from "../src/inbox";
import type { Store } from "../src/store";
import { Kind, Verdict, type MessageRow } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { config, fakeBrain, freshHome, testConfig } from "./support/helpers";
import { testSeams, useMux } from "./support/seams";

let store: Store;

beforeEach(() => {
  store = freshHome();
});

const day = (d: number) => new Date(Date.UTC(2026, 10, d, 12)).toISOString();

let n = 0;
function message(receivedAt: string, threadKey?: string): MessageRow {
  n++;
  return store.insertMessage({
    channel: "slack",
    externalId: `x${n}`,
    threadKey: threadKey ?? `slack:C1:${n}`,
    author: "U2",
    authorName: "Sam",
    title: "DM with Sam",
    body: `message ${n}`,
    receivedAt,
  })!;
}

function onTask(m: MessageRow, taskId?: number): number {
  const id =
    taskId ??
    store.createTask({ title: "t", kind: Kind.task, channel: "slack" }).id;
  store.fileMessage(m.id, Verdict.task, "a direct ask", id);
  return id;
}

const shown = () =>
  inboxRows(store).filter((r) => inFilter(r, InboxFilter.all));
const archived = () =>
  inboxRows(store).filter((r) => inFilter(r, InboxFilter.archived));

describe("inbox expiry", () => {
  test("a row past expireDays leaves the Inbox; a newer one stays", () => {
    const old = message(day(1));
    const recent = message(day(14));
    const result = expireInbox(store, config(), new Date(day(16)));
    expect(result).toEqual({ messages: 1, ideas: 0 });
    expect(store.getMessage(old.id)!.archived_at).toBe(day(16));
    expect(store.getMessage(recent.id)!.archived_at).toBeNull();
    expect(shown().map((r) => r.key)).toEqual([`m${recent.id}`]);
    expect(archived().map((r) => r.key)).toEqual([`m${old.id}`]);
  });

  test("an expired message with no task is archived, not deleted", () => {
    const m = message(day(1));
    store.addTriageRun({
      messageId: m.id,
      input: {},
      verdict: null,
      rule: "fyi",
      outcome: "fyi",
      taskId: null,
      projectId: null,
      reason: "a bot",
      steps: [],
    });
    expireInbox(store, config(), new Date(day(30)));
    expect(store.getMessage(m.id)).not.toBeNull();
    expect(store.triageRunsFor(m.id)).toHaveLength(1);
  });

  test("an expired message on an open task is archived and the task keeps it", () => {
    const m = message(day(1));
    const taskId = onTask(m);
    expireInbox(store, config(), new Date(day(30)));
    expect(store.getTask(taskId)!.status).toBe("open");
    const kept = store.messagesForTask(taskId);
    expect(kept.map((k) => k.id)).toEqual([m.id]);
    expect(kept[0]!.archived_at).not.toBeNull();
    expect(kept[0]!.task_id).toBe(taskId);
    expect(shown()).toHaveLength(0);
    expect(archived()[0]!.taskId).toBe(taskId);
  });

  test("expiry runs on age alone: a later reply on the thread resets nothing", () => {
    const first = message(day(1), "slack:C1:thread");
    const taskId = onTask(first);
    const reply = message(day(20), "slack:C1:thread");
    onTask(reply, taskId);
    expireInbox(store, config(), new Date(day(21)));
    expect(store.getMessage(first.id)!.archived_at).not.toBeNull();
    expect(store.getMessage(reply.id)!.archived_at).toBeNull();
    // Each side folds on its own: the shown row carries no archived message.
    const row = shown()[0]!;
    expect(row.type === "message" && row.folded).toEqual([]);
    expect(archived()).toHaveLength(1);
  });

  test("Advisor ideas expire on the same clock", () => {
    const idea = store.addIdea("an idea", "body", null);
    expect(inboxCount(store)).toBe(1);
    const later = new Date(Date.parse(idea.created_at) + 15 * 86_400_000);
    expect(expireInbox(store, config(), later)).toEqual({
      messages: 0,
      ideas: 1,
    });
    expect(inboxCount(store)).toBe(0);
    expect(archived().map((r) => r.key)).toEqual([`i${idea.id}`]);
  });

  test("an archived row needs nothing of you and leaves the badge", () => {
    const m = message(day(1));
    store.fileMessage(m.id, null, "held for you: work", null);
    expect(inboxCount(store)).toBe(1);
    expireInbox(store, config(), new Date(day(30)));
    expect(inboxCount(store)).toBe(0);
    for (const f of [InboxFilter.actionable, InboxFilter.attention]) {
      expect(inboxRows(store).filter((r) => inFilter(r, f))).toHaveLength(0);
    }
  });

  test("a second sweep leaves archived rows as they were", () => {
    const m = message(day(1));
    expireInbox(store, config(), new Date(day(20)));
    expect(expireInbox(store, config(), new Date(day(25)))).toEqual({
      messages: 0,
      ideas: 0,
    });
    expect(store.getMessage(m.id)!.archived_at).toBe(day(20));
  });

  test("expireDays 0 keeps everything", () => {
    store = freshHome({ inbox: { expireDays: 0 } });
    const m = message(day(1));
    expect(expireInbox(store, config(), new Date("2030-01-01"))).toEqual({
      messages: 0,
      ideas: 0,
    });
    expect(store.getMessage(m.id)!.archived_at).toBeNull();
  });

  test("the engine's sweep reads expireDays from config each time", () => {
    store = freshHome({ inbox: { expireDays: 3 } });
    fakeBrain(() => null);
    useMux(new FakeMux());
    const engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
    });
    message(day(1));
    message(day(4));
    expect(engine.expireInbox(new Date(day(5)))).toBe(1);
  });
});

describe("inbox.expireDays in config", () => {
  test("defaults to 14 days, and a file's value wins", () => {
    expect(DEFAULT_CONFIG.inbox.expireDays).toBe(14);
    expect(mergeConfig({}).inbox.expireDays).toBe(14);
    expect(mergeConfig({ inbox: { expireDays: 30 } }).inbox.expireDays).toBe(
      30,
    );
  });
});
