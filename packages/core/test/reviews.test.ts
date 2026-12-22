import { beforeEach, describe, expect, test } from "bun:test";
import { formatReviews, markReviewsRead, unreadReviews } from "../src/feedback";
import { subjectsBlock } from "../src/lookup";
import { EdgeKind } from "../src/edges";
import { laneOf, Lane, Phase, phaseOf } from "../src/lanes";
import { prsByTask } from "../src/pr";
import { buildRail, childDepth, isChildRow } from "../src/rail";
import {
  feedbackWord,
  reviewNodes,
  ReviewState,
  type ReadReview,
  type ReadThread,
  type ReviewRules,
} from "../src/reviews";
import type { Store } from "../src/store";
import { parseSubject, SubjectType } from "../src/subjects";
import {
  AgentState,
  Kind,
  PrChecks,
  PrMergeable,
  PrQueue,
  PrReview,
  PrState,
} from "../src/types";
import { freshHome } from "./support/helpers";

let store: Store;

beforeEach(() => {
  store = freshHome();
});

const T0 = "2026-12-01T10:00:00Z";
const at = (min: number) =>
  new Date(Date.parse(T0) + min * 60_000).toISOString();

function rv(id: number, extra: Partial<ReadReview> = {}): ReadReview {
  return {
    id,
    state: "COMMENTED",
    body: "Some thoughts.",
    submittedAt: at(id),
    author: "octo",
    bot: false,
    commit: "abc",
    comments: 0,
    ...extra,
  };
}

function th(reviewId: number, resolved = false): ReadThread {
  return { reviewId, resolved, path: "src/a.ts", line: 3, body: "Why?" };
}

const rules = (extra: Partial<ReviewRules> = {}): ReviewRules => ({
  since: T0,
  headAt: null,
  me: new Set(["me"]),
  ignoreBots: new Set(["github-actions"]),
  ...extra,
});

describe("which reviews are nodes", () => {
  test("people's and AI bots' reviews are; the owner's, CI bots', drafts, replies and older ones are not", () => {
    const nodes = reviewNodes(
      [
        rv(1, { author: "octo", state: "CHANGES_REQUESTED" }),
        rv(2, { author: "coderabbitai[bot]", bot: true }),
        rv(3, { author: "github-actions[bot]", bot: true }),
        rv(4, { author: "Me" }),
        rv(5, { state: "PENDING", author: "jane" }),
        // A reply in another review's thread: no body, no thread of its own.
        rv(6, { author: "jane", body: "", comments: 1 }),
        rv(-5, { author: "old" }),
      ],
      [th(1)],
      rules(),
    );
    expect(nodes.map((n) => [n.id, n.meta.author])).toEqual([
      [1, "octo"],
      [2, "coderabbitai[bot]"],
    ]);
    expect(nodes[0].title).toBe("Some thoughts.");
    expect(nodes[0].state).toBe(ReviewState.changes);
  });

  test("a review's title is its body's first line, else its verdict", () => {
    const [a, b] = reviewNodes(
      [
        rv(1, { body: "\n  Needs tests.\nMore." }),
        rv(2, { author: "jane", state: "APPROVED", body: "" }),
      ],
      [],
      rules(),
    );
    expect(a.title).toBe("Needs tests.");
    expect(b.title).toBe("approved");
  });
});

describe("when a review is handled", () => {
  const one = (r: ReadReview, threads: ReadThread[] = [], extra = {}) =>
    reviewNodes([r], threads, rules(extra))[0].meta;

  test("with threads: once every thread is resolved", () => {
    const r = rv(1, { state: "CHANGES_REQUESTED", comments: 2 });
    expect(one(r, [th(1), th(1, true)]).handled).toBe(false);
    expect(one(r, [th(1, true), th(1, true)])).toMatchObject({
      handled: true,
      why: "threads resolved",
    });
    // A push does not answer a thread.
    expect(one(r, [th(1)], { headAt: at(30) }).handled).toBe(false);
  });

  test("with none: an approval at once, changes or a comment once a commit lands after", () => {
    expect(one(rv(1, { state: "APPROVED" })).why).toBe("approved");
    const changes = rv(1, { state: "CHANGES_REQUESTED" });
    expect(one(changes, [], { headAt: at(0) }).handled).toBe(false);
    expect(one(changes, [], { headAt: at(5) }).why).toBe("pushed after");
    expect(one(rv(1), [], { headAt: at(5) }).why).toBe("pushed after");
  });

  test("dismissed, or superseded by the same reviewer's later review", () => {
    expect(one(rv(1, { state: "DISMISSED" })).why).toBe("dismissed");
    const [first, second] = reviewNodes(
      [rv(1, { state: "CHANGES_REQUESTED" }), rv(2, { state: "APPROVED" })],
      [th(1)],
      rules(),
    );
    expect(first.meta.why).toBe("superseded");
    expect(second.meta.why).toBe("approved");
  });
});

test("the most pressing unhandled review names the feedback", () => {
  expect(feedbackWord([ReviewState.approved, ReviewState.changes])).toBe(
    "changes requested",
  );
  expect(feedbackWord([ReviewState.commented, ReviewState.approved])).toBe(
    "review submitted",
  );
  expect(feedbackWord([ReviewState.approved])).toBe("approved, with notes");
  expect(feedbackWord([])).toBeNull();
});

test("a review's key parses back to a review Subject; a link to one is its PR", () => {
  expect(parseSubject("github:Acme/App#4/review/99")).toEqual({
    key: "github:acme/app#4/review/99",
    source: "github",
    type: SubjectType.review,
    url: "https://github.com/Acme/App/pull/4#pullrequestreview-99",
  });
  expect(
    parseSubject("https://github.com/acme/app/pull/4#pullrequestreview-99")
      ?.key,
  ).toBe("github:acme/app#4");
});

describe("a task with a review on its PR", () => {
  const PR = "https://github.com/acme/app/pull/4";
  const KEY = "github:acme/app#4";

  function setup(merge = "blocked", state: PrState = PrState.open) {
    const t = store.createTask({
      title: "Ship it",
      kind: Kind.coding,
      channel: "owner",
    });
    store.addEdge(t.id, EdgeKind.worksOn, PR, "agent");
    store.setPrStatus({
      subject_key: KEY,
      repo: "acme/app",
      number: 4,
      url: PR,
      state,
      checks: PrChecks.pass,
      review: PrReview.changes,
      mergeable: PrMergeable.clean,
      queue: PrQueue.none,
      queue_position: null,
      queue_reason: null,
      fetched_at: at(0),
      error: null,
      merge_state: merge,
    });
    const nodes = reviewNodes(
      [
        rv(1, { state: "CHANGES_REQUESTED", comments: 1 }),
        rv(2, { author: "jane", state: "APPROVED" }),
      ],
      [th(1)],
      rules(),
    );
    store.setPrReviews({ repo: "acme/app", number: 4, key: KEY }, nodes, at(9));
    return store.getTask(t.id)!;
  }

  test("each review is a Subject submitted_for the PR and authored_by its reviewer", () => {
    setup();
    const edges = store.db
      .query(
        "SELECT from_key, kind, to_key FROM edges WHERE from_key LIKE '%/review/%' ORDER BY from_key, kind",
      )
      .all();
    expect(edges).toEqual([
      {
        from_key: "github:acme/app#4/review/1",
        kind: EdgeKind.authoredBy,
        to_key: "github:@octo",
      },
      {
        from_key: "github:acme/app#4/review/1",
        kind: EdgeKind.submittedFor,
        to_key: KEY,
      },
      {
        from_key: "github:acme/app#4/review/2",
        kind: EdgeKind.authoredBy,
        to_key: "github:@jane",
      },
      {
        from_key: "github:acme/app#4/review/2",
        kind: EdgeKind.submittedFor,
        to_key: KEY,
      },
    ]);
    expect(store.reviewNode("github:acme/app#4/review/1")).toMatchObject({
      state: ReviewState.changes,
      pr_key: KEY,
      meta: { author: "octo", handled: false, threads: [{ resolved: false }] },
    });
  });

  test("a read that says nothing new writes nothing", () => {
    setup();
    const before = store.reviewsOfPr(KEY);
    const v = () =>
      (
        store.db
          .query("SELECT v FROM table_versions WHERE name = 'subjects'")
          .get() as { v: number }
      ).v;
    const was = v();
    const again = reviewNodes(
      [
        rv(1, { state: "CHANGES_REQUESTED", comments: 1 }),
        rv(2, { author: "jane", state: "APPROVED" }),
      ],
      [th(1)],
      rules(),
    );
    store.setPrReviews(
      { repo: "acme/app", number: 4, key: KEY },
      again,
      at(20),
    );
    expect(v()).toBe(was);
    expect(store.reviewsOfPr(KEY)).toEqual(before);
  });

  test("puts the task in phase feedback, its lane worded by the review, the review a row under its PR", () => {
    const t = setup();
    const held = prsByTask(store);
    expect(held.feedback.get(t.id)).toBe("changes requested");
    const facts = { hasPendingAction: false, feedback: "changes requested" };
    expect(phaseOf(t, facts)).toBe(Phase.feedback);
    // Newer than the agent's own ready.
    expect(laneOf({ ...t, agent_state: AgentState.ready }, facts)).toBe(
      Lane.feedback,
    );
    const rail = buildRail({
      tasks: [t],
      pendingActions: new Set(),
      lastHeard: new Map(),
      now: new Date(at(60)),
      prs: held.prs,
      prStates: held.states,
      feedback: held.feedback,
    });
    const items = rail.flatMap((s) => s.items);
    expect(items.map((i) => i.key)).toEqual([
      `t${t.id}`,
      `t${t.id}/${KEY}`,
      `t${t.id}/github:acme/app#4/review/1`,
    ]);
    const row = items[2];
    expect(isChildRow(row)).toBe(true);
    expect(childDepth(row)).toBe(2);
    expect(row.type === "task" && row.prReview).toMatchObject({
      author: "octo",
      state: ReviewState.changes,
      open: 1,
      pr: { key: KEY, number: 4 },
    });
    expect(items[0].type === "task" && items[0].lane).toBe(Lane.feedback);
    expect(items[0].type === "task" && items[0].feedback).toBe(
      "changes requested",
    );
    // Counted once: the nested rows are not tasks.
    expect(rail.find((s) => s.items.includes(items[0]))?.count).toBe(1);
  });

  test("its agent reads the reviews in its brief and once in riker-tools feedback", () => {
    const t = setup();
    const brief = subjectsBlock(store, t.id);
    expect(brief).toContain("Reviews waiting on you:");
    expect(brief).toContain(
      "- github:acme/app#4/review/1 @octo changes requested, 1 open threads: Some thoughts.",
    );
    // An approval with no threads is handled: not waiting.
    expect(brief).not.toContain("review/2");
    const unread = unreadReviews(store, t.id);
    expect(unread.map((r) => r.meta.author)).toEqual(["octo", "jane"]);
    const text = formatReviews(unread);
    expect(text).toContain("review by @octo: changes requested");
    expect(text).toContain("- src/a.ts:3: Why?");
    expect(text).toContain("review by @jane: approved (handled: approved)");
    markReviewsRead(store, t.id, unread);
    expect(unreadReviews(store, t.id)).toEqual([]);
  });

  test("a PR GitHub calls ready to merge, or one not open, asks nothing", () => {
    const ready = setup("clean");
    expect(prsByTask(store).feedback.get(ready.id)).toBeUndefined();
    store = freshHome();
    const merged = setup("unknown", PrState.merged);
    expect(prsByTask(store).feedback.get(merged.id)).toBeUndefined();
  });
});
