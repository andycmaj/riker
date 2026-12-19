import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import root from "../../../package.json" with { type: "json" };
import {
  HOOKS_PATH,
  cleanEnv,
  installHooks,
  isClean,
  judgePush,
  parsePushLines,
  passed,
  recordPass,
  treeOf,
  type PushWorld,
} from "../script/check";

const REPO_ROOT = join(import.meta.dir, "../../..");
const ZERO = "0".repeat(40);
const A = "a".repeat(40);
const B = "b".repeat(40);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  const out = Bun.spawnSync(["git", ...args], {
    cwd,
    env: cleanEnv({
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    }),
  });
  if (out.exitCode !== 0) {
    throw new Error(out.stderr.toString());
  }
  return out.stdout.toString().trim();
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "riker-check-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, "add", "a.txt");
  git(dir, "commit", "-q", "-m", "one");
  return dir;
}

function world(over: Partial<PushWorld> = {}): PushWorld {
  return {
    head: A,
    clean: true,
    treeOf: (sha) => `tree-of-${sha}`,
    passed: () => false,
    ...over,
  };
}

describe("the pre-push hook", () => {
  test("reads the lines git hands it", () => {
    expect(
      parsePushLines(
        `refs/heads/x ${A} refs/heads/x ${ZERO}\n` +
          `refs/tags/v1 ${B} refs/tags/v1 ${ZERO}\n`,
      ),
    ).toEqual([
      { localRef: "refs/heads/x", localSha: A, remoteRef: "refs/heads/x" },
      { localRef: "refs/tags/v1", localSha: B, remoteRef: "refs/tags/v1" },
    ]);
    expect(parsePushLines("")).toEqual([]);
  });

  test("a tree that passed goes; deletions and tags go unchecked", () => {
    const refs = parsePushLines(
      `refs/heads/x ${B} refs/heads/x ${ZERO}\n` +
        `(delete) ${ZERO} refs/heads/old ${A}\n` +
        `refs/tags/v1 ${B} refs/tags/v1 ${ZERO}\n`,
    );
    const verdicts = judgePush(
      refs,
      world({ passed: (tree) => tree === `tree-of-${B}` }),
    );
    expect(verdicts.map((v) => v.verdict)).toEqual(["ok", "ok", "ok"]);
  });

  test("an unchecked HEAD of a clean worktree is checked now", () => {
    const [v] = judgePush(
      parsePushLines(`refs/heads/x ${A} refs/heads/x ${ZERO}`),
      world(),
    );
    expect(v!.verdict).toBe("check");
  });

  test("an unchecked commit that a dirty worktree or another checkout holds is refused", () => {
    const line = parsePushLines(`refs/heads/x ${A} refs/heads/x ${ZERO}`);
    expect(judgePush(line, world({ clean: false }))[0]!.verdict).toBe("refuse");
    expect(judgePush(line, world({ head: B }))[0]!.verdict).toBe("refuse");
  });
});

describe("a pass", () => {
  test("is kept per tree, so another commit of the same tree has it", () => {
    const dir = repo();
    const tree = treeOf(dir, "HEAD");
    expect(passed(dir, tree)).toBe(false);
    recordPass(dir, tree);
    git(dir, "commit", "-q", "--amend", "-m", "same tree, new message");
    expect(passed(dir, treeOf(dir, "HEAD"))).toBe(true);
  });

  test("counts in every worktree of the repo", () => {
    const dir = repo();
    const other = join(dir, "..", `${dir.split("/").pop()}-wt`);
    dirs.push(other);
    git(dir, "worktree", "add", "-q", "-b", "side", other);
    recordPass(dir, treeOf(dir, "HEAD"));
    expect(passed(other, treeOf(other, "HEAD"))).toBe(true);
  });

  test("a worktree with untracked files is not clean", () => {
    const dir = repo();
    expect(isClean(dir)).toBe(true);
    writeFileSync(join(dir, "stray.ts"), "export {};\n");
    expect(isClean(dir)).toBe(false);
  });
});

describe("installing the hooks", () => {
  test("points git at .githooks, once", () => {
    const dir = repo();
    expect(installHooks(dir, {})).toContain("set to .githooks");
    expect(git(dir, "config", "core.hooksPath")).toBe(HOOKS_PATH);
    expect(installHooks(dir, {})).toBe("hooks: core.hooksPath is .githooks");
  });

  test("leaves CI and another hooks path alone", () => {
    const dir = repo();
    expect(installHooks(dir, { CI: "true" })).toContain("under CI");
    git(dir, "config", "core.hooksPath", ".husky");
    expect(installHooks(dir, {})).toContain("left alone");
    expect(git(dir, "config", "core.hooksPath")).toBe(".husky");
  });

  test("never fails outside a checkout", () => {
    const dir = mkdtempSync(join(tmpdir(), "riker-check-bare-"));
    dirs.push(dir);
    expect(installHooks(dir, {})).toBe("hooks: not a git checkout");
  });

  test("bun install runs it, and the hooks call the check", async () => {
    expect(root.scripts.prepare).toContain("check.ts install-hooks");
    expect(root.scripts.check).toBe("bun packages/cli/script/check.ts");
    for (const [hook, call] of [
      ["pre-commit", "check.ts --fast"],
      ["pre-push", 'check.ts pre-push "$@"'],
    ] as const) {
      const path = join(REPO_ROOT, HOOKS_PATH, hook);
      expect(statSync(path).mode & 0o111).not.toBe(0);
      expect(await readFile(path, "utf8")).toContain(call);
    }
  });
});

test("a check started from a hook does not hand the tests git's repo variables", () => {
  const env = cleanEnv({
    GIT_DIR: "/r/.git",
    GIT_INDEX_FILE: "/r/.git/index",
    GIT_EDITOR: "vi",
    PATH: "/bin",
  });
  expect(env).toEqual({ GIT_EDITOR: "vi", PATH: "/bin" });
});
