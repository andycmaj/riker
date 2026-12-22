#!/usr/bin/env bun
// The one check a change passes before it reaches main: type check, lint,
// dead code (fallow, new findings only), then the tests. There is no CI, so
// git hooks run it (.githooks, which `bun install`'s prepare points git at),
// and a pass is posted to GitHub as the `riker/check` commit status, which
// main's ruleset requires before a PR merges (.github/rulesets/main.json).
//
//   check [--fast]  run it (--fast: all but the tests, the pre-commit hook)
//   check --sign    post riker/check on HEAD, running the check first unless
//                   HEAD's tree already passed
//   push [args]     the check, `git push args`, then the sign
//   pre-push        the hook: every branch pushed is a tree that passed
//   install-hooks   point git at .githooks (prepare; skipped under CI)
//
// A pass is kept per tree under the git dir every worktree shares
// (riker-check/<tree>), so a tree checked once is not checked again for its
// push or its sign. Only a clean worktree records one: the tree tested is
// then HEAD's, with nothing else in the way.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STATUS_CONTEXT = "riker/check";
export const HOOKS_PATH = ".githooks";

// A hint is said when the step fails: what to do about it.
type Step = { name: string; cmd: string[]; hint?: string };

export const FAST_STEPS: Step[] = [
  { name: "typecheck", cmd: ["bun", "run", "typecheck"] },
  { name: "lint", cmd: ["bun", "run", "lint"] },
  {
    name: "dead code",
    cmd: ["bun", "run", "deadcode"],
    hint:
      "delete what nothing uses, or see docs/codebase-health.md for a " +
      "false positive; never re-save the baseline to get past it",
  },
];
export const FULL_STEPS: Step[] = [
  ...FAST_STEPS,
  { name: "test", cmd: ["bun", "test"] },
];

const ZERO_SHA = /^0+$/;

function git(cwd: string, args: string[]): string {
  const out = Bun.spawnSync(["git", ...args], {
    cwd,
    env: cleanEnv(process.env),
  });
  if (out.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")}: ${out.stderr.toString().trim() || out.exitCode}`,
    );
  }
  return out.stdout.toString().trim();
}

function gitMaybe(cwd: string, args: string[]): string | undefined {
  try {
    return git(cwd, args);
  } catch {
    return undefined;
  }
}

// A hook runs with GIT_DIR, GIT_INDEX_FILE and the like set for the repo
// being pushed; tests that make repos of their own must not inherit them.
const REPO_ENV = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
];

export function cleanEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !REPO_ENV.includes(key)) {
      out[key] = value;
    }
  }
  return out;
}

function passDir(cwd: string): string {
  return join(
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    "riker-check",
  );
}

export function treeOf(cwd: string, rev: string): string {
  return git(cwd, ["rev-parse", `${rev}^{tree}`]);
}

export function isClean(cwd: string): boolean {
  return git(cwd, ["status", "--porcelain"]) === "";
}

export function passed(cwd: string, tree: string): boolean {
  return existsSync(join(passDir(cwd), tree));
}

export function recordPass(cwd: string, tree: string): void {
  const dir = passDir(cwd);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, tree), `${new Date().toISOString()}\n`);
}

export async function runSteps(
  cwd: string,
  steps: Step[],
): Promise<string | undefined> {
  for (const step of steps) {
    console.error(`check: ${step.name} (${step.cmd.join(" ")})`);
    const proc = Bun.spawn(step.cmd, {
      cwd,
      env: cleanEnv(process.env),
      stdio: ["ignore", "inherit", "inherit"],
    });
    if ((await proc.exited) !== 0) {
      if (step.hint) {
        console.error(`check: ${step.name}: ${step.hint}`);
      }
      return step.name;
    }
  }
  return undefined;
}

// The full check on HEAD, kept as a pass when the worktree is clean.
// Returns what failed, or undefined.
async function fullCheck(cwd: string): Promise<string | undefined> {
  const clean = isClean(cwd);
  const tree = treeOf(cwd, "HEAD");
  if (clean && passed(cwd, tree)) {
    console.error(`check: HEAD's tree ${tree.slice(0, 12)} already passed`);
    return undefined;
  }
  const failed = await runSteps(cwd, FULL_STEPS);
  if (failed === undefined) {
    if (clean) {
      recordPass(cwd, tree);
    } else {
      console.error(
        "check: passed, but the worktree has changes HEAD does not, so " +
          "nothing is recorded for a push. Commit them and check again.",
      );
    }
  }
  return failed;
}

export type PushedRef = {
  localRef: string;
  localSha: string;
  remoteRef: string;
};

export function parsePushLines(text: string): PushedRef[] {
  return text
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length >= 4)
    .map(([localRef, localSha, remoteRef]) => ({
      localRef: localRef!,
      localSha: localSha!,
      remoteRef: remoteRef!,
    }));
}

export type PushVerdict = {
  ref: PushedRef;
  verdict: "ok" | "check" | "refuse";
  why: string;
};

export type PushWorld = {
  head: string;
  clean: boolean;
  treeOf: (sha: string) => string;
  passed: (tree: string) => boolean;
};

export function judgePush(refs: PushedRef[], at: PushWorld): PushVerdict[] {
  return refs.map((ref) => {
    if (ZERO_SHA.test(ref.localSha)) {
      return { ref, verdict: "ok", why: "a deletion" };
    }
    if (!ref.remoteRef.startsWith("refs/heads/")) {
      return { ref, verdict: "ok", why: "not a branch" };
    }
    if (at.passed(at.treeOf(ref.localSha))) {
      return { ref, verdict: "ok", why: "its tree passed" };
    }
    if (ref.localSha === at.head && at.clean) {
      return { ref, verdict: "check", why: "HEAD of a clean worktree" };
    }
    return {
      ref,
      verdict: "refuse",
      why:
        ref.localSha === at.head
          ? "the worktree has changes HEAD does not: commit or stash them"
          : "it is not this worktree's HEAD: run `bun run check` where it " +
            "is checked out",
    };
  });
}

async function prePush(cwd: string): Promise<number> {
  const refs = parsePushLines(await Bun.stdin.text());
  const verdicts = judgePush(refs, {
    head: git(cwd, ["rev-parse", "HEAD"]),
    clean: isClean(cwd),
    treeOf: (sha) => treeOf(cwd, sha),
    passed: (tree) => passed(cwd, tree),
  });
  const refused = verdicts.filter((v) => v.verdict === "refuse");
  for (const v of refused) {
    console.error(
      `pre-push: refusing ${v.ref.remoteRef}, unchecked: ${v.why}.`,
    );
  }
  if (refused.length > 0) {
    return 1;
  }
  if (verdicts.some((v) => v.verdict === "check")) {
    const failed = await fullCheck(cwd);
    if (failed !== undefined) {
      console.error(`pre-push: ${failed} failed; nothing was pushed.`);
      return 1;
    }
    console.error(
      `pre-push: passed. \`bun run check --sign\` after the push posts ` +
        `${STATUS_CONTEXT}, which a PR into main needs (\`bun run push\` ` +
        `does both).`,
    );
  }
  return 0;
}

async function sign(cwd: string): Promise<number> {
  if (!isClean(cwd)) {
    console.error(
      "sign: the worktree has changes HEAD does not; commit them first.",
    );
    return 1;
  }
  const failed = await fullCheck(cwd);
  if (failed !== undefined) {
    console.error(`sign: ${failed} failed; nothing was posted.`);
    return 1;
  }
  const sha = git(cwd, ["rev-parse", "HEAD"]);
  const repo = Bun.spawnSync(
    ["gh", "repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"],
    { cwd, env: cleanEnv(process.env) },
  )
    .stdout.toString()
    .trim();
  const post = Bun.spawnSync(
    [
      "gh",
      "api",
      "-X",
      "POST",
      `repos/${repo}/statuses/${sha}`,
      "-f",
      "state=success",
      "-f",
      `context=${STATUS_CONTEXT}`,
      "-f",
      "description=typecheck, lint and tests passed locally",
    ],
    { cwd, env: cleanEnv(process.env) },
  );
  if (post.exitCode !== 0) {
    console.error(
      `sign: GitHub refused ${STATUS_CONTEXT} on ${sha.slice(0, 12)} ` +
        `(pushed yet?): ${post.stderr.toString().trim()}`,
    );
    return 1;
  }
  console.error(`sign: ${STATUS_CONTEXT} passed on ${sha.slice(0, 12)}`);
  return 0;
}

async function push(cwd: string, args: string[]): Promise<number> {
  if (!isClean(cwd)) {
    console.error(
      "push: the worktree has changes HEAD does not; commit them first.",
    );
    return 1;
  }
  const failed = await fullCheck(cwd);
  if (failed !== undefined) {
    console.error(`push: ${failed} failed; nothing was pushed.`);
    return 1;
  }
  const proc = Bun.spawn(["git", "push", ...args], {
    cwd,
    stdio: ["inherit", "inherit", "inherit"],
  });
  if ((await proc.exited) !== 0) {
    return 1;
  }
  return sign(cwd);
}

// Never fails: prepare runs inside every `bun install`, a tarball or CI
// included, and a hook not installed is said rather than breaking it.
export function installHooks(
  cwd: string,
  env: Record<string, string | undefined>,
): string {
  if (env.CI) {
    return "hooks: not installed under CI";
  }
  if (gitMaybe(cwd, ["rev-parse", "--is-inside-work-tree"]) !== "true") {
    return "hooks: not a git checkout";
  }
  const current = gitMaybe(cwd, ["config", "--get", "core.hooksPath"]);
  if (current === HOOKS_PATH) {
    return `hooks: core.hooksPath is ${HOOKS_PATH}`;
  }
  if (current !== undefined) {
    return (
      `hooks: core.hooksPath is ${current}, left alone; set it to ` +
      `${HOOKS_PATH} for the check before each commit and push`
    );
  }
  try {
    git(cwd, ["config", "core.hooksPath", HOOKS_PATH]);
    return `hooks: core.hooksPath set to ${HOOKS_PATH}`;
  } catch (err) {
    return `hooks: not installed: ${String(err)}`;
  }
}

async function main(argv: string[]): Promise<number> {
  const cwd = process.cwd();
  const [first, ...rest] = argv;
  switch (first) {
    case "install-hooks":
      console.error(installHooks(cwd, process.env));
      return 0;
    case "pre-push":
      return prePush(cwd);
    case "push":
      return push(cwd, rest);
    case "--sign":
      return sign(cwd);
    case "--fast": {
      const failed = await runSteps(cwd, FAST_STEPS);
      if (failed !== undefined) {
        console.error(
          `pre-commit: ${failed} failed (\`bun run format\` fixes most ` +
            `lint); nothing was committed.`,
        );
        return 1;
      }
      return 0;
    }
    case undefined: {
      const failed = await fullCheck(cwd);
      if (failed !== undefined) {
        console.error(`check: ${failed} failed.`);
        return 1;
      }
      console.error("check: passed.");
      return 0;
    }
    default:
      console.error(
        `check: unknown "${first}"; expected --fast, --sign, push, ` +
          `pre-push or install-hooks`,
      );
      return 2;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
