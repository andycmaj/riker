import { beforeEach, describe, expect, test } from "bun:test";
import { linkPr } from "@riker/core/feedback";
import { prChip, prLine, prQueueWord } from "@riker/core/pr";
import type { Store } from "@riker/core/store";
import { LANE_META, type Tone } from "@riker/core/lanes";
import { Kind, type PrStatusRow } from "@riker/core/types";
import { freshHome, prStatusOf } from "@riker/core/test/support/helpers";
import { GithubGate, type GhRemaining } from "../src/gate";
import {
  PR_BATCH,
  PR_PARALLEL,
  prBatchQuery,
  prPeople,
  readPrBatch,
  readPrView,
  refreshPrStatus,
  refreshPrStatuses,
  type GhPrView,
  type PrFetch,
} from "../src/pr-status";

let store: Store;

beforeEach(() => {
  store = freshHome();
});

function issueTask(threadKey = "github:acme/ledger#214") {
  return store.createTask({
    title: "Export drops transfers",
    kind: Kind.coding,
    channel: "github",
    repo: "acme/ledger",
    threadKey,
    url: "https://github.com/acme/ledger/issues/214",
  });
}

const view = (v: GhPrView) => readPrView(v);

describe("reading gh pr view", () => {
  test("states, reviews and mergeability", () => {
    expect(view({ state: "OPEN", isDraft: true })).toMatchObject({
      state: "draft",
    });
    expect(view({ state: "MERGED", isDraft: false })).toMatchObject({
      state: "merged",
    });
    expect(
      view({ state: "OPEN", reviewDecision: "CHANGES_REQUESTED" }),
    ).toMatchObject({
      review: "changes",
    });
    expect(view({ state: "OPEN", mergeable: "CONFLICTING" })).toMatchObject({
      mergeable: "conflict",
    });
    expect(view({ state: "OPEN", reviewDecision: "" })).toMatchObject({
      review: "none",
    });
  });

  test("the head's oid, which a push changes", () => {
    expect(view({ state: "OPEN", headRefOid: "abc123" })).toMatchObject({
      head_oid: "abc123",
    });
    expect(view({ state: "OPEN" }).head_oid).toBeNull();
  });

  test("checks roll up: any failure fails, anything unfinished pends", () => {
    const run = (status: string, conclusion: string | null) => ({
      __typename: "CheckRun",
      status,
      conclusion,
    });
    expect(view({ statusCheckRollup: [] }).checks).toBe("none");
    expect(
      view({
        statusCheckRollup: [
          run("COMPLETED", "SUCCESS"),
          run("COMPLETED", "SKIPPED"),
        ],
      }).checks,
    ).toBe("pass");
    expect(
      view({
        statusCheckRollup: [
          run("COMPLETED", "SUCCESS"),
          run("IN_PROGRESS", null),
        ],
      }).checks,
    ).toBe("pending");
    expect(
      view({
        statusCheckRollup: [
          run("IN_PROGRESS", null),
          run("COMPLETED", "FAILURE"),
        ],
      }).checks,
    ).toBe("fail");
    expect(
      view({
        statusCheckRollup: [{ __typename: "StatusContext", state: "PENDING" }],
      }).checks,
    ).toBe("pending");
    expect(
      view({
        statusCheckRollup: [{ __typename: "StatusContext", state: "ERROR" }],
      }).checks,
    ).toBe("fail");
  });
});

// A PrFetch from a function per PR, the way a test thinks about it.
function byUrl(
  view: (url: string) => Promise<GhPrView>,
  budget: GhRemaining | null = null,
  calls: string[][] = [],
): PrFetch {
  return async (prs) => {
    calls.push(prs.map((p) => p.url));
    const views = new Map<string, GhPrView | Error>();
    for (const pr of prs) {
      try {
        views.set(pr.url, await view(pr.url));
      } catch (err) {
        views.set(pr.url, err as Error);
      }
    }
    return { views, budget };
  };
}

function prTask(n: number) {
  const t = issueTask(`github:acme/ledger#${1000 + n}`);
  linkPr(store, t.id, `https://github.com/acme/ledger/pull/${n}`);
  return t;
}

describe("refreshing", () => {
  test("stores what gh said, and only tasks with a PR ask", async () => {
    const t = issueTask();
    issueTask("github:acme/ledger#300");
    linkPr(store, t.id, "https://github.com/acme/ledger/pull/230");
    const asked: string[] = [];
    const r = await refreshPrStatuses(store, {
      fetch: byUrl(async (url) => {
        asked.push(url);
        return {
          state: "OPEN",
          reviewDecision: "APPROVED",
          statusCheckRollup: [],
        };
      }),
    });
    expect(r).toMatchObject({ asked: 1, ok: 1, failed: 0 });
    expect(asked).toEqual(["https://github.com/acme/ledger/pull/230"]);
    expect(prStatusOf(store, t.id)).toMatchObject({
      number: 230,
      state: "open",
      review: "approved",
      checks: "none",
      error: null,
    });
  });

  test("reads every PR a task works on, each into its own row, once", async () => {
    const t = issueTask();
    linkPr(store, t.id, "https://github.com/acme/ledger/pull/230");
    linkPr(store, t.id, "https://github.com/acme/api/pull/7");
    const asked: string[] = [];
    const r = await refreshPrStatuses(store, {
      fetch: byUrl(async (url) => {
        asked.push(url);
        return {
          state: url.endsWith("/7") ? "MERGED" : "OPEN",
          statusCheckRollup: [],
        };
      }),
    });
    expect(r).toMatchObject({ asked: 2, ok: 2, failed: 0 });
    expect(asked.sort()).toEqual([
      "https://github.com/acme/api/pull/7",
      "https://github.com/acme/ledger/pull/230",
    ]);
    expect(store.prStatus("github:acme/ledger#230")?.state).toBe("open");
    expect(store.prStatus("github:acme/api#7")?.state).toBe("merged");
    // A merged PR is not read again.
    asked.length = 0;
    await refreshPrStatuses(store, {
      fetch: byUrl(async (url) => {
        asked.push(url);
        return { state: "OPEN", statusCheckRollup: [] };
      }),
    });
    expect(asked).toEqual(["https://github.com/acme/ledger/pull/230"]);
  });

  test("keeps the branch a PR merges into, and a failed read keeps the last one", async () => {
    const t = issueTask();
    linkPr(store, t.id, "https://github.com/acme/ledger/pull/230");
    await refreshPrStatuses(store, {
      fetch: byUrl(async () => ({
        state: "OPEN",
        baseRefName: "stack-2-parser",
        statusCheckRollup: [],
      })),
    });
    expect(prStatusOf(store, t.id)?.base).toBe("stack-2-parser");
    await refreshPrStatuses(store, {
      fetch: byUrl(async () => {
        throw new Error("HTTP 502");
      }),
    });
    expect(prStatusOf(store, t.id)).toMatchObject({
      base: "stack-2-parser",
      error: "HTTP 502",
    });
  });

  test("a merged PR is not asked again; a failing one keeps being asked", async () => {
    const t = issueTask();
    linkPr(store, t.id, "https://github.com/acme/ledger/pull/230");
    await refreshPrStatus(
      store,
      store.getTask(t.id)!,
      byUrl(async () => ({ state: "MERGED" })),
    );
    let asked = 0;
    await refreshPrStatuses(store, {
      fetch: byUrl(async () => {
        asked++;
        return { state: "MERGED" };
      }),
    });
    expect(asked).toBe(0);
  });

  test("an unchanged read does not wake the TUI", async () => {
    const t = issueTask();
    linkPr(store, t.id, "https://github.com/acme/ledger/pull/230");
    const same = byUrl(async () => ({ state: "OPEN" }));
    await refreshPrStatus(store, store.getTask(t.id)!, same);
    let woke = 0;
    const off = store.onChange(() => woke++);
    await refreshPrStatus(store, store.getTask(t.id)!, same);
    expect(woke).toBe(0);
    await refreshPrStatus(
      store,
      store.getTask(t.id)!,
      byUrl(async () => ({ state: "CLOSED" })),
    );
    expect(woke).toBe(1);
    off();
  });

  test("a gh failure on one PR does not stop the rest", async () => {
    const a = prTask(1);
    const b = prTask(2);
    const r = await refreshPrStatuses(store, {
      fetch: byUrl(async (url) => {
        if (url.endsWith("/1")) {
          throw new Error("no auth");
        }
        return { state: "OPEN" };
      }),
    });
    expect(r).toMatchObject({ ok: 1, failed: 1, error: "no auth" });
    expect(prStatusOf(store, b.id)?.number).toBe(2);
    expect(prStatusOf(store, a.id)).toBeNull();
  });

  test("a batch per call, not one call each, a wave of them at once", async () => {
    const n = PR_BATCH * 2 + 5;
    for (let i = 1; i <= n; i++) {
      prTask(i);
    }
    const calls: string[][] = [];
    let inFlight = 0;
    let most = 0;
    const read = byUrl(async () => ({ state: "OPEN" }), null, calls);
    const r = await refreshPrStatuses(store, {
      fetch: async (prs) => {
        inFlight++;
        most = Math.max(most, inFlight);
        await Promise.resolve();
        const got = await read(prs);
        inFlight--;
        return got;
      },
    });
    expect(r.ok).toBe(n);
    expect(calls.map((c) => c.length)).toEqual([PR_BATCH, PR_BATCH, 5]);
    expect(most).toBe(Math.min(3, PR_PARALLEL));
  });

  test("a failed read says so, and marks the old read stale", async () => {
    const t = prTask(7);
    await refreshPrStatuses(store, {
      fetch: byUrl(async () => ({ state: "OPEN", reviewDecision: "APPROVED" })),
    });
    expect(prChip(prStatusOf(store, t.id)!).text).toBe("#7 ✓ approved");
    const r = await refreshPrStatuses(store, {
      fetch: async () => {
        throw new Error(
          "HTTP 502: Bad Gateway (https://api.github.com/graphql)",
        );
      },
    });
    expect(r).toMatchObject({ asked: 1, ok: 0, failed: 1, limited: null });
    expect(r.error).toContain("502");
    const row = prStatusOf(store, t.id)!;
    expect(row.review).toBe("approved");
    expect(row.error).toContain("502");
    expect(prChip(row)).toEqual({
      text: "#7 ✓ approved · stale",
      tone: "muted",
    });
    expect(prLine(row)).toContain("stale, last read failed: HTTP 502");
    await refreshPrStatuses(store, {
      fetch: byUrl(async () => ({ state: "OPEN" })),
    });
    expect(prStatusOf(store, t.id)!.error).toBeNull();
  });

  test("a rate limit stops the round: no more calls after its wave", async () => {
    const n = PR_BATCH * PR_PARALLEL * 2;
    for (let i = 1; i <= n; i++) {
      prTask(i);
    }
    let calls = 0;
    const r = await refreshPrStatuses(store, {
      fetch: async () => {
        calls++;
        throw new Error(
          "GraphQL: API rate limit already exceeded for user ID 1.",
        );
      },
    });
    expect(calls).toBe(PR_PARALLEL);
    expect(r.limited).toContain("rate limit");
    expect(r).toMatchObject({ asked: 0, failed: 0, skipped: n });
  });

  test("under the reserve, the round leaves the rest for later", async () => {
    const wave = PR_BATCH * PR_PARALLEL;
    for (let n = 1; n <= wave + 5; n++) {
      prTask(n);
    }
    const calls: string[][] = [];
    const budget = { remaining: 40, resetAt: "2026-11-16T18:00:00Z" };
    const r = await refreshPrStatuses(store, {
      fetch: byUrl(async () => ({ state: "OPEN" }), budget, calls),
      reserve: 100,
    });
    expect(calls).toHaveLength(PR_PARALLEL);
    expect(r).toMatchObject({ ok: wave, skipped: 5, budget });
  });

  test("a PR that keeps failing backs off on its own", async () => {
    prTask(1);
    prTask(2);
    let t = 0;
    const gate = new GithubGate(() => 60_000, {
      now: () => t,
      random: () => 1,
    });
    const asked: string[] = [];
    const fetch = byUrl(async (url) => {
      asked.push(url);
      if (url.endsWith("/1")) {
        throw new Error("Could not resolve to a PullRequest");
      }
      return { state: "OPEN" };
    });
    await refreshPrStatuses(store, { fetch, gate });
    asked.length = 0;
    const r = await refreshPrStatuses(store, { fetch, gate });
    expect(asked).toEqual(["https://github.com/acme/ledger/pull/2"]);
    expect(r.skipped).toBe(1);
    t += 2 * 60_000 + 1;
    asked.length = 0;
    await refreshPrStatuses(store, { fetch, gate });
    expect(asked).toHaveLength(2);
  });
});

describe("the people a PR read names", () => {
  test("who opened it, who reviewed it once each, and whom it asks, users and teams apart", () => {
    expect(
      prPeople({
        author: { login: "erin" },
        latestReviews: {
          nodes: [
            { author: { login: "sam" } },
            { author: { login: "sam" } },
            null,
          ],
        },
        reviewRequests: {
          nodes: [
            { requestedReviewer: { __typename: "User", login: "me" } },
            {
              requestedReviewer: {
                __typename: "Team",
                combinedSlug: "acme/payments",
              },
            },
            { requestedReviewer: { __typename: "Mannequin" } },
          ],
        },
      }),
    ).toEqual({
      author: "erin",
      reviewers: ["sam"],
      requestedUsers: ["me"],
      requestedTeams: ["acme/payments"],
    });
  });
});

describe("one GraphQL query for a batch", () => {
  const refs = [
    {
      repo: "acme/ledger",
      number: 1,
      url: "https://github.com/acme/ledger/pull/1",
    },
    { repo: "acme/web", number: 9, url: "https://github.com/acme/web/pull/9" },
  ];

  test("an alias per PR, and the budget asked for free", () => {
    const q = prBatchQuery(refs);
    expect(q).toContain(
      'p0: repository(owner: "acme", name: "ledger") { pullRequest(number: 1)',
    );
    expect(q).toContain(
      'p1: repository(owner: "acme", name: "web") { pullRequest(number: 9)',
    );
    expect(q).toContain("rateLimit { remaining resetAt }");
    expect(q).toContain("baseRefName");
  });

  test("reads each PR, and names the one GitHub could not find", () => {
    const batch = readPrBatch(refs, {
      data: {
        rateLimit: { remaining: 4800, resetAt: "2026-11-16T18:00:00Z" },
        p0: {
          pullRequest: {
            state: "OPEN",
            reviewDecision: "APPROVED",
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      contexts: {
                        nodes: [
                          {
                            __typename: "CheckRun",
                            status: "COMPLETED",
                            conclusion: "FAILURE",
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
        p1: { pullRequest: null },
      },
      errors: [
        {
          message: "Could not resolve to a PullRequest",
          path: ["p1", "pullRequest"],
        },
      ],
    });
    expect(batch.budget?.remaining).toBe(4800);
    expect(readPrView(batch.views.get(refs[0].url) as GhPrView)).toMatchObject({
      review: "approved",
      checks: "fail",
    });
    expect((batch.views.get(refs[1].url) as Error).message).toBe(
      "Could not resolve to a PullRequest",
    );
  });

  test("an answer with no data is the whole call failing", () => {
    expect(() =>
      readPrBatch(refs, {
        data: null,
        errors: [{ message: "API rate limit already exceeded for user ID 1." }],
      }),
    ).toThrow("rate limit");
  });
});

describe("the merge status ladder, from GitHub's answer", () => {
  const ref = {
    repo: "acme/ledger",
    number: 219,
    url: "https://github.com/acme/ledger/pull/219",
  };
  const check = (conclusion: string | null, status = "COMPLETED") => ({
    __typename: "CheckRun",
    status,
    conclusion,
  });
  const node = (
    patch: Record<string, unknown>,
    checks = [check("SUCCESS")],
    committedDate = "2026-11-18T10:00:00Z",
  ) => ({
    state: "OPEN",
    isDraft: false,
    reviewDecision: "REVIEW_REQUIRED",
    mergeable: "MERGEABLE",
    isInMergeQueue: false,
    mergeQueueEntry: null,
    timelineItems: { nodes: [] },
    commits: {
      nodes: [
        {
          commit: {
            committedDate,
            statusCheckRollup: { contexts: { nodes: checks } },
          },
        },
      ],
    },
    ...patch,
  });
  const removed = (createdAt: string, reason: string | null) => ({
    timelineItems: {
      nodes: [{ __typename: "RemovedFromMergeQueueEvent", createdAt, reason }],
    },
  });
  const read = (pr: Record<string, unknown>): PrStatusRow => {
    const batch = readPrBatch([ref], { data: { p0: { pullRequest: pr } } });
    return {
      subject_key: `github:${ref.repo}#${ref.number}`,
      ...ref,
      ...readPrView(batch.views.get(ref.url) as GhPrView),
      fetched_at: "",
      error: null,
    };
  };

  const ladder: [
    string,
    Record<string, unknown>,
    string,
    Tone,
    ReturnType<typeof check>[]?,
  ][] = [
    ["draft", { isDraft: true, reviewDecision: null }, "#219 draft", "muted"],
    ["in review", {}, "#219 ● in review", LANE_META.review.tone],
    [
      "changes requested",
      { reviewDecision: "CHANGES_REQUESTED" },
      "#219 ✗ changes",
      "error",
    ],
    ["approved", { reviewDecision: "APPROVED" }, "#219 ✓ approved", "success"],
    [
      "checks failing",
      { reviewDecision: "APPROVED" },
      "#219 ✗ ci",
      "error",
      [check("FAILURE")],
    ],
    [
      "checks pending",
      { reviewDecision: "APPROVED" },
      "#219 ● ci",
      "warning",
      [check(null, "IN_PROGRESS")],
    ],
    [
      "in the merge queue, with its place",
      {
        reviewDecision: "APPROVED",
        isInMergeQueue: true,
        mergeQueueEntry: { position: 3, state: "AWAITING_CHECKS" },
      },
      "#219 ↠ MQ 3",
      "info",
    ],
    [
      "in the merge queue, no place given",
      { reviewDecision: "APPROVED", isInMergeQueue: true },
      "#219 ↠ MQ",
      "info",
    ],
    [
      "in the merge queue but unmergeable",
      {
        reviewDecision: "APPROVED",
        isInMergeQueue: true,
        mergeQueueEntry: { position: 1, state: "UNMERGEABLE" },
      },
      "#219 ✗ MQ",
      "error",
    ],
    [
      "put out of the queue since its last commit",
      {
        reviewDecision: "APPROVED",
        ...removed("2026-11-18T11:00:00Z", "Failed status checks"),
      },
      "#219 ✗ out of MQ",
      "error",
    ],
    [
      "put out of the queue, then pushed to",
      {
        reviewDecision: "APPROVED",
        ...removed("2026-11-18T09:00:00Z", "Merge conflict"),
      },
      "#219 ✓ approved",
      "success",
    ],
    [
      "merged",
      {
        state: "MERGED",
        reviewDecision: "APPROVED",
        ...removed("2026-11-18T11:00:00Z", null),
      },
      "#219 merged",
      "accent",
    ],
    [
      "closed without merging",
      { state: "CLOSED", ...removed("2026-11-18T11:00:00Z", null) },
      "#219 ✗ closed",
      "muted",
    ],
  ];

  for (const [name, patch, text, tone, checks] of ladder) {
    test(name, () => {
      expect(prChip(read(node(patch, checks)))).toEqual({ text, tone });
    });
  }

  test("the queue's fields are asked for in the same query", () => {
    const q = prBatchQuery([ref]);
    expect(q).toContain("isInMergeQueue mergeQueueEntry { position state }");
    expect(q).toContain("REMOVED_FROM_MERGE_QUEUE_EVENT");
    expect(q).toContain("committedDate");
    expect(q.match(/query \{/g)).toHaveLength(1);
  });

  test("the queue is a phase of review: the lane and header say it", () => {
    const queued = read(
      node({
        isInMergeQueue: true,
        mergeQueueEntry: { position: 2, state: "QUEUED" },
      }),
    );
    expect(queued).toMatchObject({ queue: "queued", queue_position: 2 });
    expect(prQueueWord(queued)).toBe("in merge queue");
    expect(prLine(queued)).toBe(
      "PR acme/ledger#219 · open · in merge queue, position 2 · checks pass · review required",
    );
    const out = read(node(removed("2026-11-18T11:00:00Z", "Merge conflict")));
    expect(out).toMatchObject({
      queue: "removed",
      queue_reason: "Merge conflict",
    });
    expect(prQueueWord(out)).toBe("out of merge queue");
    expect(prLine(out)).toContain("removed from merge queue: merge conflict");
    const merged = read(node({ state: "MERGED", isInMergeQueue: false }));
    expect(merged.queue).toBe("none");
    expect(prQueueWord(merged)).toBeNull();
    expect(prQueueWord(read(node({})))).toBeNull();
  });

  test("a queued PR is stored, and leaving the queue is a change", async () => {
    const t = prTask(219);
    const fetch = (pr: Record<string, unknown>): PrFetch =>
      byUrl(async () => {
        const batch = readPrBatch([ref], { data: { p0: { pullRequest: pr } } });
        return batch.views.get(ref.url) as GhPrView;
      });
    await refreshPrStatuses(store, {
      fetch: fetch(
        node({
          isInMergeQueue: true,
          mergeQueueEntry: { position: 1, state: "MERGEABLE" },
        }),
      ),
    });
    expect(prStatusOf(store, t.id)).toMatchObject({
      queue: "queued",
      queue_position: 1,
    });
    let woke = 0;
    const off = store.onChange(() => woke++);
    await refreshPrStatuses(store, {
      fetch: fetch(
        node(removed("2026-11-18T11:00:00Z", "Failed status checks")),
      ),
    });
    off();
    expect(woke).toBe(1);
    expect(prStatusOf(store, t.id)).toMatchObject({
      queue: "removed",
      queue_position: null,
      queue_reason: "Failed status checks",
    });
  });
});

describe("reviews on the owner's PRs", () => {
  const PR = "https://github.com/acme/ledger/pull/230";
  const KEY = "github:acme/ledger#230";
  const T0 = "2026-12-01T10:00:00Z";

  // A PR whose last reviews and threads are `reviews` and `threads`.
  const answer =
    (
      reviews: NonNullable<GhPrView["reviews"]>["nodes"],
      threads: NonNullable<GhPrView["reviewThreads"]>["nodes"] = [],
      merge = "BLOCKED",
    ): PrFetch =>
    async (prs) => ({
      views: new Map(
        prs.map((p) => [
          p.url,
          {
            state: "OPEN",
            mergeStateStatus: merge,
            headCommittedAt: T0,
            reviews: { nodes: reviews },
            reviewThreads: { nodes: threads },
          },
        ]),
      ),
      budget: null,
    });

  const review = (id: number, login: string, extra = {}) => ({
    databaseId: id,
    state: "CHANGES_REQUESTED",
    body: "Please add a test.",
    submittedAt: `2026-12-02T10:0${id}:00Z`,
    author: { __typename: "User", login },
    commit: { oid: "abc" },
    comments: { totalCount: 1 },
    ...extra,
  });

  const thread = (reviewId: number, resolved = false) => ({
    isResolved: resolved,
    comments: {
      nodes: [
        {
          path: "src/export.ts",
          line: 12,
          body: "Missing a case.",
          pullRequestReview: { databaseId: reviewId },
        },
      ],
    },
  });

  function workTask() {
    const t = issueTask();
    linkPr(store, t.id, PR);
    return t;
  }

  const watch = {
    me: new Set(["me"]),
    ignoreBots: new Set(["github-actions"]),
  };

  test("the first read only marks where a PR's reviews start; later ones make nodes", async () => {
    workTask();
    const fetch = answer([review(1, "octo")], [thread(1)]);
    await refreshPrStatuses(store, { fetch, watch });
    expect(store.reviewsSince(KEY)).not.toBeNull();
    expect(store.reviewsOfPr(KEY)).toEqual([]);
    // Watched from long ago: the review is newer, so it is a node now.
    store.setReviewsSince(KEY, T0);
    await refreshPrStatuses(store, { fetch, watch });
    expect(store.reviewsOfPr(KEY)).toMatchObject([
      {
        key: `${KEY}/review/1`,
        state: "changes",
        title: "Please add a test.",
        meta: {
          author: "octo",
          handled: false,
          threads: [{ path: "src/export.ts", line: 12, resolved: false }],
        },
      },
    ]);
    expect(store.prStatus(KEY)?.merge_state).toBe("blocked");
  });

  test("a resolved thread handles its review on the next read", async () => {
    workTask();
    store.setReviewsSince(KEY, T0);
    await refreshPrStatuses(store, {
      fetch: answer([review(1, "octo")], [thread(1)]),
      watch,
    });
    await refreshPrStatuses(store, {
      fetch: answer([review(1, "octo")], [thread(1, true)]),
      watch,
    });
    expect(store.reviewsOfPr(KEY)[0].meta).toMatchObject({
      handled: true,
      why: "threads resolved",
    });
  });

  test("the owner's and CI bots' reviews make none; a PR it only reviews is not watched", async () => {
    workTask();
    store.setReviewsSince(KEY, T0);
    await refreshPrStatuses(store, {
      fetch: answer([
        review(1, "me"),
        review(2, "github-actions", {
          author: { __typename: "Bot", login: "github-actions" },
        }),
        review(3, "copilot-pull-request-reviewer", {
          author: { __typename: "Bot", login: "copilot-pull-request-reviewer" },
        }),
      ]),
      watch,
    });
    expect(store.reviewsOfPr(KEY).map((r) => r.meta.author)).toEqual([
      "copilot-pull-request-reviewer",
    ]);

    const other = "https://github.com/acme/ledger/pull/231";
    const asked = store.createTask({
      title: "Review it",
      kind: Kind.coding,
      channel: "github",
    });
    store.addEdge(asked.id, "reviews", other, "triage");
    store.setReviewsSince("github:acme/ledger#231", T0);
    await refreshPrStatus(
      store,
      asked,
      answer([review(4, "octo")]),
      undefined,
      watch,
    );
    expect(store.reviewsOfPr("github:acme/ledger#231")).toEqual([]);
  });

  const said = (id: number, login: string, extra = {}) => ({
    databaseId: id,
    body: `comment ${id}`,
    url: `${PR}#issuecomment-${id}`,
    createdAt: `2026-12-02T10:0${id}:00Z`,
    author: { __typename: "User", login },
    authorAssociation: "MEMBER",
    ...extra,
  });

  test("comments and thread replies are kept once, from the PR's second read on", async () => {
    workTask();
    const fetch: PrFetch = async (prs) => ({
      views: new Map(
        prs.map((p) => [
          p.url,
          {
            state: "OPEN",
            author: { login: "Teammate" },
            comments: {
              nodes: [
                said(1, "octo"),
                said(2, "me"),
                said(3, "teammate"),
                said(4, "github-actions", {
                  author: { __typename: "Bot", login: "github-actions" },
                }),
                said(5, "passerby", { authorAssociation: "NONE" }),
              ],
            },
            reviewThreads: {
              nodes: [
                {
                  isResolved: false,
                  comments: {
                    nodes: [
                      { ...said(6, "octo"), path: "src/a.ts", line: 9 },
                      said(7, "octo"),
                    ],
                  },
                },
              ],
            },
          },
        ]),
      ),
      budget: null,
    });
    await refreshPrStatuses(store, { fetch, watch });
    expect(store.unsettledComments()).toEqual([]);
    store.setCommentsSince(KEY, T0);
    await refreshPrStatuses(store, { fetch, watch });
    await refreshPrStatuses(store, { fetch, watch });
    expect(
      store
        .unsettledComments()
        .map((c) => [c.key, c.author, c.trusted, c.path, c.line]),
    ).toEqual([
      [`${KEY}/comment/1`, "octo", 1, null, null],
      [`${KEY}/comment/5`, "passerby", 0, null, null],
      [`${KEY}/reply/7`, "octo", 1, "src/a.ts", 9],
    ]);
  });
});
