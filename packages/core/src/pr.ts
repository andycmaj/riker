// A task's pull request: which one it is, and the few words the rail and
// the Canvas show for what GitHub last said about it (pr_status). The owner
// opens ghdash on it (components/use-pr-dash); @riker/github reads it on
// its clock (pr-status.ts).

import type { Tone } from "./lanes";
import { messageMeta } from "./meta";
import { EdgeKind, HOLDING } from "./edges";
import * as store from "./store";
import { githubItem, SubjectType } from "./subjects";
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
function prOf(s: store.SubjectRow): PrRef | null {
  if (s.type !== SubjectType.pr && s.type !== SubjectType.issueOrPr) {
    return null;
  }
  const item = githubItem(s);
  return item ? { ...item, url: prUrl(item.repo, item.number) } : null;
}

// The PRs a task works on, oldest first.
export function taskPrs(task: TaskRow): PrRef[] {
  return store
    .edgesOfTask(task.id, [EdgeKind.worksOn])
    .map((e) => prOf(e.subject))
    .filter((pr): pr is PrRef => pr !== null);
}

// The PR the work is about, most specific first: the latest one it holds
// (works on or reviews), the thread it came from when that thread is a PR
// (a review request), then the latest PR link attached by hand.
export function taskPr(task: TaskRow): PrRef | null {
  const edges = store.edgesOfTask(task.id).reverse();
  for (const e of edges) {
    const pr = HOLDING.includes(e.kind) ? prOf(e.subject) : null;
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

export { REVIEW_LINK_BY, REVIEW_LINK_TITLE } from "./edges";

// The task a review of this PR belongs to: the open one on it (holding it,
// or hearing from it), else the last one when it was done, so a review asked
// again brings it back. A manual review asks the same.
export function reviewTaskFor(prKey: string): TaskRow | null {
  const open = store.holderOf(prKey) ?? store.openTaskForThread(prKey);
  if (open) {
    return open;
  }
  const last = store.lastTaskForThread(prKey);
  return last?.status === TaskStatus.done ? last : null;
}

// Someone else's PR the owner was asked to review.
export function reviewedPr(task: TaskRow): PrRef | null {
  const edge = store.edgesOfTask(task.id, [EdgeKind.reviews]).pop();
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
  if (s.review === PrReview.required) {
    return say("● in review", "warning");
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

// The PR and its last read, when the read is of that PR.
export function taskPrStatus(
  task: TaskRow,
): { pr: PrRef; status: PrStatusRow | null } | null {
  const pr = taskPr(task);
  if (!pr) {
    return null;
  }
  const status = store.prStatus(task.id);
  return { pr, status: status?.url === pr.url ? status : null };
}

// What an open or draft PR says of a task's unmerged work (merge.ts
// unmergedWork asks it); null for any other state or none read.
export function unmergedPr(task: TaskRow): string | null {
  if (task.merged_at) {
    return null;
  }
  const s = taskPrStatus(task)?.status;
  if (!s) {
    return null;
  }
  if (s.state !== PrState.open && s.state !== PrState.draft) {
    return null;
  }
  const what = s.state === PrState.draft ? "a draft" : "open";
  return `PR #${s.number} is ${what}, not merged${s.error ? " (as of its last read)" : ""}`;
}
