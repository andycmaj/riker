// A review the owner posted as Request Changes is not over: the PR's
// author answers it. Its task stays open, waiting on the author, and its
// agent keeps running. A reply or a re-request reaches the task as any
// message on its PR does (triage attaches it and clears waiting_on). New
// commits send no message, so each PR read is compared here: a head other
// than the one the changes were asked against wakes the agent, once. What
// a task waits for is kept in kv, one record per task, until that push,
// until it is asked again, or until the task no longer reviews the PR.

import { prKey, type PrRef, reviewedPr } from "./pr";
import type { Store } from "./store";
import { TaskStatus, type TaskRow } from "./types";

const KEY = "review-awaits";

interface Awaiting {
  // The PR's Subject key, and `repo#N` for the agent's line.
  pr: string;
  name: string;
  // Whom waiting_on names.
  author: string;
  // The head the changes were asked against; null when no read had it.
  head: string | null;
}

function records(store: Store): Record<string, Awaiting> {
  try {
    const raw = store.kvGet(KEY);
    return raw ? (JSON.parse(raw) as Record<string, Awaiting>) : {};
  } catch {
    return {};
  }
}

function save(store: Store, all: Record<string, Awaiting>): void {
  if (Object.keys(all).length) {
    store.kvSet(KEY, JSON.stringify(all));
  } else {
    store.kvDelete(KEY);
  }
}

// Who opened the PR, as waiting_on names them: their login, else words.
function authorOf(store: Store, pr: PrRef): string {
  for (const key of store.prAuthors(prKey(pr))) {
    const login = key.match(/^github:(@[^/]+)$/)?.[1];
    if (login) {
      return login;
    }
  }
  return "the PR's author";
}

// The task now waits on the PR's author; returns whom.
export function awaitAuthor(store: Store, task: TaskRow, pr: PrRef): string {
  const key = prKey(pr);
  const author = authorOf(store, pr);
  const all = records(store);
  all[String(task.id)] = {
    pr: key,
    name: `${pr.repo}#${pr.number}`,
    author,
    head: store.prStatus(key)?.head_oid ?? null,
  };
  store.batch(() => {
    store.updateTask(task.id, { waiting_on: author });
    save(store, all);
  });
  return author;
}

export function awaitsAuthor(store: Store, taskId: number): Awaiting | null {
  return records(store)[String(taskId)] ?? null;
}

// The review ended another way (posted again, and closed).
export function stopAwaiting(store: Store, taskId: number): void {
  const all = records(store);
  if (all[String(taskId)]) {
    delete all[String(taskId)];
    save(store, all);
  }
}

export interface AuthorPushed {
  taskId: number;
  // For the agent: what moved, and to go on with the review.
  line: string;
}

// Every waiting review whose PR's head moved since: its record goes, its
// waiting_on is cleared when it still names the author, and its agent's
// line is returned. A head no read had when the changes were asked is
// taken from the first read after, as the one to wait past. A task put
// away for later keeps waiting; a closed one, or one that no longer
// reviews that PR, stops.
export function authorPushes(store: Store): AuthorPushed[] {
  const all = records(store);
  const out: AuthorPushed[] = [];
  const clear: number[] = [];
  let changed = false;
  for (const [id, r] of Object.entries(all)) {
    const task = store.getTask(Number(id));
    const pr = task ? reviewedPr(store, task) : null;
    const live =
      task?.status === TaskStatus.open || task?.status === TaskStatus.later;
    if (!task || !live || !pr || prKey(pr) !== r.pr) {
      delete all[id];
      changed = true;
      continue;
    }
    const head = store.prStatus(r.pr)?.head_oid ?? null;
    if (!head || head === r.head || task.status !== TaskStatus.open) {
      continue;
    }
    changed = true;
    if (!r.head) {
      r.head = head;
      continue;
    }
    delete all[id];
    if (task.waiting_on === r.author) {
      clear.push(task.id);
    }
    out.push({
      taskId: task.id,
      line: `${r.author} pushed to ${r.name} since the owner requested changes (head now ${head.slice(0, 7)}, was ${r.head.slice(0, 7)}). Continue the review from there: read what changed since, and whether it answers the review.`,
    });
  }
  if (changed) {
    store.batch(() => {
      save(store, all);
      for (const taskId of clear) {
        store.updateTask(taskId, { waiting_on: null });
      }
    });
  }
  return out;
}
