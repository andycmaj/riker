// An idle agent that left something running: a build, a test run, a watcher
// it started with run_in_background. Claude runs each of its shells as a
// child of its own process, `zsh -c source ~/.claude/shell-snapshots/...`;
// while a turn runs that is its foreground Bash call too, but once the turn
// is over the only ones left are background ones, and claude wakes the agent
// when one ends. So an idle agent with such a child will resume on its own,
// and its task reads "agent waiting on background" (Lane.background), not
// plain idle (docs/rail-status-design.md).

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeDir } from "./capabilities";
import type { Store } from "./store";
import { AgentState, SessionKind } from "./types";

// A shell claude started: its command line sources a shell snapshot.
const SHELL = /\/\.claude\/shell-snapshots\/snapshot-/;

export interface Proc {
  pid: number;
  ppid: number;
  args: string;
}

// Where the facts come from, swapped in tests: claude's session id -> its
// pid, and the process table.
export interface BackgroundSource {
  claudePids(): Map<string, number>;
  processes(): Proc[];
}

export function realBackgroundSource(): BackgroundSource {
  return {
    claudePids: () => claudePids(),
    processes: processTable,
  };
}

// Session id -> pid, from each running claude's ~/.claude/sessions/<pid>.json.
export function claudePids(
  dir = join(claudeDir(), "sessions"),
): Map<string, number> {
  const out = new Map<string, number>();
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return out;
  }
  for (const file of files) {
    try {
      const raw = JSON.parse(readFileSync(join(dir, file), "utf8")) as {
        sessionId?: unknown;
        pid?: unknown;
      };
      if (typeof raw.sessionId === "string" && typeof raw.pid === "number") {
        out.set(raw.sessionId, raw.pid);
      }
    } catch {
      // gone between the listing and the read, or half written
    }
  }
  return out;
}

function processTable(): Proc[] {
  const r = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,args="], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const out: Proc[] = [];
  for (const line of r.stdout.toString().split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (m) {
      out.push({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] });
    }
  }
  return out;
}

// How many shells each claude pid has running.
export function shellCounts(procs: Proc[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const p of procs) {
    if (SHELL.test(p.args)) {
      counts.set(p.ppid, (counts.get(p.ppid) ?? 0) + 1);
    }
  }
  return counts;
}

// Sets each live tmux agent's task to the number of background shells its
// claude has running while it is idle, and back to 0 otherwise. Only idle
// counts: while a turn runs, its own Bash call is a shell too. Pass
// sessionIds to check only those (the stop hook checks its own). Returns
// the tasks it changed.
export function checkBackground(
  store: Store,
  source: BackgroundSource = realBackgroundSource(),
  sessionIds?: string[],
): number[] {
  const sessions = store
    .liveSessions()
    .filter(
      (s) =>
        s.kind === SessionKind.tmux &&
        (!sessionIds || sessionIds.includes(s.id)),
    );
  if (sessions.length === 0) {
    return [];
  }
  // Only idle sessions need the process table.
  const anyIdle = sessions.some((s) => {
    const task = store.getTask(s.task_id);
    return task?.agent_state === AgentState.idle;
  });
  const pids = anyIdle ? source.claudePids() : new Map<string, number>();
  const counts = anyIdle ? shellCounts(source.processes()) : new Map();
  // A task counts every live session's shells (one, nearly always).
  const perTask = new Map<number, number>();
  for (const s of sessions) {
    const task = store.getTask(s.task_id);
    if (!task) {
      continue;
    }
    const pid = pids.get(s.id);
    const n =
      task.agent_state === AgentState.idle && pid ? (counts.get(pid) ?? 0) : 0;
    perTask.set(task.id, (perTask.get(task.id) ?? 0) + n);
  }
  const changed: number[] = [];
  for (const [taskId, n] of perTask) {
    if ((store.getTask(taskId)?.agent_background ?? 0) !== n) {
      store.updateTask(taskId, { agent_background: n });
      changed.push(taskId);
    }
  }
  return changed;
}
