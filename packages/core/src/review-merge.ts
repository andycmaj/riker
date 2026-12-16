// A Code Review task whose PR merged has nothing left to review, so it
// leaves Code Reviews on its own: closed as done when nothing else it holds
// is still open, else the merged PR is unlinked and the task stays for the
// rest. A PR closed without merging is left alone (it may be reopened), as
// is one not read yet. Both are undone by hand (`move reopen`, `move link
// --as reviews`), and each task remembers the PRs it settled in kv, so a
// sweep never undoes the owner's reopen or relink. A task whose agent is at
// work waits for the next sweep.

import type { CloseResult } from "./projects";
import { taskClosed } from "./lifecycle";
import { errorMessage, logger } from "./log";
import { HOLDING, REVIEWING } from "./edges";
import { prUrl } from "./pr";
import type { Store } from "./store";
import { githubItem } from "./subjects";
import {
  AgentState,
  PrState,
  TaskStatus,
  TurnRole,
  type TaskRow,
} from "./types";

const log = logger("review-merge");

export const ReviewMergeAct = { close: "close", unlink: "unlink" } as const;
export type ReviewMergeAct =
  (typeof ReviewMergeAct)[keyof typeof ReviewMergeAct];

export interface ReviewMerged {
  taskId: number;
  act: ReviewMergeAct;
  // The merged PRs it reviews, as `repo#N` and Subject key.
  prs: { key: string; name: string; url: string }[];
}

const settledKey = (taskId: number) => `review-merged:${taskId}`;

function settled(store: Store, taskId: number): Set<string> {
  try {
    const raw = store.kvGet(settledKey(taskId));
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function settle(store: Store, taskId: number, keys: string[]): void {
  const all = new Set([...settled(store, taskId), ...keys]);
  store.kvSet(settledKey(taskId), JSON.stringify([...all]));
}

// What the sweep would do, read from the store alone.
export function mergedReviews(store: Store): ReviewMerged[] {
  const reviewTasks = store.tasksFromReviewRequests();
  const byTask = new Map<number, ReturnType<typeof store.taskPrEdges>>();
  for (const e of store.taskPrEdges()) {
    if (
      !reviewTasks.has(e.task_id) ||
      !(HOLDING.includes(e.kind) || REVIEWING.includes(e.kind))
    ) {
      continue;
    }
    byTask.set(e.task_id, [...(byTask.get(e.task_id) ?? []), e]);
  }
  const out: ReviewMerged[] = [];
  for (const [taskId, edges] of byTask) {
    const task = store.getTask(taskId);
    if (
      !task ||
      (task.status !== TaskStatus.open && task.status !== TaskStatus.later)
    ) {
      continue;
    }
    const done = settled(store, taskId);
    const merged = edges.filter(
      (e) =>
        REVIEWING.includes(e.kind) &&
        e.status?.state === PrState.merged &&
        !done.has(e.key),
    );
    if (merged.length === 0) {
      continue;
    }
    const mergedKeys = new Set(merged.map((e) => e.key));
    const stillOpen = edges.some(
      (e) =>
        !mergedKeys.has(e.key) &&
        e.status?.state !== PrState.merged &&
        e.status?.state !== PrState.closed,
    );
    const prs = merged.flatMap((e) => {
      const item = githubItem(e);
      return item
        ? [
            {
              key: e.key,
              name: `${item.repo}#${item.number}`,
              url: prUrl(item.repo, item.number),
            },
          ]
        : [];
    });
    out.push({
      taskId,
      act: stillOpen ? ReviewMergeAct.unlink : ReviewMergeAct.close,
      prs,
    });
  }
  return out;
}

// Closing a task's leavings (its window and worktree), as done does.
export type CloseLeavings = (task: TaskRow) => Promise<CloseResult>;

// The sweep: what it did, one entry per task it changed.
export async function settleMergedReviews(
  store: Store,
  close: CloseLeavings,
): Promise<ReviewMerged[]> {
  const did: ReviewMerged[] = [];
  for (const m of mergedReviews(store)) {
    const task = store.getTask(m.taskId);
    if (!task || task.agent_state === AgentState.working) {
      continue;
    }
    const names = m.prs.map((p) => p.name).join(", ");
    const keys = m.prs.map((p) => p.key);
    try {
      if (m.act === ReviewMergeAct.close) {
        store.batch(() => {
          settle(store, task.id, keys);
          store.addTurn({
            taskId: task.id,
            role: TurnRole.trigger,
            body: `PR ${names} merged, so there is nothing left to review: marked done (reopen brings it back)`,
          });
          taskClosed(store, task.id, "riker");
        });
        const result = await close(task);
        if (result.warnings.length) {
          log.warn("merged review closed with warnings", {
            task: task.id,
            warnings: result.warnings.join("; "),
          });
        }
      } else {
        store.batch(() => {
          settle(store, task.id, keys);
          for (const p of m.prs) {
            store.dropReview(task.id, p.key);
          }
          store.addTurn({
            taskId: task.id,
            role: TurnRole.trigger,
            body: `PR ${names} merged: unlinked from this review, which still has PRs open (link --as reviews ${m.prs.map((p) => p.url).join(" ")} brings it back)`,
          });
        });
      }
      did.push(m);
    } catch (err) {
      log.warn("merged review sweep failed", {
        task: task.id,
        error: errorMessage(err),
      });
    }
  }
  return did;
}
