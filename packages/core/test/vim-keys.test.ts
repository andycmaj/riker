import { expect, test } from "bun:test";
import { isVim, vimInForeground } from "@riker/core/vim-keys";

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
