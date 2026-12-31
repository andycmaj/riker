import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import type { Timers } from "../src/runner";
import {
  isVim,
  VIM_FOCUS_TIMING,
  vimInForeground,
  VimFocus,
} from "../src/vim-keys";
import { runTimers } from "./support/timers";

test("vim and nvim by any path are vim; other programs are not", () => {
  expect(isVim("nvim")).toBe(true);
  expect(isVim("/opt/homebrew/bin/nvim")).toBe(true);
  expect(isVim("./vim")).toBe(true);
  expect(isVim("view")).toBe(true);
  expect(isVim("claude")).toBe(false);
  expect(isVim("nvim-qt")).toBe(false);
  expect(isVim("revdiff")).toBe(false);
});

test("vim has the keys only in the terminal's foreground group", () => {
  // claude's ctrl+g: the editor shares claude's group, which tmux names.
  expect(vimInForeground("Ss   -zsh\nS+   claude\nS+   nvim\n")).toBe(true);
  // Suspended with ctrl+z: the shell has the keys back.
  expect(vimInForeground("Ss+  -zsh\nT    nvim\n")).toBe(false);
  expect(vimInForeground("Ss+  -zsh\nS+   ghdash\n")).toBe(false);
  expect(vimInForeground("S+   /Applications/My Tools/nvim\n")).toBe(true);
  expect(vimInForeground("")).toBe(false);
});

// Each ask is a ps spawn, so these count how often an attached terminal
// asks: every 5 s, every 500 ms while vim has the keys, and on a key when
// the last answer is 500 ms old.
function attached(timers: Timers, vim: boolean) {
  const seen = { vim, asks: 0, flushed: 0 };
  const ask = async () => {
    seen.asks++;
    return seen.vim;
  };
  const focus = new VimFocus(
    ask,
    () => seen.flushed++,
    VIM_FOCUS_TIMING,
    timers,
  );
  return { seen, focus };
}

// Lets an answer under way land, with no time passing.
const answered = TestClock.adjust(0);

test("an idle terminal asks once at attach, then every idleMs", () =>
  runTimers((timers) =>
    Effect.gen(function* () {
      const { seen } = attached(timers, false);
      yield* TestClock.adjust("4999 millis");
      expect(seen.asks).toBe(1);
      yield* TestClock.adjust("1 millis");
      expect(seen.asks).toBe(2);
      yield* TestClock.adjust("5 seconds");
      expect(seen.asks).toBe(3);
    }),
  ));

test("keys read the last answer and ask again at most once per freshMs", () =>
  runTimers((timers) =>
    Effect.gen(function* () {
      const { seen, focus } = attached(timers, false);
      yield* TestClock.adjust("499 millis");
      for (let i = 0; i < 50; i++) {
        expect(focus.read()).toBe(false);
      }
      expect(seen.asks).toBe(1);
      yield* TestClock.adjust("1 millis");
      focus.read();
      yield* answered;
      focus.read();
      expect(seen.asks).toBe(2);
    }),
  ));

test("vim opened with no ask due: the next key asks, and a yes lets the held letter go", () =>
  runTimers((timers) =>
    Effect.gen(function* () {
      const { seen, focus } = attached(timers, false);
      yield* TestClock.adjust("500 millis");
      seen.vim = true;
      expect(focus.read()).toBe(false);
      yield* answered;
      expect(seen.flushed).toBe(1);
      expect(focus.read()).toBe(true);
    }),
  ));

test("while vim has the keys it is asked every vimMs, so its quitting is seen soon", () =>
  runTimers((timers) =>
    Effect.gen(function* () {
      const { seen, focus } = attached(timers, true);
      yield* TestClock.adjust("2 seconds");
      expect(seen.asks).toBe(5);
      seen.vim = false;
      yield* TestClock.adjust("500 millis");
      expect(seen.asks).toBe(6);
      expect(focus.read()).toBe(false);
      yield* TestClock.adjust("4999 millis");
      expect(seen.asks).toBe(6);
    }),
  ));

test("stopped, it asks no more and says no vim", () =>
  runTimers((timers) =>
    Effect.gen(function* () {
      const { seen, focus } = attached(timers, true);
      yield* answered;
      expect(focus.read()).toBe(true);
      focus.stop();
      expect(focus.read()).toBe(false);
      yield* TestClock.adjust("10 seconds");
      expect(seen.asks).toBe(1);
    }),
  ));
