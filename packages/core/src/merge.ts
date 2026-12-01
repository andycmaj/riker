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
import { mux } from "./mux";
import { taskPrStatus, unmergedPr } from "./pr";
import { repoPath } from "./repos";
import * as store from "./store";
import { PrState, TaskStatus, type TaskRow } from "./types";

const log = logger("merge");

// The words for how it landed, false when it has not, null when nothing can
// say yet (a PR linked but not read).
export function landed(task: TaskRow): string | false | null {
  const linked = taskPrStatus(task);
  if (!linked) {
    return false;
  }
  const pr = linked.status;
  if (!pr) {
    return null;
  }
  return pr.state === PrState.merged ? `(PR #${pr.number})` : false;
}

function wantsCheck(task: TaskRow): boolean {
  if (task.status !== TaskStatus.open && task.status !== TaskStatus.later) {
    return false;
  }
  return !!task.merged_at || !!taskPrStatus(task);
}

// One task: true when its merged mark changed.
export async function checkMerge(
  _config: RikerConfig,
  task: TaskRow,
): Promise<boolean> {
  if (!wantsCheck(task)) {
    return false;
  }
  try {
    const how = landed(task);
    const current = store.getTask(task.id);
    if (!current) {
      return false;
    }
    if (how && !current.merged_at) {
      workMerged(task.id, how);
      return true;
    }
    if (how === false && current.merged_at) {
      mergeUndone(task.id);
      return true;
    }
  } catch (err) {
    log.warn("merge check failed", { task: task.id, error: errorMessage(err) });
  }
  return false;
}

// Every task: no git, only what its PR says.
export async function checkMerges(config: RikerConfig): Promise<number> {
  let changed = 0;
  for (const task of store.listTasks().filter(wantsCheck)) {
    if (await checkMerge(config, task)) {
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
  config: RikerConfig,
  task: TaskRow,
): Promise<NotMerged | null> {
  if (task.merged_at) {
    return null;
  }
  const pr = taskPrStatus(task)?.status ?? null;
  if (pr?.state === PrState.merged) {
    return null;
  }
  if (pr?.state === PrState.closed) {
    return { why: `PR #${pr.number} was closed, not merged` };
  }
  if (pr) {
    return { why: unmergedPr(task) };
  }
  const path = repoPath(config, task.repo);
  if (!task.branch || !path) {
    return { why: null };
  }
  try {
    const ahead = await mux().branchAhead(path, task.branch);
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
