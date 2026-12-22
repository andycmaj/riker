// ghdash (the PR dashboard) on the Canvas, in place of the task's chat or
// agent terminal: one embedded terminal per task, on one of its PRs, or
// one for a PR lens row no task has. q in ghdash or the key again on that
// PR gives the Canvas back; the key on another of its PRs moves the
// dashboard there. One dashboard runs at a time: it polls GitHub.

import { existsSync } from "node:fs";
import { useFocus } from "@andycmaj/opentui-app";
import { useToast } from "../context/toast";
import { useRiker, ViewMode } from "../context/riker";
import { useTerminals } from "../context/terminals";
import { taskPr, type PrRef } from "@riker/core/pr";
import { baseKey, type RailMinePr } from "@riker/core/rail";
import { taskRef } from "@riker/core/rows";
import type { TaskRow } from "@riker/core/types";

export const prDashId = (taskId: number) => `ghdash-${taskId}`;
// A PR lens row's own: its key is the PR's Subject key, never a number.
export const lensDashId = (prKey: string) => `ghdash-${prKey}`;

export function usePrDash() {
  const riker = useRiker();
  const terminals = useTerminals();
  const { setActivePane } = useFocus();
  const { showToast } = useToast();

  // Every dashboard but the one with this terminal id.
  function closeOthers(keep: string | null) {
    for (const t of terminals.list()) {
      if (t.kind === "ghdash" && t.id !== keep) {
        terminals.close(t.id);
      }
    }
  }

  // The PR each dashboard shows, so the key knows open from move.
  const showing = new Map<string, string>();

  // Closes the dashboard when it runs: true when it showed this PR, so the
  // key closes it rather than opening it again.
  function closed(id: string, url: string): boolean {
    if (!terminals.get(id)?.running) {
      return false;
    }
    terminals.close(id);
    return showing.get(id) === url;
  }

  function open(o: {
    id: string;
    title: string;
    url: string;
    taskId?: number;
    cwd?: string;
    // The row whose Canvas shows it, selected first.
    select: string;
  }) {
    // Bun.which reads the PATH the process started with unless handed one.
    const bin = Bun.which("ghdash", { PATH: process.env.PATH ?? "" });
    if (!bin) {
      showToast("ghdash is not on PATH", 4000, "error");
      return;
    }
    riker.setMode(ViewMode.chat);
    riker.select(o.select);
    closeOthers(o.id);
    showing.set(o.id, o.url);
    terminals.open({
      id: o.id,
      title: o.title,
      kind: "ghdash",
      taskId: o.taskId,
      argv: [bin, o.url],
      cwd: o.cwd,
      onExit: (code) => {
        // Gone already: closed from here (the key, the selection moving on), or
        // a newer one runs under the same id.
        const state = terminals.get(o.id);
        if (!state || state.running) {
          return;
        }
        terminals.close(o.id);
        if (code) {
          showToast(`ghdash exited ${code}`, 4000, "error");
        }
        if (riker.selectedKey() === baseKey(o.select)) {
          setActivePane("canvas");
        }
      },
    });
    setTimeout(() => setActivePane("canvas"), 0);
  }

  function togglePrDash(task: TaskRow, which?: PrRef): false | void {
    const pr = which ?? taskPr(riker.store, task);
    if (!pr) {
      return false;
    }
    const id = prDashId(task.id);
    if (closed(id, pr.url)) {
      return;
    }
    // The cursor stays on the PR row it was opened from, so the key on the
    // next PR row is one j away.
    const cursor = riker.cursorKey();
    open({
      id,
      title: `${taskRef(task.id)} ${pr.repo}#${pr.number}`,
      url: pr.url,
      taskId: task.id,
      // ghdash reads the local checkout for history when it has one.
      cwd:
        task.worktree && existsSync(task.worktree) ? task.worktree : undefined,
      select:
        cursor && baseKey(cursor) === `t${task.id}` ? cursor : `t${task.id}`,
    });
  }

  // A PR lens row no task has: its dashboard shows on that row's Canvas.
  function toggleLensDash(key: string, pr: RailMinePr) {
    const id = lensDashId(pr.key);
    if (closed(id, pr.url)) {
      return;
    }
    open({ id, title: `${pr.repo}#${pr.number}`, url: pr.url, select: key });
  }

  return { togglePrDash, toggleLensDash, closeOthers };
}
