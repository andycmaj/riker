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
