// The task actions running in this process, from the owner's key until the
// answer is back: the setup (the worktree made for the guide, its PR head
// read) and the run (its model calls). One per task and action. Each holds
// the abort that cancels it and what its setup made, so a cancel can take
// that back. In memory only: a restart has nothing running.

import { errorMessage, logger } from "./log";

const log = logger("action-runs");

// A worktree the setup made for a task that had none.
export interface MadeCheckout {
  path: string;
  // The task's branch before it, which wt may have renamed.
  branch: string | null;
  // The trigger turn that said it was made.
  turnId: number;
}

export interface ActionRunEntry {
  taskId: number;
  name: string;
  abort: AbortController;
  checkout?: MadeCheckout;
}

// Thrown where a cancelled run stops, so it unwinds like a failure but is
// not reported as one.
export class ActionCancelled extends Error {
  constructor() {
    super("cancelled");
  }
}

export function stopIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new ActionCancelled();
  }
}

const runs = new Map<string, ActionRunEntry>();
const listeners = new Set<(taskIds: ReadonlySet<number>) => void>();
const keyOf = (taskId: number, name: string) => `${taskId}:${name}`;

// Null when that action already runs on the task.
export function beginRun(taskId: number, name: string): ActionRunEntry | null {
  const key = keyOf(taskId, name);
  if (runs.has(key)) {
    return null;
  }
  const entry = { taskId, name, abort: new AbortController() };
  runs.set(key, entry);
  changed();
  return entry;
}

export function endRun(entry: ActionRunEntry): void {
  const key = keyOf(entry.taskId, entry.name);
  if (runs.get(key) === entry) {
    runs.delete(key);
    changed();
  }
}

export function isRunning(taskId: number, name: string): boolean {
  return runs.has(keyOf(taskId, name));
}

export function runningOn(taskId: number): ActionRunEntry[] {
  return [...runs.values()].filter((r) => r.taskId === taskId);
}

// Aborts every action running on the task; each unwinds on its own and its
// owner takes back what it made. Returns the names it stopped.
export function cancelRuns(taskId: number): string[] {
  const stopped: string[] = [];
  for (const entry of runningOn(taskId)) {
    if (!entry.abort.signal.aborted) {
      entry.abort.abort();
      stopped.push(entry.name);
    }
  }
  return stopped;
}

// The tasks with an action running, each time that set changes.
export function onRunsChange(
  listener: (taskIds: ReadonlySet<number>) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function changed(): void {
  const ids: ReadonlySet<number> = new Set(
    [...runs.values()].map((r) => r.taskId),
  );
  for (const listener of listeners) {
    try {
      listener(ids);
    } catch (err) {
      log.warn("runs listener failed", { err: errorMessage(err) });
    }
  }
}
