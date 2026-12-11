// A child process on a pseudo-terminal (an agent's tmux client, $EDITOR,
// ghdash) rendered inside a pane. Kill ends the child and everything under
// it, and live sessions are killed when the app exits for any reason,
// including the terminal closing (SIGHUP), so nothing is left behind: a
// program may start helpers off the terminal, where no hangup reaches them
// (nvim's TUI runs its `nvim --embed` server in a session of its own).

import type { Subprocess } from "bun";

const live = new Set<PtySession>();
let hooksInstalled = false;

function installExitHooks(): void {
  if (hooksInstalled) {
    return;
  }
  hooksInstalled = true;
  const killAll = () => {
    for (const session of live) {
      session.kill();
    }
  };
  process.on("exit", killAll);
  process.on("SIGHUP", () => {
    killAll();
    process.exit(129);
  });
}

// Every process under root, read from the process table at once: a parent
// killed first would hand its children to init, out of reach.
function descendants(root: number): number[] {
  const r = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const children = new Map<number, number[]>();
  for (const line of r.stdout.toString().split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid && ppid) {
      children.set(ppid, [...(children.get(ppid) ?? []), pid]);
    }
  }
  const out: number[] = [];
  const queue = [root];
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    for (const child of children.get(pid) ?? []) {
      out.push(child);
      queue.push(child);
    }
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
    this.killed = true;
    if (!this.running) {
      return;
    }
    const under = descendants(this.proc.pid);
    this.proc.kill();
    for (const pid of under) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
  }
}
