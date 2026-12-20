# Tagged errors at the doors: proof

This branch makes every door fail with a `Data.TaggedError` union. It
moves the run-to-end `Bun.spawn` sites onto a new process door,
`core/proc.ts`. It also moves the failure handling of the engine's door
jobs into the layer, one `catchTags` per job. This page records how each
part was checked.

## Scope

The owner chose this scope on 2026-12-18 ("tagged doors + loops up"). The
doors stay Promise ports, because their callers (`projects.ts`, the desk,
the pool) stay plain until stage 5. Core cannot name a plugin's tags, so
the GitHub and Slack polls read `_tag` in plain code until stage 4.

The Slack polls (the triage poll and the remote) set the same error
status as before. A failure with no Slack tag is a bug, and they log it
too. The GitHub poll stays as it was: its test seams and the sim stand in
for gh with plain errors, so an untagged failure there is not always a
bug.

| Door | Error union |
|---|---|
| `core/brain.ts` | `BrainStopped \| BrainExited \| BrainFailed` |
| `core/mux.ts` | `MuxFailed` (a tool's `ProcFailed` as its cause) |
| `core/proc.ts` (new) | `ProcFailed`: command, exit code, stderr's last 20 lines |
| `@riker/github` `client.ts`, `gate.ts` | `GhThrottled \| GhFailed \| GhEmpty` |
| `@riker/slack` `shared.ts` (token, claude-mcp, mcp, remote-links) | `SlackFailed \| SlackUnset` |
| `@riker/slack` `remote.ts` | `RemoteNotPrivate`: the conversation is not the owner's alone |

## Counts

| What | Before | After |
|---|---|---|
| Raw `Bun.spawn`/`spawnSync` sites (`no-raw-world`) | 35 | 26 |
| `raw-baseline.json`, all rules | 233 sites | 224 sites |
| Engine catch-alls that only logged a door's failure | 7 | 0 |

18 sites moved onto `proc.ts`. Nine are in the doors `mux.ts` (8) and the
gh client (1), which the baseline does not count. The other nine are in
core: `adopt.ts`, `background.ts`, `strays.ts`, `knowledge.ts`,
`knowledge-search.ts`, `proposals.ts` (2), `pr-head.ts` and `vim-keys.ts`.

## Checks

- `bun run typecheck`: no errors.
- `bun run lint`: clean.
- `bun test`: 2329 pass, 0 fail, 9 skip (2338 tests in 235 files).
- `docs/architecture.html` in headless Chrome (`--dump-dom`): no empty
  section, and no console error from the page.

## Mutations

Each one-line mutation was run against the new tests. All 13 were
caught. The first two are caught by the compiler, which is the point of
typing each job's error channel.

| Mutation | Caught by |
|---|---|
| A job drops its `BrainFailed` handler | `tsc`: the job's Effect still has `BrainFailed` in its type |
| A new tag joins `BrainError` and no job handles it | `tsc`, the same way |
| The journal job logs claude's words | the journal keeps its words out of the log |
| tmux's raw error leaves the mux door untagged | tmux refusing a command is a `MuxFailed` naming it |
| The layer hands the engine plain jobs | tmux failing a reconcile is a warning |
| A mux failure in a reconcile is a defect, not its tag | a mux failure is a warning naming its tmux command |
| A plain engine's job rejects | a plain engine logs any failure and never rejects |
| A worktree failure loses its `ProcFailed` cause | a failing worktree command keeps `ProcFailed` as its cause |
| gh's 4xx is a plain `Error`, not `GhFailed` | GitHub saying no is a `GhFailed` with the status |
| The Slack poll logs every failure | a failed poll is an error; only one that is not Slack's is logged |
| The Slack poll logs no failure | the same test |
| The remote link's unknown conversation is a plain `Error` | a conversation Slack does not know is a SlackFailed naming the call |
| The remote's refusal is a plain `Error` | refuses a conversation with anyone else in it |

## One test's timeout

The test "triage, journals and merges each come round on their own clock"
(`engine-loops.test.ts`) runs two minutes of the layer's clock. It took
3.8 to 4.0 s before this branch and 3.9 to 4.3 s after it, near bun's
5 s default. Under a loaded full suite it timed out once, so it now has
an explicit 20 s timeout.
