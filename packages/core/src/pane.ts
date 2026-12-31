// Runs a command in a split of the caller's own tmux window. A diff viewer an
// agent opens (revdiff) then shows wherever that window does, Riker's viewer
// included; tmux would otherwise put a window of its own in the session, or a
// popup on whichever client it picks.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plainRunner, sleep, type Timers } from "./runner";
import type { Seams } from "./seams";

export interface PaneRun {
  paneId: string;
  cwd: string;
  argv: string[];
  zoom: boolean;
  wait: boolean;
  pollMs?: number;
  aliveMs?: number;
}

// The exit file says a finished command; only a pane killed before it
// finished needs tmux, which costs a process spawn, so that is asked less.
const ALIVE_MS = 3_000;

export interface PaneResult {
  paneId: string;
  // Only when waited on; a pane killed before its command finished is 1.
  exitCode: number | null;
}

export async function runInPane(
  seams: Pick<Seams, "mux">,
  run: PaneRun,
  timers: Timers = plainRunner(),
): Promise<PaneResult> {
  const split = {
    paneId: run.paneId,
    cwd: run.cwd,
    argv: run.argv,
    zoom: run.zoom,
  };
  if (!run.wait) {
    const paneId = await seams.mux.splitPane(split);
    return { paneId, exitCode: null };
  }
  const dir = mkdtempSync(join(tmpdir(), "riker-pane-"));
  const exitFile = join(dir, "exit");
  try {
    const paneId = await seams.mux.splitPane({ ...split, exitFile });
    const pollMs = run.pollMs ?? 300;
    const aliveEvery = Math.max(
      1,
      Math.round((run.aliveMs ?? ALIVE_MS) / pollMs),
    );
    for (let polls = 1; ; polls++) {
      const code = readExit(exitFile);
      if (code !== null) {
        return { paneId, exitCode: code };
      }
      if (polls % aliveEvery === 0 && !(await seams.mux.paneAlive(paneId))) {
        return { paneId, exitCode: readExit(exitFile) ?? 1 };
      }
      await sleep(timers, pollMs);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Null until the command has finished writing it: echo writes the code and
// its newline in one go, so a file without the newline is still being made.
function readExit(file: string): number | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  if (!text.endsWith("\n")) {
    return null;
  }
  const code = Number(text.trim());
  return Number.isInteger(code) && text.trim() !== "" ? code : 1;
}
