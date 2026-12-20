// A full-screen handoff: while attached, a program gets the real terminal
// itself, not an emulated box. Riker stops drawing, its stdin and stdout are
// copied raw to and from the program's PTY, and only the detach key is kept.
// It is for programs whose output the emulator cannot show (terminal-browser
// draws with kitty graphics, which the emulator drops).
//
// The program sets terminal modes (alt screen, mouse, kitty keyboard) once,
// at start. Output while detached is dropped, so the modes it set are kept
// here, put back on each attach and turned off again on detach, before
// Riker draws again.

// ctrl+\ as each keyboard mode sends it: the plain byte, kitty's CSI u (a
// press; a repeat or release is not one) and xterm's modifyOtherKeys.
const DETACH = /\x1c|\x1b\[92(?::\d*)*;5(?::1)?u|\x1b\[27;5;92~/;

export function detachAt(input: string): number {
  return input.search(DETACH);
}

// tmux passes a sequence it does not know on to the outer terminal only
// inside its DCS envelope, with each ESC doubled, and only with
// allow-passthrough on.
export function forTmux(seq: string): string {
  return `\x1bPtmux;${seq.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;
}

// Every kitty image and placement on the screen.
export const DELETE_IMAGES = "\x1b_Ga=d,d=A\x1b\\";

const ALT_SCREEN = new Set([47, 1047, 1049]);
// On unless a program turns them off: the cursor and autowrap.
const DEFAULT_ON = new Set([25, 7]);

const PRIVATE_MODE = /\x1b\[\?([0-9;]+)([hl])/g;
const KITTY_KEYS = /\x1b\[([><=])([0-9;]*)u/g;
const MODIFY_OTHER_KEYS = /\x1b\[>4(?:;(\d*))?m/g;
const RESET = /\x1bc/g;
// A sequence cut off at the end of a chunk is read with the next.
const PARTIAL = /\x1b(?:\[[?><=]?[0-9;]*)?$/;

export class ScreenModes {
  private modes = new Map<number, boolean>();
  private keyFlags: number[] = [];
  private otherKeys: number | null = null;
  private tail = "";

  feed(chunk: string): void {
    const text = this.tail + chunk;
    const cut = text.match(PARTIAL);
    this.tail = cut ? cut[0] : "";
    const body = cut ? text.slice(0, cut.index) : text;
    if (RESET.test(body)) {
      this.modes.clear();
      this.keyFlags = [];
      this.otherKeys = null;
    }
    RESET.lastIndex = 0;
    for (const m of body.matchAll(PRIVATE_MODE)) {
      for (const p of (m[1] ?? "").split(";")) {
        const n = Number(p);
        // Latest last, so a replay sets them in the order they were set.
        this.modes.delete(n);
        this.modes.set(n, m[2] === "h");
      }
    }
    for (const m of body.matchAll(KITTY_KEYS)) {
      const [first = "", second = ""] = (m[2] ?? "").split(";");
      if (m[1] === ">") {
        this.keyFlags.push(Number(first || 0));
      } else if (m[1] === "<") {
        this.keyFlags.splice(-Math.max(1, Number(first || 1)));
      } else if (this.keyFlags.length > 0 && (second || "1") === "1") {
        this.keyFlags[this.keyFlags.length - 1] = Number(first || 0);
      }
    }
    for (const m of body.matchAll(MODIFY_OTHER_KEYS)) {
      const level = Number(m[1] || 0);
      this.otherKeys = level > 0 ? level : null;
    }
  }

  // What puts the program's screen back: its alt screen first, so the rest
  // lands on it.
  restore(): string {
    let out = "";
    for (const [n, on] of this.modes) {
      if (ALT_SCREEN.has(n) && on) {
        out += `\x1b[?${n}h`;
      }
    }
    for (const [n, on] of this.modes) {
      if (!ALT_SCREEN.has(n) && on !== DEFAULT_ON.has(n)) {
        out += `\x1b[?${n}${on ? "h" : "l"}`;
      }
    }
    for (const flags of this.keyFlags) {
      out += `\x1b[>${flags}u`;
    }
    if (this.otherKeys) {
      out += `\x1b[>4;${this.otherKeys}m`;
    }
    return out;
  }

  // What undoes it, its images too, leaving its alt screen last: kitty
  // keyboard flags and images belong to the screen they were set on.
  reset(tmux: boolean): string {
    let out = "";
    if (this.keyFlags.length > 0) {
      out += `\x1b[<${this.keyFlags.length}u`;
    }
    if (this.otherKeys) {
      out += "\x1b[>4m";
    }
    out += tmux ? forTmux(DELETE_IMAGES) : DELETE_IMAGES;
    for (const [n, on] of [...this.modes].reverse()) {
      if (!ALT_SCREEN.has(n) && on !== DEFAULT_ON.has(n)) {
        out += `\x1b[?${n}${on ? "l" : "h"}`;
      }
    }
    for (const [n, on] of this.modes) {
      if (ALT_SCREEN.has(n) && on) {
        out += `\x1b[?${n}l`;
      }
    }
    return out;
  }
}

// What a handoff needs of the app: its renderer, which stops and starts
// drawing, and the real terminal.
export interface HandoffHost {
  suspend(): void;
  resume(): void;
  input: {
    setRawMode?: (on: boolean) => unknown;
    on(event: "data", fn: (data: Buffer) => void): unknown;
    off(event: "data", fn: (data: Buffer) => void): unknown;
    resume(): unknown;
    pause(): unknown;
  };
  write(data: Uint8Array | string): void;
  size(): { cols: number; rows: number };
  onResize(fn: () => void): () => void;
  // Riker runs inside tmux: what tmux does not know goes through it wrapped.
  tmux: boolean;
}

// The program's side: its PTY.
export interface HandoffTarget {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  size(): { cols: number; rows: number };
}

// Output before the first attach (its start-up: the modes, the graphics
// probe) is kept up to this much and sent on attach; later output while
// detached is dropped.
export const STARTUP_BYTES = 4 * 1024 * 1024;

export const REDRAW_MS = 50;

export class Handoff {
  private readonly modes = new ScreenModes();
  private readonly decoder = new TextDecoder();
  private startup: Uint8Array[] | null = [];
  private startupBytes = 0;
  private active = false;
  private stop: (() => void) | null = null;

  constructor(
    private readonly host: HandoffHost,
    private readonly target: HandoffTarget,
  ) {}

  get attached(): boolean {
    return this.active;
  }

  // The program's output.
  output(data: Uint8Array): void {
    this.modes.feed(this.decoder.decode(data, { stream: true }));
    if (this.active) {
      this.host.write(data);
      return;
    }
    if (this.startup && this.startupBytes + data.length <= STARTUP_BYTES) {
      this.startup.push(data);
      this.startupBytes += data.length;
    }
  }

  // Gives the program the terminal until the detach key, when onDetach runs
  // after Riker draws again. Returns what ends it early (idempotent).
  start(onDetach: () => void): () => void {
    if (this.active) {
      return () => this.end();
    }
    this.active = true;
    const { host, target } = this;
    host.suspend();
    const onInput = (data: Buffer) => {
      const text = data.toString("utf8");
      const at = detachAt(text);
      if (at < 0) {
        target.write(text);
        return;
      }
      if (at > 0) {
        target.write(text.slice(0, at));
      }
      this.end();
      onDetach();
    };
    host.input.setRawMode?.(true);
    host.input.on("data", onInput);
    host.input.resume();
    const offResize = host.onResize(() => this.fit(false));
    this.stop = () => {
      host.input.off("data", onInput);
      host.input.pause();
      offResize();
    };
    if (this.startup) {
      for (const chunk of this.startup) {
        host.write(chunk);
      }
      this.startup = null;
      this.startupBytes = 0;
      this.fit(false);
    } else {
      host.write(this.modes.restore());
      // Its frames while detached went nowhere: a resize makes it draw again.
      this.fit(true);
    }
    return () => this.end();
  }

  end(): void {
    if (!this.active) {
      return;
    }
    this.active = false;
    this.stop?.();
    this.stop = null;
    this.host.write(this.modes.reset(this.host.tmux));
    this.host.resume();
  }

  // The second resize waits: a program reads its size when the signal
  // comes, and one already back to the old size reads as no change.
  private fit(redraw: boolean): void {
    const { cols, rows } = this.host.size();
    const now = this.target.size();
    if (cols !== now.cols || rows !== now.rows) {
      this.target.resize(cols, rows);
      return;
    }
    if (!redraw) {
      return;
    }
    this.target.resize(cols, Math.max(1, rows - 1));
    setTimeout(() => {
      if (this.active) {
        const size = this.host.size();
        this.target.resize(size.cols, size.rows);
      }
    }, REDRAW_MS);
  }
}
