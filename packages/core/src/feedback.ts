// What came back on a coding task's threads (reviews, comments, CI) since its
// agent last looked. The agent pulls it with `riker-tools feedback`; Riker's
// line in its window only points there, never pastes it in.

import { toolsCommand } from "./self";
import { type Store, type ReviewRow, taskRef } from "./store";
import { EdgeKind, ROUTING } from "./edges";
import { reviewWord } from "./reviews";
import { parseSubject, SubjectType } from "./subjects";
import { formatSends, messageKey } from "./review-forward";
import type { MessageRow, ReviewSendRow, TaskRow } from "./types";

export function parsePrUrl(
  url: string,
): { repo: string; number: number } | null {
  const m = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  return m ? { repo: m[1], number: Number(m[2]) } : null;
}

// A PR the task works on, beside any it had: refused, with its holder, when
// another open task holds it.
export function linkPr(
  store: Store,
  taskId: number,
  url: string,
  by = "agent",
): { key: string } | { heldBy: TaskRow } | null {
  const ref = parseSubject(url);
  const task = store.getTask(taskId);
  if (!ref || ref.type !== SubjectType.pr || !task) {
    return null;
  }
  return store.batch(() => {
    const refused = store.addEdge(taskId, EdgeKind.worksOn, url, by);
    if (refused) {
      return refused;
    }
    if (!store.getTask(taskId)?.url && ref.url) {
      store.updateTask(taskId, { url: ref.url });
    }
    return { key: ref.key };
  });
}

const cursorKey = (taskId: number) => `feedback.${taskId}`;

// What a task hears from is its routing edges, each Subject once. One it
// holds or follows counts from its start; where it came from only from
// when its first agent started, since the agent's brief already holds the
// ask. Messages match by their thread's Subject, however GitHub cased it.
export function unreadFeedback(store: Store, taskId: number): MessageRow[] {
  const task = store.getTask(taskId);
  if (!task) {
    return [];
  }
  const after = Number(store.kvGet(cursorKey(taskId)) ?? 0);
  const started =
    store.sessionsForTask(taskId).at(-1)?.started_at ?? task.created_at;
  const own = new Map<string, boolean>();
  for (const e of store.edgesOfTask(taskId, ROUTING)) {
    own.set(
      e.to_key,
      (own.get(e.to_key) ?? false) || e.kind === EdgeKind.cameFrom,
    );
  }
  const out: MessageRow[] = [];
  for (const [key, cameFrom] of own) {
    for (const m of store.messagesOnSubject(key)) {
      if (m.from_me || m.id <= after) {
        continue;
      }
      if (cameFrom && m.received_at < started) {
        continue;
      }
      out.push(m);
    }
  }
  return out.sort((a, b) => a.received_at.localeCompare(b.received_at));
}

export function markFeedbackRead(
  store: Store,
  taskId: number,
  messages: MessageRow[],
): void {
  const last = Math.max(0, ...messages.map((m) => m.id));
  if (last) {
    store.kvSet(cursorKey(taskId), String(last));
  }
}

export function formatFeedback(messages: MessageRow[]): string {
  if (messages.length === 0) {
    return "No new feedback.";
  }
  return messages
    .map(
      (m) =>
        `[${m.received_at.slice(0, 16).replace("T", " ")}] ${m.author_name} on ${m.title}\n${m.body}${m.url ? `\n${m.url}` : ""}`,
    )
    .join("\n\n");
}

// Reviews on the PRs the task works on that became nodes since its agent
// last looked (core/reviews.ts): the verdict, the body and the threads
// still open, so the agent need not open GitHub to read them.
const reviewsCursorKey = (taskId: number) => `feedback.reviews.${taskId}`;

export function unreadReviews(store: Store, taskId: number): ReviewRow[] {
  const after = store.kvGet(reviewsCursorKey(taskId)) ?? "";
  return store
    .edgesOfTask(taskId, [EdgeKind.worksOn])
    .flatMap((e) => store.reviewsOfPr(e.to_key))
    .filter((r) => r.meta.submittedAt > after)
    .sort((a, b) => a.meta.submittedAt.localeCompare(b.meta.submittedAt));
}

export function markReviewsRead(
  store: Store,
  taskId: number,
  reviews: ReviewRow[],
) {
  const last = reviews.at(-1)?.meta.submittedAt;
  if (last) {
    store.kvSet(reviewsCursorKey(taskId), last);
  }
}

export function formatReviews(reviews: ReviewRow[]): string {
  return reviews
    .map((r) => {
      const open = r.meta.threads.filter((t) => !t.resolved);
      return [
        `[${r.meta.submittedAt.slice(0, 16).replace("T", " ")}] review by @${r.meta.author}: ${reviewWord(r.state)}${r.meta.handled ? ` (handled: ${r.meta.why})` : ""}`,
        r.meta.body.trim(),
        ...open.map(
          (t) =>
            `- ${t.path ? `${t.path}${t.line ? `:${t.line}` : ""}` : "on the PR"}: ${t.body.trim()}`,
        ),
        r.url ?? "",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");
}

// Everything `riker-tools feedback` prints: what was handed to the agent
// first (core/review-forward.ts), then the rest since it last looked, each
// review and comment once.
export interface Feedback {
  sends: ReviewSendRow[];
  reviews: ReviewRow[];
  messages: MessageRow[];
}

export function readFeedback(store: Store, taskId: number): Feedback {
  const sent = store.sendsTo(taskId);
  const keys = new Set(sent.map((s) => s.key));
  return {
    sends: sent.filter((s) => !s.read_at),
    reviews: unreadReviews(store, taskId).filter((r) => !keys.has(r.key)),
    messages: unreadFeedback(store, taskId).filter((m) => {
      const key = messageKey(m);
      return !key || !keys.has(key);
    }),
  };
}

export function feedbackText(f: Feedback): string {
  const rest = [
    f.sends.length ? formatSends(f.sends) : "",
    f.reviews.length ? formatReviews(f.reviews) : "",
    f.messages.length ? formatFeedback(f.messages) : "",
  ].filter(Boolean);
  return rest.length ? rest.join("\n\n") : formatFeedback([]);
}

export function markRead(store: Store, taskId: number, f: Feedback): void {
  store.markSendsRead(f.sends.map((s) => s.key));
  markFeedbackRead(store, taskId, f.messages);
  markReviewsRead(store, taskId, f.reviews);
}

export function nudgeText(store: Store, taskId: number): string {
  const n = unreadFeedback(store, taskId).length;
  const what =
    n === 1 ? "1 new comment" : n > 1 ? `${n} new comments` : "New feedback";
  return `${what} on ${taskRef(taskId)} (reviews/CI). Read it with: ${toolsCommand("feedback")}`;
}
