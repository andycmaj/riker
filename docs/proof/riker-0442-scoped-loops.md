# Scoped loops, tracked work and engine.idle(): proof

This branch moves every timer in `Engine.start` onto the engine's `Runner`.
It sends the dropped promises in `packages/*/src` through `spawn` or
`track`. It gives the TUI one `ManagedRuntime`. This page records how each
part was checked.

## Counts

| What | Before | After |
|---|---|---|
| `setInterval`/`setTimeout` in `core/engine.ts` | 8 | 0 |
| Raw clock reads in `core/engine.ts` | 6 | 2 |
| `void promise` sites in `packages/*/src` (`riker/no-raw-void`) | 73 | 1 |
| `raw-baseline.json`, all rules | 240 sites | 229 sites |

The one `void` left is `freePort` in `@riker/code-review-plannotator`
`guide.ts`. That package knows nothing of Riker's runner. An async
`freePort` changes a synchronous caller in `core/run-action.ts` too. The
one-door modules (`core/mux.ts`, `@riker/slack` `claude-mcp.ts`) are exempt
from the rule, as they are from `no-raw-world`: they own their process's
plumbing.

## Checks

- `bun run typecheck`: no errors.
- `bun run lint`: clean, with the new rules `riker/no-raw-void` and
  `riker/no-detached-fiber` on.
- `bun test`: 2233 pass, 0 fail, 9 skip (2242 tests in 228 files).
- `docs/architecture.html` in headless Chrome (`--dump-dom`): no empty
  section and no console message.

## Mutations

Each one-line change below was made to the code, the named test file was
run, and the change was put back.

| Mutation | Result |
|---|---|
| The inbox expiry reads `new Date()`, not the runner | 1 test fails |
| The events loop runs every 2001 ms | 1 test fails |
| The triage loop runs every 15.5 s | 1 test fails |
| The merges loop runs 1 ms late | 1 test fails |
| A connector's poll loses its clock | 1 test fails |
| A connector's first poll is not tracked | 1 test fails |
| The layer's `runner.track` runs outside the work set | 1 test fails (times out: nothing rejects it) |
| The layer's `runner.idle` answers at once | 1 test fails |
| The plain runner does not count tracked work | 1 test fails |
| The plain runner does not count spawned work | 1 test fails |
| The plain runner's stop leaves timeouts | 1 test fails |

Two mutations first passed. The tests for them came afterwards: an
`engine.idle()` test under the layer, and a plain-runner test with only
tracked work pending.

## The real TUI

`bun run demo` ran in a private tmux server (`tmux -L`) with
`RIKER_MOTION=0`. The demo engine was built through `engineRuntime`. The
rail drew. `x,i` on a row ignored the task through `riker.spawn` (the toast
said "Ignored RIKER-0009", and the rail's count went from 4 to 3).
`ctrl+c` disposed the runtime, and the process exited at once with code 0.
