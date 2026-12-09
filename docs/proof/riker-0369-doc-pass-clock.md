# Doc pass test: a fixed clock

## Red

`brain-docs.test.ts` "a line added after a LEARNED.md proposal is never
proposed for deletion" failed on main (proposed 0, expected 1) and on every
older commit tried (0c8df87, 7cd7036, caff2df, 6a8f781, 8a27e5e), so no
commit broke it: the clock did.

The test seeds two Watching lines marked `seen: 2026-11-08` and ran
`runDocPass(config(), new Date(), true)`. `runDocPass` calls
`archiveStale(at)` first, which moves Watching lines unseen for 30 days to
the archive. From 2026-12-08T00:00Z they left LEARNED.md before the model
was asked, the fake model's replace found nothing, its text equalled the
doc, and nothing was proposed.

Pinning the test's `at` and moving it across the line:

```
2026-12-07T23:59:00Z:  1 pass  0 fail
2026-12-08T00:00:01Z:  0 pass  1 fail
```

## Fix

The test passes `at = 2026-11-13T09:00:00Z`, as the pass's other dated
tests do. The other `seen:` dates in core tests are in pure functions with
fixed dates or outside Watching.

The two migrate-home "the move" failures were fixed on main by #118
(dd14516); this branch is rebased on it.

## Green

`bun test` three times: 1773 pass, 0 fail each. `bun run lint` and
`bun run typecheck` clean.

## Lint: a test reads no clock

oxlint has no `no-restricted-syntax`, and `no-restricted-properties` reaches
`Date.now` but not `new Date()`, so the rule is an oxlint JS plugin:
`riker/no-wall-clock` (`packages/cli/script/lint-rules.ts`), on for
`packages/*/test/**`. It flagged 167 sites in 66 files.

- Wait-loop deadlines (`const end = Date.now() + 3000`) moved to
  `performance.now()`: they time elapsed work, not a date.
- The rest name `TEST_NOW` (2026-11-13T09:00:00Z) and freeze Date with
  `frozenClock()` (`@riker/core/test/support/clock`).
- bun's `setSystemTime` freezes Date (a 20 ms sleep reads 0 ms), so code
  that waits on elapsed time hangs under it, and SQLite's `'now'` in the
  task_events triggers never sees it. Those files pin one test instead
  (`withClock`: moves, session-digests, board-docs), and the sim tests step
  the clock with `advanceClock` where they used to sleep so stamps differ.
- `packages/cli/test/lint-rules.test.ts` runs real oxlint with the plugin
  over flagged and allowed cases (oxlint's RuleTester refuses Bun).

`bun test` three times: 1776 pass, 0 fail each. `bun run lint` and
`bun run typecheck` clean. Headless Chrome renders docs/architecture.html
with the new script rows and no console errors.
