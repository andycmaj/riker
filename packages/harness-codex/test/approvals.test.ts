import { expect, test } from "bun:test";
import { GENERAL_ALLOW } from "@riker/core/agents";
import {
  decideCommand,
  decideFileChange,
  parseRules,
  splitCommand,
  unwrap,
} from "@riker/harness-codex/approvals";

const rules = parseRules([...GENERAL_ALLOW, "Bash(riker-tools move note:*)"]);
const read = (path: string) =>
  [{ type: "read", command: `cat ${path}`, name: path, path }] as const;

test("the shell wrapper Codex adds is taken off", () => {
  expect(unwrap("/bin/zsh -lc ls")).toBe("ls");
  expect(unwrap("/bin/zsh -lc 'git status'")).toBe("git status");
  expect(unwrap(`/bin/bash -lc "echo \\"hi\\""`)).toBe('echo "hi"');
  expect(unwrap("/bin/zsh -lc 'it'\\''s'")).toBe("'it'\\''s'");
});

test("a command a Bash rule names is accepted, by prefix or whole", () => {
  expect(decideCommand("/bin/zsh -lc 'ls -la'", [], rules)).toEqual({
    decision: "accept",
  });
  expect(decideCommand("/bin/zsh -lc 'gh pr view 12'", [], rules)).toEqual({
    decision: "accept",
  });
  expect(
    decideCommand("/bin/zsh -lc 'riker-tools move note RIKER-1 x'", [], rules),
  ).toEqual({ decision: "accept" });
});

test("a prefix rule does not match a longer word", () => {
  expect(decideCommand("/bin/zsh -lc lsof", [], rules)).toEqual({
    decision: "decline",
    denied: "Bash lsof",
  });
});

test("a read Codex parsed is accepted under Read", () => {
  expect(
    decideCommand("/bin/zsh -lc 'nl -ba a.ts'", read("a.ts"), rules),
  ).toEqual({ decision: "accept" });
  expect(
    decideCommand("/bin/zsh -lc 'nl -ba a.ts'", read("a.ts"), parseRules([])),
  ).toEqual({ decision: "decline", denied: "Bash nl -ba a.ts" });
});

test("anything a rule does not name is declined, as a denial", () => {
  expect(decideCommand("/bin/zsh -lc 'rm -rf x'", [], rules)).toEqual({
    decision: "decline",
    denied: "Bash rm -rf x",
  });
  expect(decideCommand("/bin/zsh -lc 'gh api -X POST x'", [], rules)).toEqual({
    decision: "decline",
    denied: "Bash gh api -X POST x",
  });
});

test("a chain passes only when every command in it does", () => {
  for (const ok of ["ls && cat a", "ls | cat", "ls; cat a", "ls || cat a"]) {
    expect(decideCommand(`/bin/zsh -lc '${ok}'`, [], rules)).toEqual({
      decision: "accept",
    });
  }
  for (const tail of ["; rm x", "&& rm x", "| sh", "|| rm x"]) {
    expect(decideCommand(`/bin/zsh -lc 'ls ${tail}'`, [], rules).decision).toBe(
      "decline",
    );
  }
});

test("a redirect, substitution, subshell or background job declines it", () => {
  for (const tail of ["> out", "$(rm x)", "`rm x`", "(rm x)", "&", "< in"]) {
    expect(decideCommand(`/bin/zsh -lc 'ls ${tail}'`, [], rules).decision).toBe(
      "decline",
    );
  }
  expect(
    decideCommand(`/bin/zsh -lc 'cat "$HOME/.ssh/id_rsa"'`, [], rules).decision,
  ).toBe("decline");
});

test("operators inside single quotes are only text", () => {
  expect(decideCommand(`/bin/zsh -lc "cat 'a;b|c'"`, [], rules)).toEqual({
    decision: "accept",
  });
});

test("splitting keeps quotes and refuses what it cannot read", () => {
  expect(splitCommand("ls -la && cat 'x y'")).toEqual(["ls -la", "cat 'x y'"]);
  expect(splitCommand("ls &&")).toBeNull();
  expect(splitCommand("cat 'open")).toBeNull();
});

test("file changes are accepted under the work folder only", () => {
  const cwd = "/home/w";
  expect(
    decideFileChange(["notes.md", "/home/w/sub/a.csv"], cwd, rules),
  ).toEqual({ decision: "accept" });
  expect(decideFileChange(["../escape.md"], cwd, rules)).toEqual({
    decision: "decline",
    denied: "Write ../escape.md",
  });
  expect(decideFileChange(["/etc/hosts"], cwd, rules).decision).toBe("decline");
  expect(decideFileChange(["a.md"], cwd, parseRules(["Read"])).decision).toBe(
    "decline",
  );
  expect(decideFileChange([], cwd, rules).decision).toBe("decline");
});
