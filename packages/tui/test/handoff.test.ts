import { describe, expect, test } from "bun:test";
import {
  DELETE_IMAGES,
  detachAt,
  forTmux,
  Handoff,
  REDRAW_MS,
  ScreenModes,
  type HandoffHost,
} from "../src/terminal/handoff";

// What terminal-browser writes as it starts, graphics left out.
const BROWSER_START =
  "\x1b[?1049h\x1b[?25l\x1b[?1003h\x1b[?1006h\x1b[?1004h\x1b[?2004h" +
  "\x1b[?2048h\x1b[>1u\x1b[<u\x1b[>27u\x1b[>4;2m\x1b[?2026h\x1b[H\x1b[?2026l";

describe("detachAt", () => {
  test("finds ctrl+\\ in each keyboard mode", () => {
    expect(detachAt("ab\x1c")).toBe(2);
    expect(detachAt("\x1b[92;5u")).toBe(0);
    expect(detachAt("x\x1b[92;5:1u")).toBe(1);
    expect(detachAt("\x1b[27;5;92~")).toBe(0);
  });

  test("a release, another key or plain text is not it", () => {
    expect(detachAt("\x1b[92;5:3u")).toBe(-1);
    expect(detachAt("\x1b[92u")).toBe(-1);
    expect(detachAt("\x1b[113;5u")).toBe(-1);
    expect(detachAt("hello")).toBe(-1);
  });
});

describe("ScreenModes", () => {
  test("restore puts the alt screen first, then the modes and key flags", () => {
    const modes = new ScreenModes();
    modes.feed(BROWSER_START);
    expect(modes.restore()).toBe(
      "\x1b[?1049h\x1b[?25l\x1b[?1003h\x1b[?1006h\x1b[?1004h\x1b[?2004h" +
        "\x1b[?2048h\x1b[>27u\x1b[>4;2m",
    );
  });

  test("reset pops the key flags, deletes images and leaves the alt screen last", () => {
    const modes = new ScreenModes();
    modes.feed(BROWSER_START);
    expect(modes.reset(false)).toBe(
      "\x1b[<1u\x1b[>4m" +
        DELETE_IMAGES +
        "\x1b[?2048l\x1b[?2004l\x1b[?1004l\x1b[?1006l\x1b[?1003l\x1b[?25h" +
        "\x1b[?1049l",
    );
  });

  test("inside tmux the image delete goes through its passthrough", () => {
    const modes = new ScreenModes();
    expect(modes.reset(true)).toBe(forTmux(DELETE_IMAGES));
    expect(forTmux("\x1b_Ga=d\x1b\\")).toBe(
      "\x1bPtmux;\x1b\x1b_Ga=d\x1b\x1b\\\x1b\\",
    );
  });

  test("a sequence split across chunks is read whole", () => {
    const modes = new ScreenModes();
    modes.feed("\x1b[?10");
    modes.feed("49h\x1b[");
    modes.feed(">8u");
    expect(modes.restore()).toBe("\x1b[?1049h\x1b[>8u");
  });

  test("a mode turned off again is not restored", () => {
    const modes = new ScreenModes();
    modes.feed("\x1b[?1016h\x1b[?1016l\x1b[?2026h\x1b[?2026l");
    expect(modes.restore()).toBe("");
    expect(modes.reset(false)).toBe(DELETE_IMAGES);
  });
});

function fakes(size = { cols: 120, rows: 40 }) {
  const log: string[] = [];
  const written: string[] = [];
  const typed: string[] = [];
  const resized: string[] = [];
  let listener: ((data: Buffer) => void) | null = null;
  let onResize: (() => void) | null = null;
  const host: HandoffHost = {
    suspend: () => log.push("suspend"),
    resume: () => log.push("resume"),
    input: {
      setRawMode: (on) => log.push(`raw ${on}`),
      on: (_e, fn) => (listener = fn),
      off: (_e, fn) => {
        if (listener === fn) {
          listener = null;
        }
      },
      resume: () => log.push("input on"),
      pause: () => log.push("input off"),
    },
    write: (data) =>
      written.push(
        typeof data === "string" ? data : new TextDecoder().decode(data),
      ),
    size: () => size,
    onResize: (fn) => {
      onResize = fn;
      return () => (onResize = null);
    },
    tmux: false,
  };
  let pty = { cols: 120, rows: 40 };
  const target = {
    write: (data: string) => typed.push(data),
    resize: (cols: number, rows: number) => {
      pty = { cols, rows };
      resized.push(`${cols}x${rows}`);
    },
    size: () => pty,
  };
  return {
    host,
    target,
    log,
    written,
    typed,
    resized,
    type: (text: string) => listener?.(Buffer.from(text)),
    listening: () => listener !== null,
    resize: () => onResize?.(),
  };
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe("Handoff", () => {
  test("start-up output waits for the first attach, then goes out whole", () => {
    const f = fakes();
    const handoff = new Handoff(f.host, f.target);
    handoff.output(bytes(BROWSER_START));
    handoff.output(bytes("frame"));
    expect(f.written).toEqual([]);
    handoff.start(() => {});
    expect(f.log).toEqual(["suspend", "raw true", "input on"]);
    expect(f.written.join("")).toBe(`${BROWSER_START}frame`);
    handoff.output(bytes("live"));
    expect(f.written.at(-1)).toBe("live");
  });

  test("keys go to the program until ctrl+\\, which hands the screen back", () => {
    const f = fakes();
    const handoff = new Handoff(f.host, f.target);
    handoff.output(bytes(BROWSER_START));
    const detached: string[] = [];
    handoff.start(() => detached.push(f.log.at(-1)!));
    f.type("abc");
    f.type("de\x1cfg");
    expect(f.typed).toEqual(["abc", "de"]);
    expect(f.listening()).toBe(false);
    // Riker draws again before it is told.
    expect(detached).toEqual(["resume"]);
    expect(handoff.attached).toBe(false);
    expect(f.written.at(-1)).toStartWith("\x1b[<1u");
    expect(f.written.at(-1)).toEndWith("\x1b[?1049l");
  });

  test("output while detached is dropped, and the next attach restores and redraws", async () => {
    const f = fakes();
    const handoff = new Handoff(f.host, f.target);
    handoff.output(bytes(BROWSER_START));
    const end = handoff.start(() => {});
    end();
    end();
    expect(f.log.filter((l) => l === "resume")).toHaveLength(1);
    const before = f.written.length;
    handoff.output(bytes("hidden frame"));
    expect(f.written).toHaveLength(before);
    handoff.start(() => {});
    expect(f.written.at(-1)).toStartWith("\x1b[?1049h");
    expect(f.written.join("")).not.toContain("hidden frame");
    // Same size: one row less, then back, so it draws again.
    expect(f.resized).toEqual(["120x39"]);
    await Bun.sleep(REDRAW_MS * 2);
    expect(f.resized).toEqual(["120x39", "120x40"]);
  });

  test("the program follows the real terminal's size while attached", () => {
    const size = { cols: 100, rows: 30 };
    const f = fakes(size);
    const handoff = new Handoff(f.host, f.target);
    handoff.start(() => {});
    expect(f.resized).toEqual(["100x30"]);
    size.cols = 90;
    f.resize();
    expect(f.resized).toEqual(["100x30", "90x30"]);
    handoff.end();
    size.cols = 80;
    f.resize();
    expect(f.resized).toEqual(["100x30", "90x30"]);
  });
});
