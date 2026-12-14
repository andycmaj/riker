import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TmuxMux } from "../src/mux";

function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
  if (r.exitCode !== 0) {
    throw new Error(r.stderr.toString());
  }
}

test("a checkout's changed files since its base: committed, edited and new", async () => {
  const repo = mkdtempSync(join(tmpdir(), "changed-"));
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.ts"), "a\n");
  writeFileSync(join(repo, "b.ts"), "b\n");
  writeFileSync(join(repo, "kept.ts"), "k\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "checkout", "-q", "-b", "work");
  writeFileSync(join(repo, "a.ts"), "a2\n");
  git(repo, "commit", "-q", "-am", "work");
  writeFileSync(join(repo, "b.ts"), "b2\n");
  writeFileSync(join(repo, "c.ts"), "c\n");

  const files = await new TmuxMux().changedFiles(repo);
  expect(files?.sort()).toEqual(["a.ts", "b.ts", "c.ts"]);
  expect(await new TmuxMux().changedFiles(join(repo, "nope"))).toBeNull();
});
