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
