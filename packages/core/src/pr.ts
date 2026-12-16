// A task's pull request: which one it is, and the few words the rail and
// the Canvas show for what GitHub last said about it (pr_status). The owner
// opens ghdash on it (components/use-pr-dash); @riker/github reads it on
// its clock (pr-status.ts).

import { LANE_META, type Tone } from "./lanes";
import type { RailPr, RailPrs, RailReview } from "./rail";
import { feedbackWord, READY_TO_MERGE, type ReviewState } from "./reviews";
import { messageMeta } from "./meta";
import { EdgeKind, HOLDING } from "./edges";
import type { Store, ReviewRow, SubjectRow } from "./store";
import { githubItem, subjectKey, SubjectType } from "./subjects";
import {
  PrChecks,
  PrMergeable,
  PrQueue,
  PrReview,
  PrState,
  TaskStatus,
  type PrStatusRow,
  type TaskRow,
} from "./types";

export interface PrRef {
  repo: string;
  number: number;
  url: string;
}

export function prUrl(repo: string, number: number): string {
  return `https://github.com/${repo}/pull/${number}`;
}

// A Subject that is, or may be, a PR: its repo as GitHub spells it.
function prOf(s: SubjectRow): PrRef | null {
  if (s.type !== SubjectType.pr && s.type !== SubjectType.issueOrPr) {
    return null;
  }
  const item = githubItem(s);
  return item ? { ...item, url: prUrl(item.repo, item.number) } : null;
}

// The PRs a task works on, oldest first.
export function taskPrs(store: Store, task: TaskRow): PrRef[] {
  return store
    .edgesOfTask(task.id, [EdgeKind.worksOn])
    .map((e) => prOf(e.subject))
    .filter((pr): pr is PrRef => pr !== null);
}

// A PR a task holds, or reviews though it is the owner's own.
const HAS: readonly EdgeKind[] = [...HOLDING, EdgeKind.selfReviews];

// The PR the work is about, most specific first: the latest one it holds
// (works on or reviews), the thread it came from when that thread is a PR
// (a review request), then the latest PR link attached by hand.
export function taskPr(store: Store, task: TaskRow): PrRef | null {
  const edges = store.edgesOfTask(task.id).reverse();
  for (const e of edges) {
    const pr = HAS.includes(e.kind) ? prOf(e.subject) : null;
    if (pr) {
      return pr;
    }
  }
  for (const e of edges) {
    if (e.kind !== EdgeKind.cameFrom) {
      continue;
    }
    const pr = prOf(e.subject);
    if (pr && e.subject.type === SubjectType.pr) {
      return pr;
    }
    const first =
      pr && task.thread_key
        ? store.firstMessageOnThread(task.thread_key)
        : null;
    if (pr && first) {
      const meta = messageMeta(first);
      if (meta.channel === "github" && meta.type === "PullRequest") {
        return pr;
      }
    }
  }
  for (const e of edges) {
    const pr =
      e.kind === EdgeKind.refs && e.subject.type === SubjectType.pr
        ? prOf(e.subject)
        : null;
    if (pr) {
      return pr;
    }
  }
  return null;
}

// The task a review of this PR belongs to: the open one on it (holding it,
// or hearing from it), else the last one when it was done, so a review asked
// again brings it back. A manual review asks the same.
export function reviewTaskFor(store: Store, prKey: string): TaskRow | null {
  const open = store.holderOf(prKey) ?? store.openTaskForThread(prKey);
  if (open) {
    return open;
  }
  const last = store.lastTaskForThread(prKey);
  return last?.status === TaskStatus.done ? last : null;
}

// Someone else's PR the owner was asked to review.
export function reviewedPr(store: Store, task: TaskRow): PrRef | null {
  const edge = store.edgesOfTask(task.id, [EdgeKind.reviews]).pop();
  return edge ? prOf(edge.subject) : null;
}

// The owner's own PR, reviewed by a Code Review task of its own.
export function selfReviewedPr(store: Store, task: TaskRow): PrRef | null {
  const edge = store.edgesOfTask(task.id, [EdgeKind.selfReviews]).pop();
  return edge ? prOf(edge.subject) : null;
}

// The merge queue's mark: past review, on its way to merged.
export const QUEUE_MARK = "↠";

// The one thing worth knowing at a glance, for a rail row, along the ladder
// draft, in review, changes, approved, in the merge queue, merged: where it
// ended first, then the queue (a PR in it has left review), then what is in
// the way, then what is pending, then ready. Short, so the sub line stays
// one line at the rail's width. When the last read failed, what it says is
// old news, and it says so.
export function prChip(s: PrStatusRow): { text: string; tone: Tone } {
  const say = (word: string, tone: Tone) =>
    s.error
      ? { text: `#${s.number} ${word} · stale`, tone: "muted" as const }
      : { text: `#${s.number} ${word}`, tone };
  if (s.state === PrState.merged) {
    return say("merged", "accent");
  }
  if (s.state === PrState.closed) {
    return say("✗ closed", "muted");
  }
  if (s.queue === PrQueue.failing) {
    return say("✗ MQ", "error");
  }
  if (s.queue === PrQueue.queued) {
    return say(
      s.queue_position
        ? `${QUEUE_MARK} MQ ${s.queue_position}`
        : `${QUEUE_MARK} MQ`,
      "info",
    );
  }
  if (s.queue === PrQueue.removed) {
    return say("✗ out of MQ", "error");
  }
  if (s.mergeable === PrMergeable.conflict) {
    return say("✗ conflict", "error");
  }
  if (s.checks === PrChecks.fail) {
    return say("✗ ci", "error");
  }
  if (s.review === PrReview.changes) {
    return say("✗ changes", "error");
  }
  if (s.checks === PrChecks.pending) {
    return say("● ci", "warning");
  }
  if (s.state === PrState.draft) {
    return say("draft", "muted");
  }
  if (s.review === PrReview.approved) {
    return say("✓ approved", "success");
  }
  // The task's review lane's tone, so the PR and its task read as one state.
  if (s.review === PrReview.required) {
    return say("● in review", LANE_META.review.tone);
  }
  return say("✓ ci", "success");
}

// What the rail's review lane says instead of "PR in review" once the PR
// has moved on to the queue, or been put out of it.
export function prQueueWord(s: PrStatusRow | null): string | null {
  if (!s || s.state === PrState.merged || s.state === PrState.closed) {
    return null;
  }
  if (s.queue === PrQueue.queued) {
    return "in merge queue";
  }
  if (s.queue === PrQueue.failing) {
    return "failing in merge queue";
  }
  if (s.queue === PrQueue.removed) {
    return "out of merge queue";
  }
  return null;
}

const CHECK_WORDS: Record<PrChecks, string> = {
  pass: "checks pass",
  fail: "checks failing",
  pending: "checks running",
  none: "no checks",
};
const REVIEW_WORDS: Record<PrReview, string> = {
  approved: "approved",
  changes: "changes requested",
  required: "review required",
  none: "",
};

function queueWords(s: PrStatusRow): string {
  if (s.queue === PrQueue.queued) {
    return s.queue_position
      ? `in merge queue, position ${s.queue_position}`
      : "in merge queue";
  }
  if (s.queue === PrQueue.failing) {
    return "in merge queue, failing";
  }
  if (s.queue === PrQueue.removed) {
    return s.queue_reason
      ? `removed from merge queue: ${s.queue_reason.toLowerCase()}`
      : "removed from merge queue";
  }
  return "";
}

// The whole of it, for the Canvas's header.
export function prLine(s: PrStatusRow): string {
  const open = s.state === PrState.open || s.state === PrState.draft;
  return [
    `PR ${s.repo}#${s.number}`,
    s.state,
    open ? queueWords(s) : "",
    open ? CHECK_WORDS[s.checks] : "",
    open ? REVIEW_WORDS[s.review] : "",
    open && s.mergeable === PrMergeable.conflict ? "conflicts" : "",
    s.error ? `stale, last read failed: ${s.error}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function prKey(pr: PrRef): string {
  return subjectKey(pr.url) ?? `github:${pr.repo.toLowerCase()}#${pr.number}`;
}

export interface PrRead {
  pr: PrRef;
  status: PrStatusRow | null;
}

// The task's PR and its last read.
export function taskPrStatus(store: Store, task: TaskRow): PrRead | null {
  const pr = taskPr(store, task);
  return pr ? { pr, status: store.prStatus(prKey(pr)) } : null;
}

// The PRs a task's work is, each with its last read: the ones it works on,
// else the one PR it has (a review, a PR link).
export function workPrs(store: Store, task: TaskRow): PrRead[] {
  const prs = taskPrs(store, task);
  const one = prs.length > 0 ? null : taskPr(store, task);
  return (one ? [one] : prs).map((pr) => ({
    pr,
    status: store.prStatus(prKey(pr)),
  }));
}

// Where several PRs stand together: merged once every one not closed is
// merged, open while any is, closed when all are; null while one not
// closed is unread.
export function rollupState(states: (PrState | null)[]): PrState | null {
  if (states.length === 0) {
    return null;
  }
  const live = states.filter((s) => s !== PrState.closed);
  if (live.length === 0) {
    return PrState.closed;
  }
  if (live.includes(PrState.open)) {
    return PrState.open;
  }
  if (live.includes(PrState.draft)) {
    return PrState.draft;
  }
  return live.every((s) => s === PrState.merged) ? PrState.merged : null;
}

// Each task's PRs as the rail lists them: the PRs it works on first, then
// the PR it reviews, else the last PR linked to it; and the last read of
// its one PR (the one it works on, when it has one). The lane reads the
// state of the PRs it works on together, else of its one PR.
export function prsByTask(store: Store): {
  prs: Map<number, RailPrs>;
  states: Map<number, string>;
  feedback: Map<number, string>;
} {
  const reviews = store.reviewsByPr();
  const by = new Map<number, Map<EdgeKind, RailPr[]>>();
  for (const e of store.taskPrEdges()) {
    const item = githubItem(e);
    if (!item) {
      continue;
    }
    const kinds = by.get(e.task_id) ?? new Map<EdgeKind, RailPr[]>();
    const pr: RailPr = {
      key: e.key,
      ...item,
      url: prUrl(item.repo, item.number),
      status: e.status,
    };
    if (e.kind === EdgeKind.worksOn) {
      pr.reviews = waiting(pr, reviews.get(e.key) ?? []);
    }
    kinds.set(e.kind, [...(kinds.get(e.kind) ?? []), pr]);
    by.set(e.task_id, kinds);
  }
  const prs = new Map<number, RailPrs>();
  const states = new Map<number, string>();
  const feedback = new Map<number, string>();
  for (const [task, kinds] of by) {
    const work = kinds.get(EdgeKind.worksOn) ?? [];
    const review = [
      ...(kinds.get(EdgeKind.reviews) ?? []),
      ...(kinds.get(EdgeKind.selfReviews) ?? []),
    ]
      .filter((r) => !work.some((w) => w.key === r.key))
      .at(-1);
    const ref =
      work.length > 0 || review ? undefined : kinds.get(EdgeKind.refs)?.at(-1);
    const rows = [...work, ...(review ? [review] : []), ...(ref ? [ref] : [])];
    const one =
      work.length > 0
        ? work.length === 1
          ? work[0]
          : undefined
        : rows.length === 1
          ? rows[0]
          : undefined;
    prs.set(task, {
      chip: one?.status ?? null,
      rows,
      ...(review ? { review } : {}),
      onPr: work.length > 0 || review !== undefined,
      livePr: [...work, ...(review ? [review] : [])].some(
        (pr) =>
          pr.status?.state !== PrState.merged &&
          pr.status?.state !== PrState.closed,
      ),
    });
    const state =
      work.length > 0
        ? rollupState(work.map((w) => w.status?.state ?? null))
        : (one?.status?.state ?? null);
    if (state) {
      states.set(task, state);
    }
    const word = feedbackWord(
      work.flatMap((w) => (w.reviews ?? []).map((r) => r.state)),
    );
    if (word) {
      feedback.set(task, word);
    }
  }
  return { prs, states, feedback };
}

// A work PR's reviews still waiting on the owner: unhandled, on a PR that
// is open and that GitHub does not call ready to merge.
function waiting(pr: RailPr, rows: ReviewRow[]): RailReview[] {
  const status = pr.status;
  if (
    !status ||
    !isOpen(status) ||
    READY_TO_MERGE.includes(status.merge_state ?? "")
  ) {
    return [];
  }
  return rows
    .filter((r) => !r.meta.handled)
    .map((r) => ({
      key: r.key,
      url: r.url,
      pr: { key: pr.key, repo: pr.repo, number: pr.number, url: pr.url },
      state: r.state as ReviewState,
      author: r.meta.author,
      submittedAt: r.meta.submittedAt,
      comments: r.meta.comments,
      open: r.meta.threads.filter((t) => !t.resolved).length,
    }));
}

export function prStatesByTask(store: Store): Map<number, string> {
  return prsByTask(store).states;
}

const isOpen = (s: PrStatusRow) =>
  s.state === PrState.open || s.state === PrState.draft;

// What open or draft PRs say of a task's unmerged work (merge.ts
// unmergedWork asks it); null when none is open or none was read.
export function unmergedPr(store: Store, task: TaskRow): string | null {
  if (task.merged_at) {
    return null;
  }
  const open = workPrs(store, task)
    .map((w) => w.status)
    .filter((s): s is PrStatusRow => s !== null && isOpen(s));
  if (open.length === 0) {
    return null;
  }
  return open
    .map((s) => {
      const what = s.state === PrState.draft ? "a draft" : "open";
      return `PR #${s.number} is ${what}, not merged${s.error ? " (as of its last read)" : ""}`;
    })
    .join("; ");
}
