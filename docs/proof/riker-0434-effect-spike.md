# Effect spike: go/no-go proof

The verdict and what was built are in docs/effect-architecture.md, §5,
"Stage 0 verdict". This page holds the raw results behind it. All runs
used Bun 1.3.6 and effect 4.2.1 on an 8-core Mac.

## 50 runs under parallel load

Each run is one `bun test` process of the converted tests. Eight runs go
at a time, while two full `bun test packages/core` suites run beside them.

The three converted tests (start hold, moves drain, Start on Home):

```
runs passed: 50/50; tests passed: 150; tests failed: 0; wall: 13s
```

The same three, plus the fresh agent's `engine-timers.test.ts`:

```
runs passed: 50/50; tests passed: 200; tests failed: 0; wall: 13s
```

## Mutations: the converted test against the original

Each mutation is a one-line change to the code under test. The original
test is the file as it was on main (08694c2). A good test fails on its
mutation.

```
no mutation (both should pass):
lets go of its task                          converted: pass  original: pass
Start on Home                                converted: pass  original: pass
next look has run it                         converted: pass  original: pass
mutations (a good test FAILs):
hold lets go 1ms late                        converted: FAIL  original: pass
hold lets go 10ms late                       converted: FAIL  original: pass
Home start asks the brain 30ms later         converted: FAIL  original: pass
moves look every 300ms                       converted: FAIL  original: pass
moves look every 200ms                       converted: FAIL  original: pass
```

The fresh agent's test, mutated in the same way:

```
as committed:          1 pass  0 fail
back on setInterval:   0 pass  1 fail
look every 31s:        0 pass  1 fail
```

## Lint and types

`bun run lint` (oxlint, then oxfmt) and `bun run typecheck` are clean.

A probe file showed that oxlint's type-aware rules miss an Effect that is
built and never yielded:

```ts
export const probe = Effect.gen(function* () {
  Effect.sleep("1 second"); // not flagged by oxlint's rules
  yield* Effect.log("after");
});
export function plain(): void {
  Effect.runPromise(Effect.void); // flagged: no-floating-promises
}
```

`riker/no-unyielded-effect` now flags the first case.
`packages/cli/test/lint-rules.test.ts` holds its flagged and allowed
cases.

## The whole suite

```
2037 pass, 9 skip, 1 fail (one run of three)
```

The one failure is `packages/cli/test/note.test.ts`, "the file's text
rides the move as its text". It polls 200 times at 50ms for a move that
riker-tools queues from another process, and under the full suite it
took 12.0s. It does not use the engine or the runner. The other two runs
had 0 failures. The deterministic tests plan names this test as a
poll-budget flake.

## A fresh agent from AGENTS.md alone

A Sonnet agent in its own worktree at 5b0bd55 was told to read only
AGENTS.md and the files that it points to. It moved
`Engine.start`'s due-timers `setInterval` onto the runner. Its TestClock
test shows that a follow-up due after start fires at 30s, not at 29.999s.
The work took about 10 tool calls. The test passed on its first
run and in 10 runs of 10, with lint and typecheck clean. Its two wrong
turns were about the worktree, not Effect.

The agent named these gaps in the Effect section, and AGENTS.md now
covers each one:

- A loop that reads `new Date()` needs `advanceClock` with
  `TestClock.adjust`.
- The layer starts the engine before the test body runs.
- There was no whole test file to copy.
- The section did not say whether the other `setInterval`s were to move.

## The time port and the raw-access rules

The due-timers look now reads `runner.now()`, and `engineTest` starts
TestClock at `TEST_NOW`. Its test moves one clock and no longer calls
`advanceClock`. The test depends on the port:

```
fireTimers(at = new Date()):                   0 pass  1 fail
fireTimers(at = new Date(this.runner.now())):  1 pass  0 fail
```

`riker/no-raw-timer`, `no-raw-clock` and `no-raw-world` run in
`bun run lint`. `bun run lint:baseline` counted 236 sites in 84 files.
A probe added one `setTimeout` and one `fetch` to `core/desk.ts`, and lint
named both:

```
riker(no-raw-timer): A raw timer runs off the engine's clock: use the
  Runner's every, after or spawn (core/runner.ts) (1 in this file, its
  baseline allows 0)
riker(no-raw-world): A process or the network outside a one-door module:
  call the door (core/mux.ts, core/brain.ts, @riker/github client.ts,
  ...) or add one (1 in this file, its baseline allows 0)
```

`packages/cli/test/lint-rules.test.ts` holds each rule's flagged and
allowed cases. It also holds the exemptions (scripts, tests,
`core/runner.ts`, a door), the ratchet at a file's count and one past
it, and the baseline against today's count: 17 pass.

After these changes, the 50-run stress of the four engine tests passed
50 of 50 (200 test passes). The whole suite passed 2048, with one
failure: the same `note.test.ts` poll budget flake (12.1s).
