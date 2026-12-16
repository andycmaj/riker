// A cursor move on the rail may only rewrite the rows whose look changed:
// the one it left and the one it lands on. Every row rewritten on each key
// made j/k lag in proportion to the rail's length, and each rewrite marks
// the layout dirty.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TextBuffer } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import { type Store, taskRef } from "@riker/core/store";
import { frozenClock } from "@riker/core/test/support/clock";

let store: Store;

frozenClock();

let destroy: (() => void) | undefined;
let home: string | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

type Setter = (...args: unknown[]) => unknown;

// Every write of a text buffer's content since the last reset.
function countWrites() {
  const proto = TextBuffer.prototype as unknown as Record<string, Setter>;
  const names = ["setText", "setStyledText"];
  const orig = names.map((n) => proto[n]);
  let writes = 0;
  names.forEach((n, i) => {
    proto[n] = function (this: unknown, ...args: unknown[]) {
      writes++;
      return orig[i].apply(this, args);
    };
  });
  restore = () => {
    names.forEach((n, i) => {
      proto[n] = orig[i];
    });
    restore = undefined;
  };
  return {
    writes: () => writes,
    reset: () => {
      writes = 0;
    },
  };
}

// The writes each of a run of j presses made, on a rail with `extra` more
// open tasks than the demo day's.
async function writesPerKey(extra: number): Promise<number[]> {
  home = mkdtempSync(join(tmpdir(), "riker-rail-cursor-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  for (let i = 0; i < extra; i++) {
    store.createTask({
      title: `Filler task ${i}`,
      kind: "general",
      channel: "owner",
    });
  }
  const setup = await testRender(() => <App engine={engine} />, {
    width: 140,
    height: 45,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async () => {
    await Bun.sleep(40);
    await setup.renderOnce();
  };
  for (let i = 0; i < 3; i++) {
    await settle();
  }
  const count = countWrites();
  const out: number[] = [];
  for (let i = 0; i < 6; i++) {
    count.reset();
    setup.mockInput.pressKey("j");
    await setup.renderOnce();
    out.push(count.writes());
  }
  restore?.();
  destroy();
  destroy = undefined;
  rmSync(home, { recursive: true, force: true });
  home = undefined;
  return out;
}

test("a cursor move rewrites as many text buffers on a long rail as on a short one", async () => {
  const short = await writesPerKey(0);
  const long = await writesPerKey(80);
  const most = (xs: number[]) => Math.max(...xs);
  // The row it left, the one it lands on, and what else follows the cursor
  // (the footer's keys): under twenty, on any length of rail.
  expect(most(long)).toBeLessThan(30);
  expect(most(long)).toBeLessThanOrEqual(most(short) + 4);
}, 30_000);

// The rows the highlight covers, by line: a cell in the title's column
// whose background is not the rail's own.
function litLines(
  spans: { spans: { text: string; bg: { equals(o: unknown): boolean } }[] }[],
): number[] {
  const COL = 12;
  const bgAt = (line: number) => {
    let x = 0;
    for (const s of spans[line].spans) {
      if (COL < x + s.text.length) {
        return s.bg;
      }
      x += s.text.length;
    }
    return null;
  };
  const bgs = spans.map((_, i) => bgAt(i));
  const plain = bgs.find(
    (bg) => bg && bgs.filter((o) => o && bg.equals(o)).length > 10,
  );
  return bgs.flatMap((bg, i) => (bg && plain && !bg.equals(plain) ? [i] : []));
}

test("the highlight follows the cursor and leaves the row it left", async () => {
  home = mkdtempSync(join(tmpdir(), "riker-rail-cursor-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const setup = await testRender(() => <App engine={engine} />, {
    width: 140,
    height: 45,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async () => {
    await Bun.sleep(40);
    await setup.renderOnce();
  };
  for (let i = 0; i < 3; i++) {
    await settle();
  }
  const lit = () => litLines(setup.captureSpans().lines);
  const seen = [lit()];
  for (const key of ["j", "j", "k"]) {
    setup.mockInput.pressKey(key);
    await settle();
    seen.push(lit());
  }
  for (const lines of seen) {
    expect(lines.length).toBeGreaterThan(0);
  }
  expect(seen[1]).not.toEqual(seen[0]);
  expect(seen[2]).not.toEqual(seen[1]);
  expect(seen[3]).toEqual(seen[1]);
});
