// git for the evals: a case's checkout is a detached worktree of the repo at
// the PR's merge, with the planted patch applied, removed when the case is done.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function gitOk(
  cwd: string,
  args: string[],
  stdin?: string,
): string | null {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  return r.exitCode === 0 ? r.stdout.toString() : null;
}

export function git(cwd: string, args: string[], stdin?: string): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`);
  }
  return r.stdout.toString();
}

export interface Checkout {
  dir: string;
  close(): void;
}

// A detached worktree of `repo` at `sha`, with `patch` applied when given.
export function checkout(repo: string, sha: string, patch?: string): Checkout {
  const dir = mkdtempSync(join(tmpdir(), "crp-eval-"));
  git(repo, ["worktree", "add", "--quiet", "--detach", dir, sha]);
  const close = () => {
    gitOk(repo, ["worktree", "remove", "--force", dir]);
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    if (patch) {
      git(dir, ["apply", "--whitespace=nowarn", "-"], patch);
    }
  } catch (err) {
    close();
    throw err;
  }
  return { dir, close };
}
