import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { Engine } from "@riker/core/engine";
import type { Store, NewMessage } from "@riker/core/store";
import { resetLog } from "@riker/core/log";
import { paths } from "@riker/core/paths";
import { MessageState } from "@riker/core/types";
import { FakeMux } from "@riker/core/test/support/fake-mux";
import {
  fakeBrain,
  freshHome,
  testConfig,
} from "@riker/core/test/support/helpers";
import { slackPlugin } from "../src/index";
import { EMPTY_CURSOR, SlackFailed, type SlackTransport } from "../src/shared";
import { testSeams, useMux } from "@riker/core/test/support/seams";

let store: Store;

let engine: Engine | null = null;

beforeEach(() => {
  store = freshHome();
  useMux(new FakeMux());
});

afterEach(() => {
  engine?.stop();
  engine = null;
});

const T0 = Date.UTC(2026, 10, 5, 10, 0);
const verdict = (v: string) => ({
  verdict: v,
  title: "t",
  summary: "s",
  priority: "regular",
  reason: "r",
});

function slackMessage(
  n: number,
  body: string,
  opts: { thread?: string; at?: number } = {},
): NewMessage {
  return {
    channel: "slack",
    externalId: `slack:C1:${n}`,
    threadKey: opts.thread ?? "slack:C1:100.0",
    author: "U2",
    authorName: "Sam Delgado",
    title: "#payroll",
    body,
    receivedAt: new Date(opts.at ?? T0 + n * 1000).toISOString(),
    meta: { channel: "C1", ts: `${n}.0`, thread_ts: "100.0", mention: true },
  };
}

describe("the Slack poll", () => {
  function transport(messages: NewMessage[]): SlackTransport {
    return {
      kind: "token",
      available: () => ({ ok: true, detail: "" }),
      poll: async () => ({
        messages,
        cursor: { ...EMPTY_CURSOR, since: "200.0" },
      }),
      send: async () => "sent",
      stop: () => {},
    };
  }

  test("does not move its cursor when the insert throws", async () => {
    const slack = slackPlugin({
      transport: transport([slackMessage(1, "hi there, a question")]),
    });
    engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      plugins: [slack],
      offline: true,
    });
    const insertSpy = spyOn(store, "insertMessage").mockImplementation(() => {
      throw new Error("database is locked");
    });
    try {
      await slack.poller.poll();
    } finally {
      insertSpy.mockRestore();
    }
    expect(engine.status.slack.state).toBe("error");
    expect(store.kvGet("slack.cursor.token")).toBeNull();
    await slack.poller.poll();
    expect(JSON.parse(store.kvGet("slack.cursor.token")!).since).toBe("200.0");
  });

  test("a failed poll is an error; only one that is not Slack's is logged", async () => {
    store = freshHome({ log: { enabled: true, level: "debug" } });
    resetLog();
    let fail: unknown = new SlackFailed({
      method: "search.messages",
      detail: "ratelimited",
    });
    const slack = slackPlugin({
      transport: {
        ...transport([]),
        poll: () => Promise.reject(fail),
      },
    });
    engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      plugins: [slack],
      offline: true,
    });
    const logged = () =>
      existsSync(paths.log()) ? readFileSync(paths.log(), "utf8") : "";
    await slack.poller.poll();
    expect(engine.status.slack).toMatchObject({
      state: "error",
      detail: "ratelimited",
    });
    expect(logged()).not.toContain("slack poll failed");
    fail = new TypeError("a bug");
    await slack.poller.poll();
    expect(engine.status.slack).toMatchObject({
      state: "error",
      detail: "a bug",
    });
    expect(logged()).toMatch(/ERROR.*slack poll failed.*a bug/);
  });

  test("only inserts: triage is the worker's, and the model is never asked", async () => {
    const calls = fakeBrain(() => verdict("fyi"));
    const slack = slackPlugin({
      transport: transport([slackMessage(1, "Why is the export short?")]),
    });
    engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      plugins: [slack],
      offline: true,
    });
    await slack.poller.poll();
    const [m] = store.recentMessages(10);
    expect(m!.state).toBe(MessageState.new);
    expect(calls).toHaveLength(0);
  });
});
