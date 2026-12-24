// What GitHub says about each PR an open task holds, read on the GitHub
// clock into pr_status by the PR's Subject, 25 PRs to one GraphQL query.
// The rail's words for it are core's (core/pr.ts).

import { writePrPeople, type PrPeople } from "@riker/core/identities";
import { errorMessage, type Logger } from "@riker/core/log";
import { prKey, reviewedPr, taskPr, taskPrs, type PrRef } from "@riker/core/pr";
import { myIdentities } from "@riker/core/people";
import {
  REVIEW_BOTS_IGNORED,
  reviewNodes,
  type ReadReview,
  type ReadThread,
} from "@riker/core/reviews";
import type { Store } from "@riker/core/store";
import type { GithubClient } from "./client";
import {
  PrChecks,
  PrMergeable,
  PrQueue,
  PrReview,
  PrState,
  TaskStatus,
  type PrCommentRow,
  type PrStatusRow,
  type TaskRow,
} from "@riker/core/types";
import {
  troubleOf,
  GhTrouble,
  GRAPHQL_RESERVE,
  type GhRemaining,
  type GithubGate,
} from "./gate";

// A PR as GitHub's GraphQL describes it, statusCheckRollup flattened to
// its contexts (what `gh pr view --json` calls it), and its last merge
// queue event and head commit's date flattened beside it.
export interface GhPrView {
  state?: string;
  // The branch it merges into: another PR's when it is stacked.
  baseRefName?: string | null;
  isDraft?: boolean;
  reviewDecision?: string | null;
  mergeable?: string;
  isInMergeQueue?: boolean;
  // GitHub's MergeQueueEntryState: QUEUED, AWAITING_CHECKS, MERGEABLE,
  // UNMERGEABLE, LOCKED.
  mergeQueueEntry?: { position?: number; state?: string } | null;
  lastQueueEvent?: GhQueueEvent | null;
  headCommittedAt?: string | null;
  headRefOid?: string | null;
  // Who opened it, who has reviewed it, and whom it asks now.
  author?: { login?: string } | null;
  latestReviews?: { nodes?: ({ author?: { login?: string } | null } | null)[] };
  reviewRequests?: {
    nodes?: ({
      requestedReviewer?: {
        __typename?: string;
        login?: string;
        combinedSlug?: string;
      } | null;
    } | null)[];
  };
  statusCheckRollup?: {
    __typename?: string;
    status?: string;
    conclusion?: string | null;
    state?: string;
  }[];
  // GitHub's word for whether it can merge now: CLEAN is ready.
  mergeStateStatus?: string | null;
  // Its last reviews, and its inline threads with the review each opened.
  reviews?: { nodes?: (GqlReview | null)[] } | null;
  reviewThreads?: { nodes?: (GqlThread | null)[] } | null;
  // The last comments in its conversation.
  comments?: { nodes?: (GqlComment | null)[] } | null;
}

export interface GqlReview {
  databaseId?: number;
  state?: string;
  body?: string;
  submittedAt?: string | null;
  author?: { __typename?: string; login?: string } | null;
  authorAssociation?: string;
  commit?: { oid?: string } | null;
  comments?: { totalCount?: number };
}

export interface GqlComment {
  databaseId?: number;
  body?: string;
  url?: string;
  createdAt?: string;
  author?: { __typename?: string; login?: string } | null;
  // OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE, ...
  authorAssociation?: string;
}

export interface GqlThread {
  isResolved?: boolean;
  // The first is the one that opened it, the rest its replies.
  comments?: {
    nodes?: (
      | (GqlComment & {
          path?: string | null;
          line?: number | null;
          originalLine?: number | null;
          pullRequestReview?: { databaseId?: number } | null;
        })
      | null
    )[];
  };
}

export interface GhQueueEvent {
  __typename?: string;
  createdAt?: string;
  reason?: string | null;
}

const FAILED = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "ERROR",
]);

function rollup(checks: GhPrView["statusCheckRollup"]): PrChecks {
  if (!checks?.length) {
    return PrChecks.none;
  }
  let pending = false;
  for (const c of checks) {
    // A check run has status + conclusion; a commit status has state.
    const verdict = c.conclusion ?? c.state ?? "";
    if (FAILED.has(verdict)) {
      return PrChecks.fail;
    }
    const done =
      c.__typename === "StatusContext"
        ? c.state !== "PENDING" && c.state !== "EXPECTED"
        : c.status === "COMPLETED";
    if (!done) {
      pending = true;
    }
  }
  return pending ? PrChecks.pending : PrChecks.pass;
}

type QueueFields = Pick<
  PrStatusRow,
  "queue" | "queue_position" | "queue_reason"
>;

const NOT_QUEUED: QueueFields = {
  queue: PrQueue.none,
  queue_position: null,
  queue_reason: null,
};

// In the queue is what its entry says. Out of it, a removal is news only
// until the next commit: a push after it is the owner's answer to it, and
// the PR is back to its checks and reviews.
function readQueue(view: GhPrView): QueueFields {
  const entry = view.mergeQueueEntry;
  if (entry || view.isInMergeQueue) {
    return {
      queue: entry?.state === "UNMERGEABLE" ? PrQueue.failing : PrQueue.queued,
      queue_position: entry?.position ?? null,
      queue_reason: null,
    };
  }
  const last = view.lastQueueEvent;
  if (last?.__typename !== "RemovedFromMergeQueueEvent") {
    return NOT_QUEUED;
  }
  const at = Date.parse(last.createdAt ?? "");
  const pushed = Date.parse(view.headCommittedAt ?? "");
  if (Number.isFinite(at) && Number.isFinite(pushed) && pushed > at) {
    return NOT_QUEUED;
  }
  return {
    queue: PrQueue.removed,
    queue_position: null,
    queue_reason: last.reason?.trim() || null,
  };
}

export function readPrView(
  view: GhPrView,
): Pick<
  PrStatusRow,
  | "state"
  | "checks"
  | "review"
  | "mergeable"
  | "base"
  | "merge_state"
  | "head_oid"
  | keyof QueueFields
> {
  const state =
    view.state === "MERGED"
      ? PrState.merged
      : view.state === "CLOSED"
        ? PrState.closed
        : view.isDraft
          ? PrState.draft
          : PrState.open;
  const review =
    view.reviewDecision === "APPROVED"
      ? PrReview.approved
      : view.reviewDecision === "CHANGES_REQUESTED"
        ? PrReview.changes
        : view.reviewDecision === "REVIEW_REQUIRED"
          ? PrReview.required
          : PrReview.none;
  const mergeable =
    view.mergeable === "MERGEABLE"
      ? PrMergeable.clean
      : view.mergeable === "CONFLICTING"
        ? PrMergeable.conflict
        : PrMergeable.unknown;
  const open = state === PrState.open || state === PrState.draft;
  return {
    state,
    checks: rollup(view.statusCheckRollup),
    review,
    mergeable,
    base: view.baseRefName || null,
    merge_state: view.mergeStateStatus?.toLowerCase() ?? null,
    head_oid: view.headRefOid ?? null,
    ...(open ? readQueue(view) : NOT_QUEUED),
  };
}

// What one call for several PRs came back with: each PR's view or why it
// could not be read, and what is left of the GraphQL budget. A fetch that
// throws failed as a whole (a rate limit, a 502, a dropped connection).
export interface PrBatch {
  views: Map<string, GhPrView | Error>;
  budget: GhRemaining | null;
}

export type PrFetch = (prs: PrRef[]) => Promise<PrBatch>;

// One GraphQL query reads a batch, where `gh pr view` costs a call per PR.
// The merge queue rides in the same query: its entry is a field, and its
// last event one more node per PR. The last reviews and inline threads
// (each thread's first comment, to say which review opened it) are what a
// batch costs: 9 points for 25 PRs (GitHub's dry run), 1 without them.
// They are also what makes a batch slow: 25 busy PRs took 6-9s and 340KB
// (measured 2026-12-10), at GitHub's 10s GraphQL timeout, and past it the
// whole batch fails as one (an empty answer). Ten take about 3.5s, and a
// few batches go at once so a round costs one batch's wait, not their sum.
export const PR_BATCH = 10;
export const PR_PARALLEL = 4;

const PR_FRAGMENT = `fragment pr on PullRequest {
  state isDraft reviewDecision mergeable mergeStateStatus baseRefName headRefOid
  author { login }
  latestReviews(first: 20) { nodes { author { login } } }
  reviewRequests(first: 20) { nodes { requestedReviewer {
    __typename
    ... on User { login }
    ... on Team { combinedSlug }
  } } }
  reviews(last: 10, states: [APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED]) { nodes {
    databaseId state body submittedAt
    author { __typename login } authorAssociation commit { oid } comments { totalCount }
  } }
  reviewThreads(last: 30) { nodes {
    isResolved
    comments(first: 30) { nodes {
      databaseId path line originalLine body url createdAt
      author { __typename login } authorAssociation pullRequestReview { databaseId }
    } }
  } }
  comments(last: 20) { nodes {
    databaseId body url createdAt author { __typename login } authorAssociation
  } }
  isInMergeQueue mergeQueueEntry { position state }
  timelineItems(last: 1, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) { nodes {
    __typename
    ... on AddedToMergeQueueEvent { createdAt }
    ... on RemovedFromMergeQueueEvent { createdAt reason }
  } }
  commits(last: 1) { nodes { commit { committedDate statusCheckRollup { contexts(first: 100) { nodes {
    __typename
    ... on CheckRun { status conclusion }
    ... on StatusContext { state }
  } } } } } }
}`;

export function prBatchQuery(prs: PrRef[]): string {
  const fields = prs.map((p, i) => {
    const [owner, name] = p.repo.split("/");
    return `p${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${p.number}) { ...pr } }`;
  });
  return `query {\n  rateLimit { remaining resetAt }\n  ${fields.join("\n  ")}\n}\n${PR_FRAGMENT}`;
}

// The raw shapes, exported so the offline simulator (@riker/fixtures sim)
// builds its answers against them and cannot drift from what is parsed.
export interface GqlPr extends Omit<
  GhPrView,
  "statusCheckRollup" | "lastQueueEvent" | "headCommittedAt"
> {
  timelineItems?: { nodes?: GhQueueEvent[] } | null;
  commits?: {
    nodes?: {
      commit?: {
        committedDate?: string;
        statusCheckRollup?: {
          contexts?: { nodes?: GhPrView["statusCheckRollup"] };
        } | null;
      };
    }[];
  };
}

export interface GqlAnswer {
  data?: Record<string, unknown> | null;
  errors?: { message?: string; path?: (string | number)[] }[];
}

// A PR as the query returns it, its head's checks and last merge queue
// event lifted beside it.
export function flattenPr(node: GqlPr): GhPrView {
  const { commits, timelineItems, ...rest } = node;
  const head = commits?.nodes?.[0]?.commit;
  return {
    ...rest,
    statusCheckRollup: head?.statusCheckRollup?.contexts?.nodes ?? [],
    lastQueueEvent: timelineItems?.nodes?.at(-1) ?? null,
    headCommittedAt: head?.committedDate ?? null,
  };
}

export function readPrBatch(prs: PrRef[], answer: GqlAnswer): PrBatch {
  const errors = answer.errors ?? [];
  const data = answer.data;
  if (!data) {
    const said = errors
      .map((e) => e.message)
      .filter(Boolean)
      .join("; ");
    throw new Error(said || "GitHub answered with no data");
  }
  const views = new Map<string, GhPrView | Error>();
  prs.forEach((pr, i) => {
    const alias = `p${i}`;
    const repo = data[alias] as { pullRequest?: GqlPr | null } | null;
    const node = repo?.pullRequest;
    if (node) {
      views.set(pr.url, flattenPr(node));
      return;
    }
    const said = errors.find((e) => e.path?.[0] === alias)?.message;
    views.set(pr.url, new Error(said ?? "not found"));
  });
  const budget = data.rateLimit as GhRemaining | null | undefined;
  return { views, budget: budget ?? null };
}

// PR status through the client: one GraphQL query per batch. A batch where
// one PR errs (deleted, private) still answers for the rest.
export function prBatchVia(client: GithubClient): PrFetch {
  return async (prs) => {
    const answer = (await client.graphql(
      prBatchQuery(prs),
    )) as GqlAnswer | null;
    if (!answer) {
      throw new Error("GitHub answered with nothing");
    }
    return readPrBatch(prs, answer);
  };
}

// The people a PR read names (core/identities.ts).
export function prPeople(view: GhPrView): PrPeople {
  const asked = (view.reviewRequests?.nodes ?? []).map(
    (n) => n?.requestedReviewer,
  );
  const logins = (xs: (string | undefined)[]) =>
    xs.filter((x): x is string => Boolean(x));
  return {
    author: view.author?.login ?? null,
    reviewers: [
      ...new Set(
        logins((view.latestReviews?.nodes ?? []).map((n) => n?.author?.login)),
      ),
    ],
    requestedUsers: logins(
      asked.map((r) => (r?.__typename === "User" ? r.login : undefined)),
    ),
    requestedTeams: logins(
      asked.map((r) => (r?.__typename === "Team" ? r.combinedSlug : undefined)),
    ),
  };
}

// Whether GitHub says the author has a role in the repo: anyone can write
// on a public one.
function hasRole(association: string | undefined): boolean {
  return ["OWNER", "MEMBER", "COLLABORATOR"].includes(association ?? "");
}

// The reviews and inline threads a PR read holds (core/reviews.ts reads
// them).
export function readReviews(view: GhPrView): {
  reviews: ReadReview[];
  threads: ReadThread[];
} {
  const reviews = (view.reviews?.nodes ?? [])
    .filter((r): r is GqlReview => Boolean(r?.databaseId))
    .map((r): ReadReview => ({
      id: r.databaseId!,
      state: r.state ?? "",
      body: r.body ?? "",
      submittedAt: r.submittedAt ?? null,
      author: r.author?.login ?? null,
      bot: r.author?.__typename === "Bot",
      trusted: hasRole(r.authorAssociation),
      commit: r.commit?.oid ?? null,
      comments: r.comments?.totalCount ?? 0,
    }));
  const threads = (view.reviewThreads?.nodes ?? []).flatMap(
    (t): ReadThread[] => {
      const first = t?.comments?.nodes?.[0];
      return t && first
        ? [
            {
              id: first.databaseId ?? null,
              reviewId: first.pullRequestReview?.databaseId ?? null,
              resolved: Boolean(t.isResolved),
              path: first.path ?? null,
              line: first.line ?? first.originalLine ?? null,
              body: first.body ?? "",
            },
          ]
        : [];
    },
  );
  return { reviews, threads };
}

// Whose reviews of a watched PR are news: not the owner's, not a CI bot's.
export interface ReviewWatch {
  me: ReadonlySet<string>;
  ignoreBots: ReadonlySet<string>;
}

export function reviewWatch(
  store: Store,
  ignoreBots = REVIEW_BOTS_IGNORED,
): ReviewWatch {
  return {
    me: new Set(
      myIdentities(store)
        .map((k) => k.match(/^github:@(.+)$/)?.[1])
        .filter((l): l is string => Boolean(l)),
    ),
    ignoreBots: new Set(ignoreBots.map((b) => b.toLowerCase())),
  };
}

// The comments a PR read holds that open no review: its conversation's, and
// replies in its threads. Left out: the owner's and the PR author's own
// (answers, which an agent may have posted, so sending them back would never
// end), an ignored bot's, and any written at or before `since`.
export function readComments(
  view: GhPrView,
  prKey: string,
  watch: ReviewWatch,
  since: string,
): PrCommentRow[] {
  const row = (
    kind: PrCommentRow["kind"],
    c: GqlComment | null,
    at: { path?: string | null; line?: number | null } = {},
  ): PrCommentRow[] => {
    const login = c?.author?.login;
    if (!c?.databaseId || !login || !c.createdAt || c.createdAt <= since) {
      return [];
    }
    const bot = c.author?.__typename === "Bot";
    const name = login.toLowerCase();
    if (
      watch.me.has(name) ||
      name === view.author?.login?.toLowerCase() ||
      (bot && watch.ignoreBots.has(name.replace(/\[bot\]$/, "")))
    ) {
      return [];
    }
    return [
      {
        key: `${prKey}/${kind}/${c.databaseId}`,
        pr_key: prKey,
        kind,
        author: login,
        bot: bot ? 1 : 0,
        trusted: hasRole(c.authorAssociation) ? 1 : 0,
        body: c.body ?? "",
        path: at.path ?? null,
        line: at.line ?? null,
        url: c.url ?? null,
        at: c.createdAt,
      },
    ];
  };
  return [
    ...(view.comments?.nodes ?? []).flatMap((c) => row("comment", c)),
    ...(view.reviewThreads?.nodes ?? []).flatMap((t) => {
      const [first, ...replies] = t?.comments?.nodes ?? [];
      const at = {
        path: first?.path,
        line: first?.line ?? first?.originalLine,
      };
      return replies.flatMap((c) => row("reply", c, at));
    }),
  ];
}

// As with reviews, a PR's first read only marks where its comments start.
function writeComments(
  store: Store,
  key: string,
  view: GhPrView,
  watch: ReviewWatch,
  at: string,
): void {
  const since = store.commentsSince(key);
  if (!since) {
    store.setCommentsSince(key, at);
    return;
  }
  store.addPrComments(readComments(view, key, watch, since));
}

// A watched PR's reviews become nodes from its first read on: that read
// only marks where they start.
function writeReviews(
  store: Store,
  pr: PrRef,
  view: GhPrView,
  watch: ReviewWatch,
  at: string,
): void {
  const key = prKey(pr);
  const since = store.reviewsSince(key);
  if (!since) {
    store.setReviewsSince(key, at);
    return;
  }
  const { reviews, threads } = readReviews(view);
  const nodes = reviewNodes(reviews, threads, {
    since,
    headAt: view.headCommittedAt ?? null,
    me: watch.me,
    ignoreBots: watch.ignoreBots,
  });
  store.setPrReviews({ ...pr, key }, nodes, at);
}

function setFromView(
  store: Store,
  pr: PrRef,
  view: GhPrView,
  watch: ReviewWatch | null,
): PrStatusRow {
  const row: PrStatusRow = {
    subject_key: prKey(pr),
    ...pr,
    ...readPrView(view),
    fetched_at: new Date().toISOString(),
    error: null,
  };
  store.setPrStatus(row);
  writePrPeople(store.db, row.subject_key, prPeople(view), row.fetched_at);
  if (watch) {
    writeReviews(store, pr, view, watch, row.fetched_at);
    writeComments(store, row.subject_key, view, watch, row.fetched_at);
  }
  return row;
}

// The PRs whose reviews are watched: the ones an open task works on.
function watchedKeys(store: Store, task: TaskRow): Set<string> {
  return new Set(taskPrs(store, task).map(prKey));
}

// The PRs a task's status shows: every one it works on, the one it
// reviews, and its one PR when it holds none.
export function prsToRead(store: Store, task: TaskRow): PrRef[] {
  const out = new Map<string, PrRef>();
  for (const pr of [
    ...taskPrs(store, task),
    reviewedPr(store, task),
    taskPr(store, task),
  ]) {
    if (pr) {
      out.set(prKey(pr), pr);
    }
  }
  return [...out.values()];
}

// Every PR of the task, in one batch. A PR that errs is marked stale; the
// first error is thrown once the rest are written.
export async function refreshPrStatus(
  store: Store,
  task: TaskRow,
  fetch: PrFetch,
  only?: PrRef[],
  watch: ReviewWatch = reviewWatch(store),
): Promise<PrStatusRow[]> {
  const prs = only ?? prsToRead(store, task);
  if (prs.length === 0) {
    return [];
  }
  const { views } = await fetch(prs);
  const watched = open(task) ? watchedKeys(store, task) : new Set<string>();
  const rows: PrStatusRow[] = [];
  let failed: Error | null = null;
  for (const pr of prs) {
    const got = views.get(pr.url) ?? new Error("not found");
    if (got instanceof Error) {
      store.markPrStale(prKey(pr), got.message);
      failed ??= got;
      continue;
    }
    rows.push(
      setFromView(store, pr, got, watched.has(prKey(pr)) ? watch : null),
    );
  }
  if (failed) {
    throw failed;
  }
  return rows;
}

const open = (task: TaskRow) =>
  task.status === TaskStatus.open || task.status === TaskStatus.later;

// A closed PR can be reopened, but rarely: it is read again now and then.
const CLOSED_EVERY_MS = 30 * 60_000;

// A PR of work still in front of the owner, which can still change. A
// merged one is not read again.
function wantsRefresh(store: Store, pr: PrRef): boolean {
  const last = store.prStatus(prKey(pr));
  if (!last) {
    return true;
  }
  if (last.state === PrState.merged) {
    return false;
  }
  return !(
    last.state === PrState.closed &&
    !last.error &&
    Date.now() - Date.parse(last.fetched_at) < CLOSED_EVERY_MS
  );
}

// How a round of PR reads went, for the GitHub status line.
export interface PrRefresh {
  asked: number;
  ok: number;
  failed: number;
  // PRs left for later: backing off one by one, or the round stopped early.
  skipped: number;
  error: string | null;
  // The rate limit that stopped the round.
  limited: string | null;
  budget: GhRemaining | null;
}

export interface PrRefreshOptions {
  // Where a PR that could not be read is said; none says nothing.
  log?: Logger;
  fetch: PrFetch;
  gate?: GithubGate;
  reserve?: number;
  // Whose reviews count; the owner's logins and the default bots when
  // left out.
  watch?: ReviewWatch;
}

// One batch's answer into the round: each PR's read written, or why it
// failed. A rate limit is not a failure: its PRs are left for later.
function readBatch(
  store: Store,
  out: PrRefresh,
  chunk: PrRef[],
  answer: PromiseSettledResult<PrBatch>,
  gate: GithubGate | undefined,
  watched: Set<string>,
  watch: ReviewWatch,
  log: Logger | undefined,
): void {
  if (answer.status === "rejected") {
    const message = errorMessage(answer.reason);
    log?.warn("pr status failed", { prs: chunk.length, error: message });
    if (troubleOf(answer.reason) === GhTrouble.rateLimit) {
      out.limited = message;
      out.skipped += chunk.length;
      return;
    }
    out.asked += chunk.length;
    out.failed += chunk.length;
    out.error = message;
    for (const pr of chunk) {
      store.markPrStale(prKey(pr), message);
    }
    return;
  }
  const batch = answer.value;
  out.asked += chunk.length;
  if (
    batch.budget &&
    (!out.budget || batch.budget.remaining < out.budget.remaining)
  ) {
    out.budget = batch.budget;
  }
  for (const pr of chunk) {
    const got = batch.views.get(pr.url) ?? new Error("not in the answer");
    if (got instanceof Error) {
      log?.warn("pr status failed", { pr: pr.url, error: got.message });
      out.failed++;
      out.error = got.message;
      gate?.prFailed(pr.url);
      store.markPrStale(prKey(pr), got.message);
      continue;
    }
    gate?.prSucceeded(pr.url);
    setFromView(store, pr, got, watched.has(prKey(pr)) ? watch : null);
    out.ok++;
  }
}

// A batch at a time, a wave of them side by side, and each answer says how
// much budget is left: under the reserve, the round stops, and so does one
// that hit a rate limit.
export async function refreshPrStatuses(
  store: Store,
  options: PrRefreshOptions,
): Promise<PrRefresh> {
  const fetch = options.fetch;
  const reserve = options.reserve ?? GRAPHQL_RESERVE;
  const gate = options.gate;
  const out: PrRefresh = {
    asked: 0,
    ok: 0,
    failed: 0,
    skipped: 0,
    error: null,
    limited: null,
    budget: null,
  };
  const watch = options.watch ?? reviewWatch(store);
  // Two tasks can be about the same PR; it is read once.
  const byKey = new Map<string, { pr: PrRef }>();
  const watched = new Set<string>();
  for (const task of store.listTasks()) {
    if (!open(task)) {
      continue;
    }
    for (const key of watchedKeys(store, task)) {
      watched.add(key);
    }
    for (const pr of prsToRead(store, task)) {
      if (byKey.has(prKey(pr)) || !wantsRefresh(store, pr)) {
        continue;
      }
      if (gate && !gate.prAllowed(pr.url)) {
        out.skipped++;
        continue;
      }
      byKey.set(prKey(pr), { pr });
    }
  }
  const wanted = [...byKey.values()].map((w) => w.pr);
  const chunks: PrRef[][] = [];
  for (let i = 0; i < wanted.length; i += PR_BATCH) {
    chunks.push(wanted.slice(i, i + PR_BATCH));
  }
  // A wave of batches at a time: the budget and a rate limit are read
  // between waves, so a round overshoots the reserve by one wave at most.
  for (let i = 0; i < chunks.length; i += PR_PARALLEL) {
    const wave = chunks.slice(i, i + PR_PARALLEL);
    if (out.limited || (out.budget && out.budget.remaining < reserve)) {
      out.skipped += wave.flat().length;
      continue;
    }
    const answers = await Promise.allSettled(wave.map((chunk) => fetch(chunk)));
    answers.forEach((answer, j) => {
      readBatch(
        store,
        out,
        wave[j]!,
        answer,
        gate,
        watched,
        watch,
        options.log,
      );
    });
  }
  return out;
}

// A PR as REST answers it: enough to say open, merged or closed, and no
// more (its checks and reviews are GraphQL's).
export interface GhRestPull {
  state?: string;
  merged?: boolean;
  draft?: boolean;
}

// Where it ended, read through REST, for when a task's agent finishes a
// turn while the GraphQL budget is paused: a merge should not wait out a
// rate limit. Writes only an end (merged, closed), over what was last read;
// an open PR keeps its last full read. True when it wrote.
export async function refreshPrEndRest(
  store: Store,
  pr: PrRef,
  api: (path: string) => Promise<unknown>,
): Promise<boolean> {
  const pull = (await api(`repos/${pr.repo}/pulls/${pr.number}`)) as GhRestPull;
  const state = pull.merged
    ? PrState.merged
    : pull.state === "closed"
      ? PrState.closed
      : null;
  if (!state) {
    return false;
  }
  const kept = store.prStatus(prKey(pr));
  store.setPrStatus({
    subject_key: prKey(pr),
    ...pr,
    state,
    checks: kept?.checks ?? PrChecks.none,
    review: kept?.review ?? PrReview.none,
    mergeable: kept?.mergeable ?? PrMergeable.unknown,
    ...NOT_QUEUED,
    fetched_at: new Date().toISOString(),
    error: null,
  });
  return true;
}
