// Whether a task's work has landed: its linked PR merged on GitHub, and
// nothing else. Git alone never says merged: a branch made from the base
// with no commits yet is level with it, and reading that as landed offered
// to clean up a worktree holding the only copy of uncommitted work. Merged
// is a phase, not done: the owner cleans it up. Runs on its own clock, and
// for one task when its agent's turn ends (the turn that merged it is the
// likeliest one).

import type { RikerConfig } from "./config";
import { mergeUndone, workMerged } from "./lifecycle";
import { errorMessage, logger } from "./log";
import { rollupState, unmergedPr, workPrs } from "./pr";
import { repoPath } from "./repos";
import type { Store } from "./store";
import { PrState, TaskStatus, type TaskRow } from "./types";
import type { Seams } from "./seams";

const log = logger("merge");

// The words for how it landed, false when it has not, null when nothing can
// say yet (a PR linked but not read). Several PRs land together: once every
// one not closed is merged.
export function landed(store: Store, task: TaskRow): string | false | null {
  const reads = workPrs(store, task);
  if (reads.length === 0) {
    return false;
  }
  const state = rollupState(reads.map((r) => r.status?.state ?? null));
  if (state === PrState.merged) {
    const merged = reads
      .filter((r) => r.status?.state === PrState.merged)
      .map((r) => `#${r.pr.number}`);
    return `(PR ${merged.join(", ")})`;
  }
  return state === null ? null : false;
}

function wantsCheck(store: Store, task: TaskRow): boolean {
  if (task.status !== TaskStatus.open && task.status !== TaskStatus.later) {
    return false;
  }
  return !!task.merged_at || workPrs(store, task).length > 0;
}

// One task: true when its merged mark changed.
export async function checkMerge(
  store: Store,
  _config: RikerConfig,
  task: TaskRow,
): Promise<boolean> {
  if (!wantsCheck(store, task)) {
    return false;
  }
  try {
    const how = landed(store, task);
    const current = store.getTask(task.id);
    if (!current) {
      return false;
    }
    if (how && !current.merged_at) {
      workMerged(store, task.id, how);
      return true;
    }
    if (how === false && current.merged_at) {
      mergeUndone(store, task.id);
      return true;
    }
  } catch (err) {
    log.warn("merge check failed", { task: task.id, error: errorMessage(err) });
  }
  return false;
}

// Every task: no git, only what its PR says.
export async function checkMerges(
  store: Store,
  config: RikerConfig,
): Promise<number> {
  let changed = 0;
  for (const task of store.listTasks().filter((t) => wantsCheck(store, t))) {
    if (await checkMerge(store, config, task)) {
      changed++;
    }
  }
  return changed;
}

// Whether the task's work has merged, for the owner's yes before done: null
// when it has (merged_at, or its PR merged before the sweep marked it), else
// why not. Every other task asks, with or without a PR or branch; `why` is
// what its PR (read first: open, a draft, closed) or its branch (commits not
// in the base) says, null when neither says more. Git failing leaves `why`
// empty and never holds up done.
export interface NotMerged {
  why: string | null;
}

export async function unmergedWork(
  store: Store,
  seams: Pick<Seams, "mux">,
  config: RikerConfig,
  task: TaskRow,
): Promise<NotMerged | null> {
  if (task.merged_at) {
    return null;
  }
  const reads = workPrs(store, task);
  const state = rollupState(reads.map((r) => r.status?.state ?? null));
  if (state === PrState.merged) {
    return null;
  }
  if (state === PrState.closed) {
    const closed = reads.map((r) => `#${r.pr.number}`).join(", ");
    return {
      why: `PR ${closed} ${reads.length > 1 ? "were" : "was"} closed, not merged`,
    };
  }
  if (reads.some((r) => r.status)) {
    return { why: unmergedPr(store, task) };
  }
  const path = repoPath(config, task.repo);
  if (!task.branch || !path) {
    return { why: null };
  }
  try {
    const ahead = await seams.mux.branchAhead(path, task.branch);
    if (!ahead) {
      return { why: null };
    }
    return {
      why: `Branch ${task.branch} has ${ahead} commit${ahead === 1 ? "" : "s"} not merged`,
    };
  } catch (err) {
    log.warn("unmerged check failed", {
      task: task.id,
      error: errorMessage(err),
    });
    return { why: null };
  }
}
