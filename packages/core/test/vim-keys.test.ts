import { afterEach, expect, test } from "bun:test";
import { isVim, vimInForeground, VimFocus } from "@riker/core/vim-keys";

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

// Each ask is a ps spawn, so these count how often an attached terminal asks.
const fast = { freshMs: 20, idleMs: 100, vimMs: 10 };
let focus: VimFocus | null = null;

afterEach(() => {
  focus?.stop();
  focus = null;
});

function asker(answer: { vim: boolean }) {
  const asks = { n: 0 };
  const ask = async () => {
    asks.n++;
    return answer.vim;
  };
  return { asks, ask };
}

test("an idle terminal asks once at attach, then every idleMs", async () => {
  const { asks, ask } = asker({ vim: false });
  focus = new VimFocus(ask, () => {}, fast);
  await Bun.sleep(150);
  expect(asks.n).toBe(2);
});

test("keys read the last answer and ask again at most once per freshMs", async () => {
  const { asks, ask } = asker({ vim: false });
  focus = new VimFocus(ask, () => {}, fast);
  await Bun.sleep(1);
  for (let i = 0; i < 50; i++) {
    expect(focus.read()).toBe(false);
  }
  expect(asks.n).toBe(1);
  await Bun.sleep(25);
  focus.read();
  focus.read();
  expect(asks.n).toBe(2);
});

test("vim opened with no ask due: the next key asks, and a yes lets the held letter go", async () => {
  const answer = { vim: false };
  const { ask } = asker(answer);
  let flushed = 0;
  focus = new VimFocus(ask, () => flushed++, fast);
  await Bun.sleep(25);
  answer.vim = true;
  expect(focus.read()).toBe(false);
  await Bun.sleep(1);
  expect(flushed).toBe(1);
  expect(focus.read()).toBe(true);
});

test("while vim has the keys it is asked every vimMs, so its quitting is seen soon", async () => {
  const answer = { vim: true };
  const { asks, ask } = asker(answer);
  focus = new VimFocus(ask, () => {}, fast);
  await Bun.sleep(55);
  expect(asks.n).toBeGreaterThanOrEqual(3);
  answer.vim = false;
  await Bun.sleep(15);
  const seen = asks.n;
  await Bun.sleep(50);
  expect(asks.n).toBe(seen);
});

test("stopped, it asks no more and says no vim", async () => {
  const { asks, ask } = asker({ vim: true });
  focus = new VimFocus(ask, () => {}, fast);
  await Bun.sleep(5);
  focus.stop();
  const n = asks.n;
  expect(focus.read()).toBe(false);
  await Bun.sleep(50);
  expect(asks.n).toBe(n);
});
