import { describe, expect, test } from "bun:test";
import {
  graphicsAnswer,
  graphicsProbe,
  PROBE_ID,
  probeGraphics,
  type ProbeHost,
} from "../src/terminal/graphics";
import { forTmux } from "../src/terminal/handoff";

const OK = `\x1b_Gi=${PROBE_ID};OK\x1b\\`;
const REFUSED = `\x1b_Gi=${PROBE_ID};ENOTSUPPORTED:no graphics\x1b\\`;
const DA1 = "\x1b[?62;22c";

// A terminal that answers each probe with the given replies.
function fakeHost(replies: string[], tmux = false) {
  const written: string[] = [];
  let listener: ((sequence: string) => boolean) | null = null;
  const taken: boolean[] = [];
  const host: ProbeHost = {
    tmux,
    write: (data) => {
      written.push(data);
      queueMicrotask(() => {
        for (const reply of replies) {
          taken.push(listener?.(reply) ?? false);
        }
      });
    },
    listen: (fn) => {
      listener = fn;
      return () => {
        listener = null;
      };
    },
  };
  return {
    host,
    written,
    taken,
    listening: () => listener !== null,
  };
}

describe("graphicsProbe", () => {
  test("is a graphics query then DA1, wrapped for tmux", () => {
    const plain = graphicsProbe(false);
    expect(plain).toStartWith(`\x1b_Gi=${PROBE_ID},a=q`);
    expect(plain).toEndWith("\x1b\\\x1b[c");
    expect(graphicsProbe(true)).toBe(forTmux(plain));
  });
});

describe("graphicsAnswer", () => {
  test("waits for DA1, then says whether the query was answered OK", () => {
    expect(graphicsAnswer(OK)).toBeNull();
    expect(graphicsAnswer(OK + DA1)).toBe(true);
    expect(graphicsAnswer(DA1)).toBe(false);
    expect(graphicsAnswer(REFUSED + DA1)).toBe(false);
  });
});

describe("probeGraphics", () => {
  test("a terminal that answers OK draws kitty graphics", async () => {
    const t = fakeHost([OK, DA1]);
    expect(await probeGraphics(t.host)).toBe(true);
    expect(t.written).toEqual([graphicsProbe(false)]);
    expect(t.listening()).toBe(false);
  });

  test("a terminal that answers DA1 alone, or refuses, does not", async () => {
    expect(await probeGraphics(fakeHost([DA1]).host)).toBe(false);
    expect(await probeGraphics(fakeHost([REFUSED, DA1]).host)).toBe(false);
  });

  test("in tmux the probe goes wrapped", async () => {
    const t = fakeHost([OK, DA1], true);
    expect(await probeGraphics(t.host)).toBe(true);
    expect(t.written).toEqual([forTmux(graphicsProbe(false))]);
  });

  test("no answer is no, and the listener goes", async () => {
    const t = fakeHost([]);
    expect(await probeGraphics(t.host, 10)).toBe(false);
    expect(t.listening()).toBe(false);
  });

  test("takes only its own replies, leaving keys to the app", async () => {
    const t = fakeHost(["j", OK, "\x1b[A", DA1]);
    expect(await probeGraphics(t.host)).toBe(true);
    expect(t.taken).toEqual([false, true, false, true]);
  });

  test("a write that throws is no", async () => {
    const t = fakeHost([OK, DA1]);
    t.host.write = () => {
      throw new Error("closed");
    };
    expect(await probeGraphics(t.host)).toBe(false);
    expect(t.listening()).toBe(false);
  });
});
