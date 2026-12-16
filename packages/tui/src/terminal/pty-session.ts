// A child process on a pseudo-terminal (an agent's tmux client, $EDITOR,
// ghdash) rendered inside a pane. Kill ends the child and everything under
// it, and live sessions are killed when the app exits for any reason,
// including the terminal closing (SIGHUP), so nothing is left behind: a
// program may start helpers off the terminal, where no hangup reaches them
// (nvim's TUI runs its `nvim --embed` server in a session of its own), and
// a helper can wedge in its own exit, where SIGTERM does nothing more (an
// nvim plugin waiting forever on the way out), so what outlives a grace
// gets SIGKILL.

import type { Subprocess } from "bun";

// How long a process asked to stop (SIGTERM) has before SIGKILL.
export const KILL_GRACE_MS = 1500;
// How long the app's exit waits for its programs before leaving the rest
// to a reaper.
const EXIT_WAIT_MS = 100;

const live = new Set<PtySession>();
// Asked to stop, not yet past their grace: the app's exit reaps these too.
const ending = new Set<number>();
let hooksInstalled = false;

function installExitHooks(): void {
  if (hooksInstalled) {
    return;
  }
  hooksInstalled = true;
  // The app is going and its timers with it: a reaper of its own, deaf to
  // the signals that end the app, kills what is left after the grace.
  const killAll = () => {
    const asked = [...live].flatMap((session) => {
      const pids = session.treeSync();
      signal(pids, "SIGTERM");
      return pids;
    });
    let pids = [...new Set([...asked, ...ending])];
    const end = performance.now() + EXIT_WAIT_MS;
    while (pids.length > 0 && performance.now() < end) {
      Bun.sleepSync(10);
      pids = living(readSync(statOf(pids)));
    }
    if (pids.length === 0) {
      return;
    }
    Bun.spawn(
      [
        "sh",
        "-c",
        `trap '' HUP INT TERM; sleep ${KILL_GRACE_MS / 1000}; kill -9 ${pids.join(" ")} 2>/dev/null`,
      ],
      { stdio: ["ignore", "ignore", "ignore"] },
    ).unref();
  };
  process.on("exit", killAll);
  process.on("SIGHUP", () => {
    killAll();
    process.exit(129);
  });
}

function signal(pids: number[], sig: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, sig);
    } catch {
      // already gone
    }
  }
}

const TABLE = ["ps", "-A", "-o", "pid=,ppid="];
const statOf = (pids: number[]) => [
  "ps",
  "-o",
  "pid=,stat=",
  "-p",
  pids.join(","),
];

function readSync(argv: string[]): string {
  return Bun.spawnSync(argv, {
    stdout: "pipe",
    stderr: "ignore",
  }).stdout.toString();
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// From statOf: the ones still running. A zombie (ended, not yet reaped) is
// not: the app's own children stay zombies while its exit blocks.
function living(stats: string): number[] {
  const out: number[] = [];
  for (const line of stats.split("\n")) {
    const [pid, stat] = line.trim().split(/\s+/);
    if (pid && stat && !stat.startsWith("Z")) {
      out.push(Number(pid));
    }
  }
  return out;
}

// From TABLE: root and every process under it. The table is read once,
// before any signal: a parent killed first would hand its children to
// init, out of reach.
function tree(root: number, table: string): number[] {
  const children = new Map<number, number[]>();
  for (const line of table.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid && ppid) {
      children.set(ppid, [...(children.get(ppid) ?? []), pid]);
    }
  }
  const out = [root];
  for (let i = 0; i < out.length; i++) {
    out.push(...(children.get(out[i]!) ?? []));
  }
  return out;
}

export interface PtySessionOptions {
  cols: number;
  rows: number;
  cwd?: string;
  env?: Record<string, string>;
  onData: (data: Uint8Array) => void;
  onExit: (code: number | null) => void;
}

export class PtySession {
  private proc: Subprocess;
  exitCode: number | null = null;
  running = true;
  // Bun still delivers buffered output after kill, when the owner has
  // already torn down what it feeds.
  private killed = false;

  constructor(command: string[], options: PtySessionOptions) {
    installExitHooks();
    this.proc = Bun.spawn(command, {
      cwd: options.cwd,
      env: {
        ...process.env,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        ...options.env,
      },
      terminal: {
        cols: options.cols,
        rows: options.rows,
        data: (_terminal, data) => {
          if (!this.killed) {
            options.onData(data);
          }
        },
      },
    });
    live.add(this);
    void this.proc.exited.then((code) => {
      this.running = false;
      this.exitCode = code;
      live.delete(this);
      options.onExit(code);
    });
  }

  get pid(): number {
    return this.proc.pid;
  }

  write(data: string): void {
    if (this.running) {
      this.proc.terminal?.write(data);
    }
  }

  resize(cols: number, rows: number): void {
    if (this.running) {
      this.proc.terminal?.resize(cols, rows);
    }
  }

  kill(): void {
    if (this.killed) {
      return;
    }
    this.killed = true;
    if (this.running) {
      void this.end(this.proc.pid);
    }
  }

  // The table is read before the child is signalled, and the child is
  // signalled at once: a client left running a moment longer (tmux attach)
  // is still on its server when the caller moves on.
  private async end(root: number): Promise<void> {
    const pids = tree(root, readSync(TABLE));
    for (const pid of pids) {
      ending.add(pid);
    }
    signal(pids, "SIGTERM");
    await Bun.sleep(KILL_GRACE_MS);
    for (const pid of pids) {
      ending.delete(pid);
    }
    // SIGKILL to a zombie does nothing, so no need to tell one apart.
    signal(pids.filter(alive), "SIGKILL");
  }

  // The child and everything under it, read now, for the app's exit.
  treeSync(): number[] {
    return this.running ? tree(this.proc.pid, readSync(TABLE)) : [];
  }
}
