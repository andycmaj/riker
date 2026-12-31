# Two cli waits: wait for the move or the exit, not a time

## Red

`note.test.ts` and `move-file.test.ts` spawn riker-tools, which queues a
move. Each test then polled the moves table 200 times, 50 ms apart. Under
load, riker-tools took longer than that 10-second budget to queue the move.

The old note test, run 50 times, 24 at once on 8 cores:

```
runs=50 parallel=24 pass=49 fail=1
error: expect(received).toBe(expected)
Expected: "note"
Received: undefined
(fail) riker-tools move note --file > the file's text rides the move ... [11874.48ms]
```

## Fix

`packages/core/test/support/wait.ts` `seenBefore(look, ended)` looks until
`look` finds the move or `ended` (riker-tools' exit) settles. It then looks
one last time. The test's own timeout is the only budget. Both tests wait
with `seenBefore(..., proc.exited)`.

## Green

On main 79eba62, 50 runs, 12 at once:

```
note.test.ts                    runs=50 parallel=12 pass=50 fail=0  (6 tests each)
note.test.ts + move-file.test.ts runs=50 parallel=12 pass=50 fail=0  (9 tests each)
```

The command for one batch:

```
seq 1 50 | xargs -P 12 -I{} sh -c \
  'bun test packages/cli/test/note.test.ts packages/cli/test/move-file.test.ts'
```

`bun run typecheck` and `bun run lint` pass.
