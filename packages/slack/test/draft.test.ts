import { beforeEach, describe, expect, test } from "bun:test";
import { Drafts } from "@riker/core/outbound";
import type { Store } from "@riker/core/store";
import { freshHome } from "@riker/core/test/support/helpers";
import { Kind } from "@riker/core/types";
import { slackReply } from "../src/draft";
import { frozenClock } from "@riker/core/test/support/clock";
import { useSender } from "@riker/core/test/support/seams";

let store: Store;

const NOW = frozenClock();

beforeEach(() => {
  store = freshHome();
  // The fixture day replaces every sender; another file's may still be set.
  useSender(null);
});

function slackTask(meta: Record<string, unknown>) {
  const t = store.createTask({
    title: "Seat count",
    kind: Kind.reply,
    channel: "slack",
  });
  const m = store.insertMessage({
    channel: "slack",
    externalId: `slack:${JSON.stringify(meta)}`,
    threadKey: "slack:C1:111.1",
    author: "U9",
    authorName: "Ruth",
    title: "#renewals",
    body: "How many seats do we need?",
    receivedAt: NOW.toISOString(),
    meta,
  })!;
  store.fileMessage(m.id, "reply", "question", t.id);
  return t;
}

describe("a Slack draft", () => {
  const drafts = new Drafts([slackReply(async () => "posted")]);

  test("a top-level channel message is answered in a new thread under it", () => {
    const draft = drafts.for(store, slackTask({ channel: "C1", ts: "111.1" }), {
      kind: "reply",
      text: "42 seats.",
    });
    expect(draft).toEqual({
      type: "slack_reply",
      channel: "C1",
      thread_ts: "111.1",
      to: "Ruth",
      text: "42 seats.",
    });
    expect(drafts.describe(draft!)).toBe("Slack reply to Ruth (in thread)");
  });

  test("a message already in a thread is answered in that thread", () => {
    const draft = drafts.for(
      store,
      slackTask({ channel: "C1", ts: "111.5", thread_ts: "111.1" }),
      { kind: "reply", text: "ok" },
    );
    expect(draft).toMatchObject({ channel: "C1", thread_ts: "111.1" });
  });

  test("a DM's top line is answered in a thread under it, not the DM", () => {
    const draft = drafts.for(
      store,
      slackTask({ channel: "D1", ts: "5.1", dm: true }),
      { kind: "reply", text: "ok" },
    );
    expect(draft).toMatchObject({ channel: "D1", thread_ts: "5.1" });
    expect(drafts.describe(draft!)).toBe("Slack reply to Ruth (in thread)");
  });

  test("a DM line already in a thread is answered in that thread", () => {
    const draft = drafts.for(
      store,
      slackTask({ channel: "D1", ts: "5.3", thread_ts: "5.1", dm: true }),
      { kind: "reply", text: "ok" },
    );
    expect(draft).toMatchObject({ channel: "D1", thread_ts: "5.1" });
  });

  test("sends through what the plugin was given", async () => {
    const draft = drafts.for(store, slackTask({ channel: "C1", ts: "1.1" }), {
      kind: "reply",
      text: "x",
    })!;
    expect(await drafts.send(draft, {} as never)).toBe("posted");
  });
});
