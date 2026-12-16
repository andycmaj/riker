import { beforeEach, describe, expect, test } from "bun:test";
import { EdgeKind } from "../src/edges";
import { threadsByTask } from "../src/followed";
import { prsByTask } from "../src/pr";
import {
  buildRail,
  changedSince,
  expandRail,
  isChildRow,
  MAX_NESTED,
  moreRowTask,
  sourceMark,
  SOURCE_MARK,
} from "../src/rail";
import type { Store } from "../src/store";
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
import { frozenClock } from "./support/clock";
import { useMux } from "./support/seams";

let store: Store;

const NOW = frozenClock();

beforeEach(() => {
  store = freshHome();
  useMux(new FakeMux());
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

function read(
  n: number,
  state: PrState,
  checks: PrChecks = PrChecks.pass,
  at = NOW.toISOString(),
) {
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
    fetched_at: at,
    error: null,
  });
  return url;
}

function rail() {
  const { prs, states } = prsByTask(store);
  return buildRail({
    tasks: store.listTasks(),
    pendingActions: new Set(),
    lastHeard: new Map(),
    now: NOW,
    prs,
    prStates: states,
    threads: threadsByTask(store),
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

  test("a followed Slack key no message reached, with no link, stays off", () => {
    const t = task();
    // What triage leaves for a top-level DM message: its own key, followed
    // so a reply lands on the task, with no Subject URL and no reply yet.
    store.insertMessage({
      channel: "slack",
      externalId: "slack:D1:1700000000.000200",
      threadKey: "slack:D1:dm",
      author: "UBOB",
      authorName: "bob",
      title: "DM with bob",
      body: "",
      receivedAt: "2026-12-01T10:00:00Z",
      fromMe: false,
    });
    store.addEdge(
      t.id,
      EdgeKind.follows,
      "slack:D1:1700000000.000200",
      "triage",
    );
    expect(rail().items.map((i) => i.key)).toEqual([`t${t.id}`]);

    // A reply reaches it: now it is a thread worth a row.
    store.insertMessage({
      channel: "slack",
      externalId: "slack:D1:1700000000.000300",
      threadKey: "slack:D1:1700000000.000200",
      author: "UBOB",
      authorName: "bob",
      title: "DM with bob",
      body: "",
      receivedAt: "2026-12-01T10:05:00Z",
      fromMe: false,
    });
    const row = rail().items[1];
    // An empty message (attachment-only, edited away) words it by who wrote.
    expect(row.type === "task" && row.thread?.title).toBe("thread from bob");
  });

  test("a followed Slack thread with a link shows before any message", () => {
    const t = task();
    store.addEdge(t.id, EdgeKind.follows, THREAD, "owner");
    const row = rail().items[1];
    expect(row.type === "task" && row.thread?.title).toBe("Slack thread");
    expect(row.type === "task" && row.thread?.lastAt).toBeNull();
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

  test("a thread's new reply is fresh until the owner looks at the task", () => {
    const t = task();
    store.addEdge(t.id, EdgeKind.follows, THREAD, "owner");
    store.markTaskSeen(t.id, "2026-12-01T09:00:00Z");
    say("ping", false, "2026-12-01T10:00:00Z", "1");
    const fresh = () => {
      const row = rail().items[1];
      return row.type === "task" && row.fresh;
    };
    expect(fresh()).toBe(true);
    store.markTaskSeen(t.id, "2026-12-01T10:30:00Z");
    expect(fresh()).toBe(false);
    // Your own reply after is never news.
    say("done", true, "2026-12-01T11:00:00Z", "2");
    expect(fresh()).toBe(false);
  });

  test("seeing a task leaves its updated_at alone", () => {
    const t = task();
    const before = store.getTask(t.id)!.updated_at;
    store.markTaskSeen(t.id, "2030-01-01T00:00:00Z");
    const after = store.getTask(t.id)!;
    expect(after.seen_at).toBe("2030-01-01T00:00:00Z");
    expect(after.updated_at).toBe(before);
  });

  test("a PR changes when a read says something new, not on every read", () => {
    read(1, PrState.open, PrChecks.pending, "2026-12-01T10:00:00Z");
    expect(store.prStatus("github:acme/api#1")?.changed_at).toBe(
      "2026-12-01T10:00:00Z",
    );
    read(1, PrState.open, PrChecks.pending, "2026-12-01T10:05:00Z");
    expect(store.prStatus("github:acme/api#1")?.changed_at).toBe(
      "2026-12-01T10:00:00Z",
    );
    read(1, PrState.open, PrChecks.fail, "2026-12-01T10:10:00Z");
    expect(store.prStatus("github:acme/api#1")?.changed_at).toBe(
      "2026-12-01T10:10:00Z",
    );
  });

  test("changedSince: unread PRs, and anything when never seen", () => {
    const pr = (changed: string | null) => ({
      pr: {
        key: "k",
        repo: "acme/api",
        number: 1,
        url: "u",
        status: changed === null ? null : ({ changed_at: changed } as never),
      },
    });
    expect(changedSince(pr(null), "2026-12-01T10:00:00Z")).toBe(true);
    expect(
      changedSince(pr("2026-12-01T09:00:00Z"), "2026-12-01T10:00:00Z"),
    ).toBe(false);
    expect(
      changedSince(pr("2026-12-01T11:00:00Z"), "2026-12-01T10:00:00Z"),
    ).toBe(true);
    expect(changedSince(pr("2026-12-01T09:00:00Z"), null)).toBe(true);
  });

  test(`past ${MAX_NESTED}, only what changed since you looked, and a +N row`, () => {
    const t = task();
    const quiet = [1, 2, 3].map((n) =>
      read(n, PrState.merged, PrChecks.pass, "2026-12-01T08:00:00Z"),
    );
    const changed = read(
      4,
      PrState.open,
      PrChecks.fail,
      "2026-12-01T10:00:00Z",
    );
    for (const url of [...quiet, changed]) {
      store.addEdge(t.id, EdgeKind.worksOn, url, "agent");
    }
    store.addEdge(t.id, EdgeKind.follows, THREAD, "owner");
    say("ping", false, "2026-12-01T10:00:00Z", "1");
    store.markTaskSeen(t.id, "2026-12-01T09:00:00Z");

    let tasks = rail();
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

    // Looked at: all quiet, one row says how many.
    store.markTaskSeen(t.id, "2026-12-01T12:00:00Z");
    tasks = rail();
    expect(tasks.items.map((i) => i.key)).toEqual([`t${t.id}`, `t${t.id}/+`]);
    expect(tasks.items[1].type === "task" && tasks.items[1].more).toBe(5);
  });

  test("the +N row opens to show the rest, and closes again", () => {
    const t = task();
    const urls = [1, 2, 3, 4].map((n) =>
      read(n, PrState.merged, PrChecks.pass, "2026-12-01T08:00:00Z"),
    );
    urls.push(read(5, PrState.open, PrChecks.fail, "2026-12-01T10:00:00Z"));
    for (const url of urls) {
      store.addEdge(t.id, EdgeKind.worksOn, url, "agent");
    }
    store.markTaskSeen(t.id, "2026-12-01T09:00:00Z");
    const sections = [rail()];
    const keys = (s: typeof sections) => s[0].items.map((i) => i.key);
    const closed = keys(sections);
    expect(closed).toEqual([
      `t${t.id}`,
      `t${t.id}/github:acme/api#5`,
      `t${t.id}/+`,
    ]);

    // Another task opened: nothing changes; this one opened: all of them,
    // the +N row last and still keyed the same.
    expect(keys(expandRail(sections, new Set([t.id + 1])))).toEqual(closed);
    const open = expandRail(sections, new Set([t.id]));
    expect(keys(open)).toEqual([
      `t${t.id}`,
      `t${t.id}/github:acme/api#5`,
      ...[1, 2, 3, 4].map((n) => `t${t.id}/github:acme/api#${n}`),
      `t${t.id}/+`,
    ]);
    const more = open[0].items.at(-1)!;
    expect(more.type === "task" && more.expanded).toBe(true);
    expect(more.type === "task" && more.more).toBe(4);
    expect(open[0].items.every((i, n) => n === 0 || isChildRow(i))).toBe(true);
    // Counted once however open it is.
    expect(open[0].count).toBe(1);
    expect(moreRowTask(more)).toBe(t.id);
    expect(moreRowTask(open[0].items[1])).toBeNull();

    // Closed again: as before.
    expect(keys(expandRail(sections, new Set()))).toEqual(closed);
  });

  test("at most a few, all show whatever they say", () => {
    const t = task();
    for (const n of [1, 2]) {
      store.addEdge(t.id, EdgeKind.worksOn, read(n, PrState.merged), "agent");
    }
    expect(rail().items).toHaveLength(3);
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
