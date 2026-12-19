// Whether vim has the keys on a terminal: a process in the terminal's
// foreground group runs vim or nvim. Only then does an embedded terminal get
// k,j raw; everywhere else k,j typed fast goes back to the rail. Asked of the
// tty through ps, never tmux's pane_current_command, which names only the
// group's leader: the editor claude opens with ctrl+g runs in claude's group,
// so tmux says claude.

const VIM_NAMES = new Set([
  "vi",
  "vim",
  "nvim",
  "view",
  "vimdiff",
  "nvimdiff",
  "gvim",
  "mvim",
]);

export function isVim(command: string): boolean {
  const name = command.trim().split("/").pop() ?? "";
  return VIM_NAMES.has(name);
}

// From `ps -o stat=,comm=`: one process a line, its state (a + is the
// terminal's foreground group) then its command, which may hold spaces.
export function vimInForeground(table: string): boolean {
  return table.split("\n").some((line) => {
    const m = /^\s*(\S+)\s+(.+)$/.exec(line);
    return Boolean(m && m[1]!.includes("+") && isVim(m[2]!));
  });
}

async function ps(args: string[]): Promise<string | null> {
  try {
    const proc = Bun.spawn(["ps", ...args], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return out;
  } catch {
    return null;
  }
}

// A tty as tmux or ps names it: /dev/ttys012, ttys012, pts/3.
function bareTty(tty: string): string {
  return tty.trim().replace(/^\/dev\//, "");
}

export async function vimOnTty(tty: string): Promise<boolean> {
  const name = bareTty(tty);
  if (!name || name === "?" || name === "??") {
    return false;
  }
  const table = await ps(["-t", name, "-o", "stat=,comm="]);
  return table ? vimInForeground(table) : false;
}

// The controlling tty of a process (a PTY's child), or null without one.
export async function ttyOf(pid: number): Promise<string | null> {
  const out = (await ps(["-o", "tty=", "-p", String(pid)]))?.trim();
  return out && out !== "?" && out !== "??" ? out : null;
}

export interface VimFocusTiming {
  // A key reads the last answer, and asks again when it is older than this.
  freshMs: number;
  // The poll while vim does not have the keys: a key asks before it matters.
  idleMs: number;
  // The poll while vim has them, so k,j detaches again soon after vim quits.
  vimMs: number;
}

export const VIM_FOCUS_TIMING: VimFocusTiming = {
  freshMs: 500,
  idleMs: 5_000,
  vimMs: 500,
};

// Whether vim has an attached terminal's keys, kept fresh for the keys typed
// into it. Each ask is a ps (and a tmux call for an agent's window), so an
// idle terminal asks only every idleMs. A key answers from the last ask and
// starts another: an escape's first letter is held meanwhile, and onVim lets
// it go when the answer says vim. A late answer still beats a j typed after
// it, since ps answers in well under the time between two keys.
export class VimFocus {
  private vim = false;
  private askedAt = Number.NEGATIVE_INFINITY;
  private asking = false;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private ask: () => Promise<boolean>,
    private onVim: () => void,
    private timing: VimFocusTiming = VIM_FOCUS_TIMING,
  ) {
    this.refresh();
  }

  read(): boolean {
    if (Date.now() - this.askedAt >= this.timing.freshMs) {
      this.refresh();
    }
    return this.vim;
  }

  stop(): void {
    this.stopped = true;
    this.vim = false;
    clearTimeout(this.timer);
  }

  private refresh(): void {
    if (this.asking || this.stopped) {
      return;
    }
    this.asking = true;
    this.askedAt = Date.now();
    clearTimeout(this.timer);
    this.ask()
      .then((focused) => {
        if (this.stopped) {
          return;
        }
        this.vim = focused;
        if (focused) {
          this.onVim();
        }
      })
      .catch(() => {
        this.vim = false;
      })
      .finally(() => {
        this.asking = false;
        this.schedule();
      });
  }

  private schedule(): void {
    if (this.stopped) {
      return;
    }
    clearTimeout(this.timer);
    const ms = this.vim ? this.timing.vimMs : this.timing.idleMs;
    this.timer = setTimeout(() => this.refresh(), ms);
  }
}
