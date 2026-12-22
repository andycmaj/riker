// A shell or nvim beside a task's agent, in the task's checkout, so the owner
// can look at or edit it without leaving Riker. It is a split of the agent's
// own window, so it shows wherever that window does (the Canvas's viewer
// too). One per window: asked again, the pane already there gets the keys,
// whichever program it runs. It closes when its program exits, which leaves
// the agent's pane alone. A task with no window gets the program on the
// Canvas instead.

import { existsSync, mkdirSync } from "node:fs";
import { paths } from "./paths";
import { liveWindow } from "./projects";
import type { Seams } from "./seams";
import { type Store, taskRef } from "./store";
import type { TaskRow } from "./types";

export const SideProgram = {
  shell: "shell",
  nvim: "nvim",
} as const;
export type SideProgram = (typeof SideProgram)[keyof typeof SideProgram];

// The tag the side pane carries in its window (@riker_side).
export const SIDE_TAG = "side";

export type SideOpen =
  | { type: "pane"; text: string }
  | { type: "terminal"; text: string; argv: string[]; cwd: string }
  | { type: "failed"; text: string };

// The login shell the owner set, through sh so $SHELL is read where the
// pane runs (tmux's server or the PTY), not in Riker.
export function sideArgv(program: SideProgram): string[] {
  return program === SideProgram.nvim
    ? ["nvim"]
    : ["/bin/sh", "-c", 'exec "${SHELL:-/bin/sh}" -l'];
}

// The task's checkout, else where its last session ran, else its work folder.
export function sideCwd(store: Store, task: TaskRow): string {
  if (task.worktree && existsSync(task.worktree)) {
    return task.worktree;
  }
  const cwd = store.latestSession(task.id)?.cwd;
  if (cwd && existsSync(cwd)) {
    return cwd;
  }
  const dir = paths.work(task.id);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export async function openSidePane(
  store: Store,
  seams: Pick<Seams, "mux">,
  taskId: number,
  program: SideProgram,
): Promise<SideOpen> {
  const task = store.getTask(taskId);
  if (!task) {
    return { type: "failed", text: `no task ${taskRef(taskId)}` };
  }
  const cwd = sideCwd(store, task);
  const argv = sideArgv(program);
  const window = await liveWindow(seams, taskId);
  if (!window) {
    return {
      type: "terminal",
      text: `${taskRef(taskId)}: no agent window, so ${program} opens on the Canvas`,
      argv,
      cwd,
    };
  }
  const open = await seams.mux.taggedPane(window, SIDE_TAG);
  if (open) {
    await seams.mux.selectPane(open);
    return {
      type: "pane",
      text: `${taskRef(taskId)}: the pane beside the agent is already open`,
    };
  }
  await seams.mux.splitPane({
    paneId: window,
    cwd,
    argv,
    zoom: false,
    side: true,
    tag: SIDE_TAG,
  });
  return {
    type: "pane",
    text: `${taskRef(taskId)}: ${program} beside the agent (exit it to close)`,
  };
}
