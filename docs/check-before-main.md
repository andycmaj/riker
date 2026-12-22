# The check before main

This repo has no CI server. The full check runs on the machine of the
person or agent who pushes. GitHub then reads the result. If the result
is there, GitHub lets a pull request merge into main. This page
explains how the parts work together.

## The parts

| Part | Where it is | What it does |
|---|---|---|
| The check | `bun run check` (`packages/cli/script/check.ts`) | Runs `bun run typecheck`, `bun run lint`, `bun run deadcode` and `bun test`. |
| The pass record | `<git common dir>/riker-check/<tree hash>` | Records that one exact set of files passed. |
| The git hooks | `.githooks/pre-commit`, `.githooks/pre-push` | Run the check before a commit and before a push. |
| The hook install | the `prepare` script in `package.json` | On `bun install`, points git at `.githooks`. |
| The status | the `riker/check` commit status on GitHub | Tells GitHub that a commit passed the check. |
| The ruleset | `.github/rulesets/main.json` | Makes GitHub refuse a merge into main without the status. |

## The flow

```mermaid
sequenceDiagram
    participant You as You or an agent
    participant Check as bun run push
    participant Git as git push + pre-push hook
    participant GH as GitHub

    You->>Check: bun run push -u origin HEAD
    Check->>Check: worktree clean?
    Check->>Check: typecheck, lint, bun test
    Check->>Check: write riker-check/<tree hash>
    Check->>Git: git push
    Git->>Git: pass record for this tree?
    Git->>GH: push the branch
    Check->>GH: POST statuses/<sha> riker/check=success
    You->>GH: merge the PR
    GH->>GH: ruleset: status on head, branch up to date?
    GH-->>You: merged, or blocked
```

## 1. The local check

`bun run check` runs four steps in order and stops at the first one that
fails:

1. `bun run typecheck`, which is `tsc --noEmit`.
2. `bun run lint`, which is oxlint, then `oxfmt --check`.
3. `bun run deadcode`, which is fallow. It fails only on dead code that is
   not in its baseline ([codebase-health.md](codebase-health.md)).
4. `bun test`, about three and a half minutes.

`bun run check --fast` runs only the first three steps, in about five
seconds.

The check removes git's repository variables (`GIT_DIR`, `GIT_INDEX_FILE`
and others) from the environment of each step. A hook runs with these
variables set. If the variables stay, tests that make their own git repos
use the repo being pushed.

## 2. The pass record

A tree hash is git's fingerprint of a commit's files. If two commits have
the same files, they have the same tree hash. Their messages and parents
do not change it.

When the check passes, it writes an empty file named after HEAD's tree
hash. The file goes in `riker-check/` inside the git common dir, which is
the `.git` directory that every worktree of the clone shares. A pass in
one worktree therefore counts in all of them.

If `git status --porcelain` is empty, the check writes the record. Then
the files that it tested are the same as the commit's files. Changed or
untracked files make the worktree dirty, and the check writes no record.

When a pass record exists for HEAD's tree, the push and the sign use it
and do not run the tests again.

## 3. The git hooks

`bun install` runs the `prepare` script, which sets `core.hooksPath` to
`.githooks`. The setting goes in the shared repo configuration, so every
worktree uses the hooks. git resolves the relative path against each
worktree's root. The script does nothing under CI, outside a git checkout,
or when `core.hooksPath` already names another folder.

`pre-commit` runs `bun run check --fast`. A type error, a lint error or
new dead code stops the commit.

`pre-push` reads the branches that git is about to push. For each one,
it does one of three things:

- If the branch's tree has a pass record, it lets the push go.
- If the branch is HEAD of a clean worktree, it runs the full check. If
  the check passes, it writes a pass record and the push goes.
- It refuses the push in all other cases: an unchecked commit that is not
  HEAD, or HEAD with uncommitted or untracked files.

Branch deletions and tags go through without a check.

## 4. The status

A commit status is a label that GitHub stores on one commit. It has a
name (`riker/check`), a state (`success`) and a short description.
GitHub does not run anything to make it. Any client with write access can
post one through the API.

The check posts it in one of two ways:

- `bun run push [git push args]` runs the check, runs `git push`, then
  posts the status on HEAD.
- `bun run check --sign` runs the check unless HEAD's tree has a pass
  record, then posts the status. Use it after a plain `git push`.

The post is this API call, made with your `gh` login:

```
gh api -X POST repos/<owner>/<repo>/statuses/<sha> \
  -f state=success -f context=riker/check \
  -f description="typecheck, lint and tests passed locally"
```

GitHub accepts the post only for a commit that it already has. That is
why the status comes after the push.

## 5. The ruleset

A ruleset is a set of rules that GitHub applies to some branches. The
file `.github/rulesets/main.json` holds main's ruleset in the form that
the API accepts. It holds these rules:

- Changes reach main only through a pull request, and only by squash
  merge.
- Main keeps a linear history. Nobody can force-push to main or delete it.
- The `riker/check` status must be `success` on the PR's head commit.
- The PR branch must be up to date with main (the strict policy). A
  squash merge then puts the exact files that passed onto main.
- Admins can bypass the rules only on a pull request, with a choice they
  make on the merge. A direct push to main is refused for everyone.

To change the ruleset, edit the file, then apply it. You need admin
access to the repo.

```
gh api -X PUT repos/<owner>/<repo>/rulesets/<id> \
  --input .github/rulesets/main.json
```

To find the ruleset id, run `gh api repos/<owner>/<repo>/rulesets`.

## What each commit needs

The status belongs to one commit. Each of these actions makes a new
commit with no status:

- a rebase onto main
- a new commit pushed to the branch
- GitHub's "Update branch" button

After any of them, run `bun run push` (or `bun run check --sign`) again
before you merge. Under the strict policy, each merge into main makes the
other open PRs out of date. Each of them then needs a rebase and a new
check.

Commits on main show no status. The rule applies to pull requests, not to
commits that are already on main.

## For agents

Push with `bun run push -u origin HEAD`. Give the command a 10-minute
timeout, because the tests take longer than the Bash tool's default of 2
minutes. AGENTS.md has the same rule.

## What this cannot stop

The guard stops mistakes. It does not stop someone who decides to skip
it.

- `git commit --no-verify` and `git push --no-verify` skip the hooks. The
  missing status still blocks the merge.
- A clone where nobody ran `bun install` has no hooks. The missing status
  still blocks the merge.
- Anyone with write access can post `riker/check` by hand. GitHub cannot
  tell that status from a real one.
- A pass record is a plain file, so anyone can create one.
- The tree hash covers only the files that git tracks. A change to
  `node_modules` or to the bun version does not invalidate a pass.
- A test that reads the repo's own git history can pass on a branch and
  fail on main. The squash merge makes a new commit, so main's history is
  not the branch's history. The sim builds its PRs from the last commits
  of the repo, for example. A test like that must not depend on which
  commits are there.
- An admin can choose to bypass the rules on a pull request merge.
