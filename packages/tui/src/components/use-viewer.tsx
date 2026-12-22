// The embedded terminal on a coding task: a tmux client linked to the
// task's window. Closing it detaches, and the claude keeps running.

import { createEffect, createSignal } from "solid-js";
import { useToast } from "../context/toast";
import { useRiker } from "../context/riker";
import { useTerminals, type TermState } from "../context/terminals";
import { taskRef } from "@riker/core/rows";
import { inTmux } from "@riker/core/driver";

// Both modes mount the actions; one viewer attach per task at a time.
const attaching = new Set<number>();
// Tasks whose window Riker runs in (no viewer for those), told once.
const refused = new Set<number>();

export const viewerId = (taskId: number) => `view-${taskId}`;

// Live tasks whose viewer could not open (refused, or no window yet): their
// Canvas shows the tabs rather than waiting on a viewer that will not come.
const [unviewable, setUnviewable] = createSignal<ReadonlySet<number>>(
  new Set(),
);

function markViewable(taskId: number, ok: boolean): void {
  if (unviewable().has(taskId) === !ok) {
    return;
  }
  setUnviewable((s) => {
    const out = new Set(s);
    if (ok) {
      out.delete(taskId);
    } else {
      out.add(taskId);
    }
    return out;
  });
}

export function viewerUnavailable(taskId: number): boolean {
  return unviewable().has(taskId);
}

// The warning about the tmux server is said once a run.
let warned = false;

// Viewers that should go: any but the shown task's, and any whose claude
// ended. A hidden one stays a client of the task's window at its old size,
// and two sizes on one window is what hangs tmux 3.7 (mux.viewerMayHang).
// Showing a task again attaches a fresh one.
export function viewersToClose(
  terms: readonly TermState[],
  shownTaskId: number | null,
  live: (taskId: number) => boolean,
): string[] {
  return terms
    .filter((t) => t.kind === "agent" && t.taskId !== undefined)
    .filter((t) => t.taskId !== shownTaskId || !live(t.taskId as number))
    .map((t) => t.id);
}

export function useViewer() {
  const riker = useRiker();
  const terminals = useTerminals();
  const { showToast } = useToast();
  const desk = riker.desk;

  async function attachViewer(taskId: number): Promise<boolean> {
    if (terminals.forTask(taskId)?.running) {
      return true;
    }
    if (attaching.has(taskId)) {
      return false;
    }
    attaching.add(taskId);
    try {
      const viewer = await riker.track(() => desk.viewer(taskId));
      markViewable(taskId, Boolean(viewer && !("refused" in viewer)));
      if (viewer && "refused" in viewer) {
        if (!refused.has(taskId)) {
          showToast(viewer.refused, 6000, "error");
        }
        refused.add(taskId);
        return false;
      }
      if (!viewer || terminals.forTask(taskId)?.running) {
        return Boolean(viewer);
      }
      // The task stopped being shown while tmux answered: a viewer now
      // would only be closed again (RIKER-0934).
      if (riker.selectedKey() !== `t${taskId}`) {
        return false;
      }
      if (viewer.warning && !warned) {
        showToast(viewer.warning, 10000, "error");
      }
      if (viewer.warning) {
        warned = true;
      }
      const id = viewerId(taskId);
      terminals.close(id);
      terminals.open({
        id,
        title: taskRef(taskId),
        kind: "agent",
        taskId,
        argv: viewer.argv,
      });
      return true;
    } finally {
      attaching.delete(taskId);
    }
  }

  // Keeps the Canvas's terminal in step with tmux: a live claude on the
  // selected task gets a viewer, and every other viewer goes.
  createEffect(() => {
    const item = riker.selected();
    const task = item?.type === "task" ? item.task : null;
    const live = (taskId: number) => {
      const row = riker.task(taskId);
      return Boolean(row && riker.isLive(row));
    };
    for (const id of viewersToClose(terminals.list(), task?.id ?? null, live)) {
      terminals.close(id);
    }
    if (task && inTmux(riker.store, task) && riker.isLive(task)) {
      riker.spawn("attachViewer", () => attachViewer(task.id));
    }
  });

  return { attachViewer };
}
