import { beforeEach, describe, expect, test } from "bun:test";
import { EdgeKind } from "../src/edges";
import { threadsByTask } from "../src/followed";
import { setMux } from "../src/mux";
import { prsByTask } from "../src/pr";
import {
  buildRail,
  isChildRow,
  MAX_NESTED,
  sourceMark,
  SOURCE_MARK,
  wantsGlance,
} from "../src/rail";
import * as store from "../src/store";
import {
  Kind,
  PrChecks,
  PrMergeable,
  PrQueue,
  PrReview,
  PrState,
} from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { freshHome } from "./support/helpers";

beforeEach(() => {
  freshHome();
  setMux(new FakeMux());
});

const THREAD = "https://acme.slack.com/archives/C1/p1700000000000100";
const THREAD_KEY = "slack:C1:1700000000.000100";

function say(text: string, fromMe: boolean, at: string, ts: string) {
  store.insertMessage({
    channel: "slack",
    externalId: `slack:C1:${ts}`,
    threadKey: THREAD_KEY,
    author: fromMe ? "UME" : "UBOB",
    authorName: fromMe ? "me" : "bob",
    title: "#deploys",
    body: text,
    receivedAt: at,
    fromMe,
  });
}

function read(n: number, state: PrState, checks: PrChecks = PrChecks.pass) {
  const url = `https://github.com/acme/api/pull/${n}`;
  store.setPrStatus({
    subject_key: `github:acme/api#${n}`,
    repo: "acme/api",
    number: n,
    url,
    state,
    checks,
    review: PrReview.required,
    mergeable: PrMergeable.clean,
    queue: PrQueue.none,
    queue_position: null,
    queue_reason: null,
    fetched_at: new Date().toISOString(),
    error: null,
  });
  return url;
}

function rail() {
  const { prs, states } = prsByTask();
  return buildRail({
    tasks: store.listTasks(),
    pendingActions: new Set(),
    lastHeard: new Map(),
    now: new Date(),
    prs,
    prStates: states,
    threads: threadsByTask(),
  }).find((s) => s.section === "tasks")!;
}

function task(title = "ship it") {
  return store.createTask({ title, kind: Kind.coding, channel: "owner" });
}

describe("nested Subjects on the rail", () => {
  test("a followed Slack thread is a child row; new reply when not yours", () => {
    const t = task();
    store.addEdge(t.id, EdgeKind.follows, THREAD, "owner");
    say("can you look at the deploy?", false, "2026-12-01T10:00:00Z", "1");
    say("on it", true, "2026-12-01T10:05:00Z", "2");

    let tasks = rail();
    expect(tasks.items.map((i) => i.key)).toEqual([
      `t${t.id}`,
      `t${t.id}/${THREAD_KEY}`,
    ]);
    expect(tasks.count).toBe(1);
    const row = tasks.items[1];
    expect(isChildRow(row)).toBe(true);
    expect(row.type === "task" && row.thread?.title).toBe(
      "can you look at the deploy?",
    );
    expect(row.type === "task" && row.thread?.where).toBe("#deploys");
    expect(row.type === "task" && row.thread?.reply).toBe(false);

    say("thanks, still red", false, "2026-12-01T10:10:00Z", "3");
    tasks = rail();
    const after = tasks.items[1];
    expect(after.type === "task" && after.thread?.reply).toBe(true);
    expect(after.type === "task" && after.thread?.lastAuthor).toBe("bob");
  });

  test("the thread a task came from and its refs stay off the rail", () => {
    const t = store.createTask({
      title: "from slack",
      kind: Kind.general,
      channel: "slack",
      threadKey: THREAD_KEY,
      url: THREAD,
    });
    store.addEdge(
      t.id,
      EdgeKind.refs,
      "https://www.notion.so/acme/Ticket-0123456789abcdef0123456789abcdef",
      "owner",
    );
    say("please do the thing", false, "2026-12-01T10:00:00Z", "1");
    expect(rail().items.map((i) => i.key)).toEqual([`t${t.id}`]);
  });

  test(`past ${MAX_NESTED}, only what wants a glance, and a +N row`, () => {
    const t = task();
    // Three merged PRs are quiet; a failing one and a new reply are not.
    const quiet = [1, 2, 3].map((n) => read(n, PrState.merged));
    const failing = read(4, PrState.open, PrChecks.fail);
    for (const url of [...quiet, failing]) {
      store.addEdge(t.id, EdgeKind.worksOn, url, "agent");
    }
    store.addEdge(t.id, EdgeKind.follows, THREAD, "owner");
    say("ping", false, "2026-12-01T10:00:00Z", "1");

    const tasks = rail();
    expect(tasks.items.map((i) => i.key)).toEqual([
      `t${t.id}`,
      `t${t.id}/github:acme/api#4`,
      `t${t.id}/${THREAD_KEY}`,
      `t${t.id}/+`,
    ]);
    const more = tasks.items[3];
    expect(more.type === "task" && more.more).toBe(3);
    expect(isChildRow(more)).toBe(true);
    expect(tasks.count).toBe(1);
  });

  test("at most a few, all show whatever they say", () => {
    const t = task();
    for (const n of [1, 2]) {
      store.addEdge(t.id, EdgeKind.worksOn, read(n, PrState.merged), "agent");
    }
    expect(rail().items).toHaveLength(3);
  });

  test("what wants a glance", () => {
    const pr = (status: ReturnType<typeof store.prStatus>) => ({
      pr: { key: "k", repo: "acme/api", number: 1, url: "u", status },
    });
    expect(wantsGlance(pr(null))).toBe(true);
    read(1, PrState.merged);
    expect(wantsGlance(pr(store.prStatus("github:acme/api#1")))).toBe(false);
    read(1, PrState.open, PrChecks.fail);
    expect(wantsGlance(pr(store.prStatus("github:acme/api#1")))).toBe(true);
    read(1, PrState.open, PrChecks.pending);
    expect(wantsGlance(pr(store.prStatus("github:acme/api#1")))).toBe(false);
  });

  test("each source has a one-cell mark, plain and Nerd Font", () => {
    for (const source of ["github", "slack", "notion"]) {
      expect(sourceMark(source, false)).toHaveLength(1);
      expect(sourceMark(source, true)).toHaveLength(1);
    }
    expect(sourceMark("github", false)).not.toBe(sourceMark("slack", false));
    expect(sourceMark("somewhere", false)).toBe(SOURCE_MARK.url.mark);
  });
});
