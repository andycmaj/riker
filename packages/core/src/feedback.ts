// What came back on a coding task's threads (reviews, comments, CI) since its
// agent last looked. The agent pulls it with `riker-tools feedback`; Riker only
// ever nudges it, one press at a time, never pastes it in.

import { toolsCommand } from "./self";
import * as store from "./store";
import { EdgeKind, ROUTING } from "./edges";
import { parseSubject, SubjectType } from "./subjects";
import type { MessageRow, TaskRow } from "./types";

export function parsePrUrl(
  url: string,
): { repo: string; number: number } | null {
  const m = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  return m ? { repo: m[1], number: Number(m[2]) } : null;
}

// A PR the task works on, beside any it had: refused, with its holder, when
// another open task holds it.
export function linkPr(
  taskId: number,
  url: string,
): { key: string } | { heldBy: TaskRow } | null {
  const ref = parseSubject(url);
  const task = store.getTask(taskId);
  if (!ref || ref.type !== SubjectType.pr || !task) {
    return null;
  }
  return store.batch(() => {
    const refused = store.addEdge(taskId, EdgeKind.worksOn, url, "agent");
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
export function unreadFeedback(taskId: number): MessageRow[] {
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

export function markFeedbackRead(taskId: number, messages: MessageRow[]): void {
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

export function nudgeText(taskId: number): string {
  const n = unreadFeedback(taskId).length;
  const what =
    n === 1 ? "1 new comment" : n > 1 ? `${n} new comments` : "New feedback";
  return `${what} on ${store.taskRef(taskId)} (reviews/CI). Read it with: ${toolsCommand("feedback")}`;
}
