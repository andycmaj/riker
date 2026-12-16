// ghdash (the PR dashboard) on the Canvas, in place of the task's chat or
// agent terminal: one embedded terminal per task, on one of its PRs. q in
// ghdash or the key again on that PR gives the Canvas back; the key on
// another of its PRs moves the dashboard there.

import { existsSync } from "node:fs";
import { useFocus } from "@andycmaj/opentui-app";
import { useToast } from "../context/toast";
import { useRiker, ViewMode } from "../context/riker";
import { useTerminals } from "../context/terminals";
import { taskPr, type PrRef } from "@riker/core/pr";
import { baseKey } from "@riker/core/rail";
import { taskRef } from "@riker/core/rows";
import type { TaskRow } from "@riker/core/types";

export const prDashId = (taskId: number) => `ghdash-${taskId}`;

export function usePrDash() {
  const riker = useRiker();
  const terminals = useTerminals();
  const { setActivePane } = useFocus();
  const { showToast } = useToast();

  function closeOthers(keep: number | null) {
    for (const t of terminals.list()) {
      if (t.kind === "ghdash" && t.taskId !== keep) {
        terminals.close(t.id);
      }
    }
  }

  // The PR each task's dashboard shows, so the key knows open from move.
  const showing = new Map<number, string>();

  function togglePrDash(task: TaskRow, which?: PrRef): false | void {
    const pr = which ?? taskPr(riker.store, task);
    if (!pr) {
      return false;
    }
    const id = prDashId(task.id);
    if (terminals.get(id)?.running) {
      terminals.close(id);
      if (showing.get(task.id) === pr.url) {
        return;
      }
    }
    // Bun.which reads the PATH the process started with unless handed one.
    const bin = Bun.which("ghdash", { PATH: process.env.PATH ?? "" });
    if (!bin) {
      showToast("ghdash is not on PATH", 4000, "error");
      return;
    }
    riker.setMode(ViewMode.chat);
    // The cursor stays on the PR row it was opened from, so the key on the
    // next PR row is one j away.
    const cursor = riker.cursorKey();
    riker.select(
      cursor && baseKey(cursor) === `t${task.id}` ? cursor : `t${task.id}`,
    );
    closeOthers(task.id);
    showing.set(task.id, pr.url);
    terminals.open({
      id,
      title: `${taskRef(task.id)} ${pr.repo}#${pr.number}`,
      kind: "ghdash",
      taskId: task.id,
      argv: [bin, pr.url],
      // ghdash reads the local checkout for history when it has one.
      cwd:
        task.worktree && existsSync(task.worktree) ? task.worktree : undefined,
      onExit: (code) => {
        // Gone already: closed from here (the key, the selection moving on), or
        // a newer one runs under the same id.
        const state = terminals.get(id);
        if (!state || state.running) {
          return;
        }
        terminals.close(id);
        if (code) {
          showToast(`ghdash exited ${code}`, 4000, "error");
        }
        if (riker.selectedKey() === `t${task.id}`) {
          setActivePane("canvas");
        }
      },
    });
    setTimeout(() => setActivePane("canvas"), 0);
  }

  return { togglePrDash, closeOthers };
}
