# Plugins as layers, clocks and retries as Schedules: proof

This branch makes each `RikerPlugin` an Effect layer. A connector's clock
is a `Schedule`. The GitHub gate's backoffs and triage's retries are
`Schedule` policies. This page records how each part was checked.

## What changed, by count

| What | Before | After |
|---|---|---|
| `logger(...)` calls in plugin src (triage, github, slack) | 10 files | 0 |
| Ways a connector gets the store, config and seams | `ConnectorContext` | its plugin's layer (`pluginEnv`) |
| Retry and backoff formulas written by hand | 3 (gate poll and PR, gate secondary, triage) | 0: `failureBackoff`, `SECONDARY_BACKOFF`, `TRIAGE_RETRY` |
| `Connector.stop` | 2 connectors | 0: a finalizer in the Slack plugin's layer |

## Checks

- `bun run check` (type check, lint, `bun test`): passed. 2343 pass,
  0 fail, 9 skip, in 236 files.
- The gate and triage worker tests that existed before pass unchanged.
  They pin the waits that the old formulas gave: 240 s, 480 s, the cap,
  half the step at zero jitter, and 1, 4 and 16 minutes. The Schedules
  give the same waits.
- `docs/architecture.html` in headless Chrome (`--dump-dom`): every table
  filled, the new rows for `layer`, `services.ts` and `schedule.ts`
  shown, no console errors.
- `bun run demo` in a private tmux session: the fixture day starts with
  the three plugins built from their layers. The footer shows the
  GitHub and Slack status lines.

## New tests

| Test | What it holds |
|---|---|
| `core/test/schedule.test.ts` | A schedule stepped by hand gives each wait, then null. `capped` and both jitters take the random source given. The same policy under `Effect.retry` waits on `TestClock`. |
| `core/test/engine-loops.test.ts`, "follows its schedule on the layer's clock" | A connector on `Schedule.exponential` polls at 0, 1, 3 and 7 s of virtual time, then stops. |
| `core/test/plugins.test.ts`, "a plugin's layer" | A layer reads the store and logger from context. A plain engine's stop closes it, and so does the end of the engine layer's scope. |
| `github/test/gate.test.ts`, "the backoff policies" | `failureBackoff` doubles from twice the poll interval to the cap. `SECONDARY_BACKOFF` doubles from a minute and only adds jitter. |
| `triage/test/triage-worker.test.ts`, "the retry policy" | `TRIAGE_RETRY` waits 1, 4 and 16 minutes, then stops. Under `Effect.retry` on `TestClock` it tries at 0, 1, 5 and 21 minutes. |
| `core/test/boundaries.test.ts` | No plugin src imports core's `logger`. |

## Not done here

The GitHub and Slack polls still read a failure's tag in plain code
(`troubleOf`, `isSlackError`). Turning that into `catchTag` needs the
poll itself to be an Effect, which is a larger change.
