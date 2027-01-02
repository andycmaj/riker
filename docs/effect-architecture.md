# Effect as Riker's application framework: research

Should Riker's application architecture move onto Effect
(`effect`, v4) as one framework for services, errors, concurrency,
resources and tests? This page says what Effect would replace, how its
layers map onto today's modules, what it costs on Bun and opentui, and how
to get there without a rewrite.

**Recommendation: adopt it in stages, starting with the engine's runtime
shell, and never as a rewrite.** Effect fits the part of Riker that is a
long-running process: its loops, fire-and-forget work, global seams,
retries and shutdown. That part is where the deterministic-tests plan
(`docs/deterministic-tests-plan.md`) is about to hand-build the same
primitives. The domain (store, read model, rail, plan, triage rules) and
the TUI stay plain TypeScript and are called from Effect, not rewritten
in it. Stage 0, an in-repo spike with a go/no-go test, came back go
(§5, Stage 0 verdict), so Effect replaces the plan's hand-built quiet
barrier.

## 1. What Riker does today, by concern

Counted across `packages/*/src` (about 76k lines; core is 40k and the TUI
19k):

| Concern | Today | Count |
|---|---|---|
| Dependency injection | Constructor options (`Engine` makes `AgentPool`, `Drivers` and `Desk`); module globals with a `set*` swap for tests (`setBrain`, `setMux`, `setSender`, `setEmbedder`, `setStraySource`, `setToolsEntry`, `setTimingSink`); a module-level `Database` in `db.ts` that every `store` function reads | 7 global seams, called 159 times in tests; `store` imported by 73 files |
| Config | `ConfigSource.get()` handed down; plugin `configSection`s | already injected |
| Errors | `throw`, plus `try/catch` that logs `errorMessage(err)` and carries on; 12 `Error` subclasses (`BrainError`, `MuxError`, `MoveError`, `GhThrottled`, `SendError`, ...); `Result` in `core/result.ts` for triage rules | 234 catch sites, 75 `throw new Error` |
| Concurrency | `void this.x()` fire-and-forget; boolean single-flight guards (`merging`, `draining`); the pool's own queue and slots | ~94 void calls, 24 `Promise.all/race` |
| Time | `setInterval`/`setTimeout` pushed on `Engine.timers`, cleared in `stop()` | 48 timer sites |
| Retries | `@riker/github` `gate.ts` (rate limit pause, doubling jittered backoff), triage's `attempts`/`next_at` | hand-written each time |
| Resources | `Engine.stop()`, `AbortController`s, `close()`s called by hand | 13 abort sites |
| Processes | `Bun.spawn` for claude, gh, git, tmux, wt | 44 sites |
| Tests | `freshHome()`, `fakeBrain()`, fake-mux; one process and one global brain per test file; ~71 files sleep or poll | see the tests plan |

The pattern is consistent where it is explicit (constructor options,
`ConfigSource`, the `RikerPlugin` record). It is improvised where it is
implicit: global seams, swallowed errors, work nobody awaits, and timers.
Those are the parts Effect makes explicit.

## 2. What Effect would replace or unify

| Today | Effect | Gain |
|---|---|---|
| `setBrain`/`setMux`/... module globals | `Context.Service` keys provided by `Layer`s | A missing fake is a **type error**, not a real call: the strongest form of the tests plan's "seams that refuse". Two engines in one process (tests, sim) stop sharing a brain |
| `Engine` constructor wiring | One layer graph: `EngineLive` needs `Desk`, `Pool`, `Drivers`, `Brain`, `Mux`, `Db`, `Config` | Wiring is checked and shown by types; an entry point picks layers (TUI, `riker serve`, fixture day, sim, test) |
| `void this.x()` | `FiberSet.run` (or `FiberMap` keyed by task id) in the engine's scope | `idle` is `FiberSet.awaitEmpty`; leftover work is interrupted when the scope closes, never leaked into the next test |
| `setInterval` + `timers[]` + `stop()` | `Effect.repeat(Schedule.spaced(...))` forked into the layer's scope | Stop is closing the scope; finalizers run in reverse order |
| `try { } catch (err) { log.error(...) }` | Typed error channel, `Data.TaggedError`, `Effect.catchTag` | The signature says what can fail; swallowing is a visible choice per tag |
| Backoff in `gate.ts`, triage retries | `Schedule.exponential(...).pipe(Schedule.jittered, ...)`, `Effect.retry` | One vocabulary for every retry; the policy is a value that tests can run under virtual time |
| Single-flight booleans | `Semaphore`/`Effect.cached`/`FiberHandle` | Same behavior, one idiom |
| `log.ts` scopes and `log.time` | `Logger` with a `riker.log` sink, `Effect.withSpan` | Optional: `log.ts` and `perf.ts` can stay as the sink |
| Bun fake timers in tests | `TestClock` (stable, `effect/testing`) | Virtual time for Effect code only, with no global patching |

Not replaced: `bun:sqlite`'s synchronous store, the read model's
`table_versions`, the moves bus over SQLite, triage's rule chain (its
`Result` can become Effect's `Result` later), the TUI's Solid components,
and opentui-app.

opentui-app stays plain TypeScript for three reasons. Other apps use it
(tilt-tui, kube-tui), and a dependency on Effect would put a framework and
a shared runtime copy on each of them. Its work is rendering, focus, keys
and Solid reactivity, which Solid's own scheduler drives synchronously.
Effect's gains are for long-running background work, and that is
Riker's engine. Its own timers (the chord and escape windows, toast
expiry) stay on Bun's fake timers in tests. If they need virtual time,
opentui-app takes an optional plain scheduler interface, and Riker passes
one that its runner backs.

## 3. Layers mapped onto today's modules

| Service | From | Live layer | Test layer |
|---|---|---|---|
| `Config` | `core/config.ts` `ConfigSource` | `fileConfig()` | `fixedConfig()` |
| `Db` | `db.ts` `shared` | open, migrate, refuse a newer schema; close in its finalizer | `freshHome()`'s database |
| `Store` | `store.ts` functions | the same synchronous functions over `Db` | same, over a scratch `Db` |
| `Brain` | `brain.ts` `impl`/`setBrain` | `claudeRuntime`, with spend recording as a layer around it | `fakeBrain()`, a held brain (`Deferred` per call) |
| `Mux` | `mux.ts` `current`/`setMux` | `TmuxMux` wrapped in `timedMux` | `FakeMux` |
| `Sender`, `Embedder`, `StraySource`, `Self` | `outbound.ts`, `embed.ts`, `strays.ts`, `self.ts` | today's defaults | today's fakes |
| `Pool` | `agents.ts` `AgentPool` | its queue and reasons as they are; runs in a `FiberMap` keyed by task id, so stopping a task interrupts its fiber | same |
| `Drivers`, `Desk` | `driver.ts`, `desk.ts` | the classes, built in a layer from their services | same |
| `Engine` | `engine.ts` | forks the loops (moves drain, tick, timers, journal, triage, advisor, merges) into its scope; `connectors` started from the plugins' layers | under `TestClock`, offline |
| `Connector` per plugin | `RikerPlugin.connectors`, `ConnectorContext` | each plugin's layer; `every(ms, fn)` becomes a `Schedule` | `githubPlugin({ run })` and so on, as layers |
| GitHub client and gate | `@riker/github` `client.ts`, `gate.ts` | `GhThrottled` as a tagged error; backoff as a `Schedule` | the gh `run` seam |

The TUI holds one `ManagedRuntime` built from these layers (in
`context/riker.tsx`); `components/actions.tsx` hands the Effect a desk
method returns to `riker.run`, which runs it through `runtime.runPromise`.
Components never build or compose one. `@effect/atom-solid`
exists, but the read model already gives Solid what it needs.

`riker-tools` starts a process per hook (the `made` hook fires on every
Write and Edit), so it stays on plain functions over the store. It never
builds the engine's layers.

### Ports, not Effect types, below the layer

Code below the layer takes a plain TypeScript interface, a port, and the
layer implements that port with Effect. The spike's port is the `Runner`
(`core/runner.ts`): `every`, `after`, `spawn` and `now`. The engine, the
desk and the drivers call it without importing `effect`. `plainRunner()`
is today's timers and `Date.now()`, and `engineLayer` is fibers and
Effect's `Clock`. A test of the desk or the drivers still steps them on
one virtual clock, and nothing above the layer changes color.

A port gives scheduling, time, tracked work and, behind an interface,
retry policies (stages 2 and 4). It does not give Effect's types. A
missing fake is a type error, and a signature says what can fail, only
where a function returns an `Effect` or a layer requires a service. So
Effect types go only to the edges where checked wiring or typed failures
are the point (stages 1 and 3), and each such edge is a decision of its
own.

A port holds only what goes through it, so lint holds the rest
(`riker/no-raw-timer`, `no-raw-clock` and `no-raw-world`, §5). A raw
`setTimeout`, `Date.now()`, `Bun.spawn` or `fetch` in `packages/*/src`
fails lint, outside `core/runner.ts` and the one-door modules. Each file
keeps the sites it had (`raw-baseline.json`), and the counts only go
down.

### Why the store stays synchronous

The store's synchronous calls are what make it correct and what let the
views read it, and making them async would buy nothing.

- **Atomicity.** A synchronous call runs to completion, so a read and the
  write it guards cannot be interleaved by anything else in the process.
  The rule: never put an `await` between a read and the write it guards.
  Read, decide and write inside one `Effect.sync` or one `batch()`
  transaction (`BEGIN IMMEDIATE`, 69 callers), as the lifecycle
  transitions do today. Where a write must follow a long `await` (a model
  call, the owner's input), check a version instead: `WHERE version = ?`,
  and retry or refuse when `changes() = 0`. Plans (a write names the
  `plan_versions` row it was drafted from) and undo (it refuses when the
  task changed since) already work this way. A task row's version does not
  guard a rule across rows: `addEdge`'s "a PR is held by one open task"
  reads `holderOf()` over other tasks' edges. Triggers in the database
  keep that rule for every writer, and a caller after an `await` names
  the holder it saw (docs/pr-hold-design.md).
- **The views.** The TUI reads through the read model inside Solid
  memos (`createMemo(() => reads.rail(...))` and about 30 more in
  `context/riker.tsx`), re-run synchronously when a tracked table's
  version moves. A memo cannot await; an async store would make each one
  a resource with loading states and re-entrant refreshes.
- **No gain.** On the owner's home (`riker-tools perf`), `read.task` is
  0.3ms at p50 over 19k calls, `read.latestSession` 0.3ms over 111k, and
  the heaviest, `read.rail`, 10ms at p50 and 53ms at most. There is no I/O
  to overlap; bun:sqlite is synchronous underneath, and
  `@effect/sql-sqlite-bun` only wraps the same calls and runs them one at
  a time.

What changes is the handle: the module-level `Database` becomes the `Db`
service, opened and closed by its scope, and Effect code calls the store
through `Effect.sync`. A `batch` that returns an Effect can fail with a
tagged `DbLocked`.

The cost of staying synchronous: while another process (a hook,
riker-tools) holds the write lock, a write waits out `busy_timeout`
(5000ms) on the event loop and the TUI freezes. An async wrapper blocks
the same way. The fix is to keep engine writes off the TUI's thread, a
follow-up in §5.

## 4. Proof: a spike on Bun 1.3.6 with effect 4.2.1

The spike is in `~/.riker/work/423/effect-spike/` (`engine.ts`,
`engine.test.ts`). It has the engine's shape: `Brain` and `Store` services,
a `bun:sqlite` store as a scoped resource, the moves drain on a 250ms
schedule and the Advisor on 10 minutes as scoped fibers, `spawn` into a
`FiberSet` with `idle`, and a typed `BrainError` caught by tag. Under
plain `bun test` (no `@effect/vitest`):

- 5 tests pass, 20 runs out of 20, in about 150ms: 30 minutes of
  `TestClock` gives exactly four Advisor ticks, at t = 0, 10, 20 and 30.
  The 250ms drain does nothing at 249ms and drains at 250ms. A held brain
  answers when the test says, and `idle` waits for it. Closing the scope
  runs the finalizer and closes the database.
- `tsc --strict` is clean.
- Cost, as measured: the spike's import set is 132 kB minified (46 kB
  gzipped). It adds 297 kB to a `bun build --compile` binary of 57.5 MB
  (0.5%). Process start goes from about 10.8ms to 21.6ms (30 runs each,
  twice).
- One finding: `Effect.forkScoped` schedules a loop's first run, it does
  not run it inline. A test that writes before its first yield is seen by
  that first run. That is the in-step ordering that §6 of the tests plan
  is about. Effect makes it the same every time, but the test has to know
  it.

## 5. Migration path

A full rewrite would stop feature work for months and replace code that
works, so it is not on the table. The strangler path keeps every stage
shippable, and each stage ends with `bun test`, lint and typecheck green.

0. **Spike in the repo (go/no-go): go.** See "Stage 0 verdict" below.
1. **The global seams become services.** Each `set*` becomes a layer;
   `freshHome()` builds a test layer; the 159 test calls move file by
   file. The module globals stay as a shim until the last caller is gone.
2. **The engine's runtime.** All of `Engine.start`'s timers become scoped
   fibers. The ~94 void calls become `FiberSet.run`, and a lint rule
   blocks new ones. `engine.idle()` is the tests plan's quiet barrier.
   The TUI holds the `ManagedRuntime`.
3. **Errors at the edges.** `Brain`, `Mux`, gh, Slack transports and
   `Bun.spawn` calls return tagged errors. Catch sites that only log
   become `catchTag` at the loop that owns them.
   Built: every door fails with a `Data.TaggedError` union and has an
   Effect form; the run-to-end `Bun.spawn` sites go through core/proc.ts.
   The doors stay Promise ports, since their callers (projects.ts, the
   desk, the pool) are plain until stage 5. The engine's jobs that reach
   the brain or tmux go through a plain `Jobs` port, which the layer
   implements in core/engine-jobs.ts with `catchTags` per job, typed so
   that a tag no job handles fails to compile. Core cannot name a
   plugin's tags, so the GitHub and Slack polls read `_tag` in plain code
   until stage 4.
4. **Plugins as layers.** `RikerPlugin.connectors` and the GitHub gate
   move onto `Schedule`; a plugin brings a layer and gets core's services
   from context instead of importing core's module state.
5. **Desk and pool.** Desk methods with effects return `Effect`; pure
   ones stay plain.
   Built: every desk method that reached outside Riker's rows (an agent,
   tmux, git, the brain, a send) returns an `Effect`, and so do the
   drivers' `start`, `stop`, `close` and `deliver`. The callers run them:
   `desk.run`/`desk.fork` on the engine's runner (the moves bus, the
   engine), `riker.run`/`riker.fork` in the TUI. The pool's turns are a
   `FiberMap` keyed by task id, from the runner (`runner.fibers()`), so
   Stop interrupts the turn's fiber and aborts its brain call, and the
   engine's scope closes them. Undo's move (who asks) rode in Node's
   async context, which a fiber cannot read, since Effect's scheduler
   runs many fibers from one callback: it now rides in the fiber's
   context too (`undos.carry`, `within`, `trackEffect`). Each desk and
   driver Effect names the doors whose failures it passes on
   (`core/doors.ts`): `MuxError`, `ProcError`, `BrainError` are in its
   type and caught by tag; any other throw is a defect. Plugins' doors
   (gh, Slack) are not core's to name, so a send's failure is a defect.

Leave the store, read model, rail, plan, triage rules, TUI components and
`riker-tools` as plain functions. Effect calls them.

### Stage 0 verdict: go

The spike is on the branch `spike-effect-in-the-repo-and-decide`. It met
every go condition.

| Condition | Result |
|---|---|
| Converted tests, 50 runs under load | 50 of 50 runs passed (150 test passes, 0 failures). 8 runs at a time, with two full core suites running beside them, on 8 cores |
| oxlint and tsc | Clean. The whole suite: 2034 pass, 0 fail |
| A fresh agent makes a change from AGENTS.md alone | Yes. A Sonnet agent that read only AGENTS.md moved the due-timers loop onto the runner and wrote its TestClock test in about 10 tool calls, green the first time |

What was built:

- `effect` 4.2.1, pinned exactly in core.
- `core/runner.ts`: the `Runner` seam, with `every` (a loop), `after` (a
  timeout) and `spawn` (work nobody awaits). `plainRunner()` is today's
  `setInterval`, `setTimeout` and `void`. The engine hands its runner to
  the desk and the drivers.
- `core/engine-layer.ts`: `Config`, `Db`, `Brain` and `Mux` services. Each
  layer sets today's global (`useDb`, `setBrain`, `setMux`) and puts the
  old one back when its scope closes. `engineLayer` builds today's
  `Engine` with an Effect runner. Loops and timeouts are fibers in one
  `FiberSet`, and spawned work is in another, so `idle` is
  `FiberSet.awaitEmpty` over the work only.
- On the runner: the moves watch (250ms), the tmux tick (30s), the
  due-timers look (30s, the fresh agent's change), the desk's start hold
  and the chat driver's three unawaited turns. The due-timers look reads
  the time from `runner.now()`, so its test moves one clock.
- Three tests on `TestClock` and `idle`: the start hold
  (`driver.test.ts`), the moves drain (`moves.test.ts`) and Start on Home
  (`home.test.ts`, the absence after a sleep). A fourth, from the fresh
  agent, is `engine-timers.test.ts`.
- `riker/no-unyielded-effect`: an oxlint rule that flags a statement that
  builds an Effect and drops it. A probe showed that oxlint's type-aware
  promise rules miss this case.
- `riker/no-raw-timer`, `no-raw-clock` and `no-raw-world`: oxlint rules
  that refuse raw timers, clock reads, process spawns and `fetch` in
  `packages/*/src`, as a ratchet. `raw-baseline.json` holds today's 236
  sites in 84 files. A file that gains a site fails lint, and a test
  fails until a file that loses one lowers its count
  (`bun run lint:baseline`).
- An Effect doc for agents, `docs/agents/effect.md`, linked from AGENTS.md.

The converted tests are stronger, not only steadier. Five one-line
mutations of the code under test were each run against the converted
test and against the original sleeping test:

| Mutation | Converted | Original |
|---|---|---|
| The start hold lets go 1ms late | fails | passes |
| The start hold lets go 10ms late | fails | passes |
| Start on Home asks the brain 30ms later | fails | passes |
| The moves watch looks every 300ms | fails | passes |
| The moves watch looks every 200ms | fails | passes |

The fresh agent's test fails when its loop goes back to `setInterval`
and when the loop runs every 31s.

Findings for the later stages:

- The seam is a `Runner` object, and the plain code stays plain. Effect
  enters only in the layer. A no-go would have kept `runner.ts` as the
  tests plan's `spawn`, so nothing was at risk.
- `idle` is only as good as what goes through `spawn`. Before the chat
  driver's `void` calls moved onto the runner, the Home test caught its
  mutation by the event loop's order, not by tracking. Stage 2 must move
  every `void` call, and the lint rule for `void` promises is part of it.
- `TestClock` moves Effect's clock only. The fresh agent's loop read
  `new Date()`, so its test first needed `advanceClock` too. The loop now
  reads `runner.now()`, and the test moves one clock. The store stamps
  its rows with the same clock, and no SQL reads `'now'`.
- `freshHome()` uses an in-memory database, so a second connection
  cannot bump `data_version`. The moves test proves the first look only.
  The path where riker-tools writes from another process needs a file
  database in the test.
- The service layers still set module globals, so two engines in one
  process still share a brain. Stage 1 removes that.
- The rest of `Engine.start`'s intervals (inbox expiry, event actions,
  triage, the Advisor, merges) and the connectors' `every` are one-line
  moves each, as the fresh agent's change showed. They belong to stage 2,
  each with a test.

Follow-up, with the headless engine: **engine writes off the TUI's
thread.** Once the engine runs as its own process (`riker serve`, §9), its
writes and their lock waits happen there, and the TUI reads and asks for
moves over the bus, so a write lock held by a hook no longer freezes it.
Until then, an engine in-process could do the same by running its writes
in a Bun worker with its own connection. Do it in the daemon if the
daemon comes first.

## 6. Costs

- **Learning curve.** Generators, the error and requirement channels,
  and layers. Most of Riker's code is written by agents, and v4 shipped on
  2026-10-01, so models know v3 better than v4: v3's `Context.Tag` is
  v4's `Context.Service`. Mitigations: pin the version, add an agents'
  doc with the five idioms Riker uses, and point agents at
  `node_modules/effect/src`, whose doc comments carry "When to use" and
  "Gotchas" with examples. Measure the agent cost in stage 0.
- **Function coloring.** Code that calls an Effect-returning function
  becomes Effect or runs it at a boundary. Keeping the store synchronous
  and the TUI at a `ManagedRuntime` boundary is what limits the spread.
- **Lint.** An Effect that is built and never yielded does nothing, which
  is Effect's floating promise. oxlint's type-aware rules do not know
  this, so `riker/no-unyielded-effect` catches the statement form in CI.
  It is syntactic: an Effect passed where a value is ignored still gets
  past it. Effect's language service plugin catches more in the editor.
- **Size and start.** These are measured in §4: +0.5% binary, about
  +10ms per process start. Fiber overhead does not matter for an
  I/O-bound engine.
- **Two idioms during migration.** This is the main risk to the
  cohesion the change is for. Bound it by package and stage, not
  file by file.

## 7. Risks

- **Stability.** Only stable modules are used: `Effect`, `Layer`,
  `Context`, `Scope`, `Schedule`, `FiberSet`/`FiberMap`, `Stream`,
  `Data`, `Clock`, `Semaphore`, `ManagedRuntime`, `Result` and
  `testing/TestClock` are all tagged `@stability stable` in 4.2.1. Avoid
  `effect/unstable/*` (sql, cli, http, rpc, workflow) and Schema's
  unstable parts. 4.x has fixes until at least September 2029.
- **`@effect/sql-sqlite-bun`** serializes access asynchronously; the read
  model and Solid need synchronous reads. Do not adopt it. Wrap
  `bun:sqlite` as a service.
- **Virtual time covers Effect code only.** The TUI's timers, opentui and
  real processes stay on Bun's fake timers or stay integration tests.
  The store stamps rows with the runner's clock, so no SQL reads `'now'`.
- **External plugins** must share core's copy of `effect` (a peer
  dependency). Service identity is the key string, so a second copy of
  core still finds services by key, but two copies of `effect`'s runtime
  are not supported.
- **Sunk cost on a no-go.** Stage 0 is sized so that a no-go costs a few
  days and leaves the tests plan's primitives built.

## 8. Alternatives

- **Hand-built primitives (the tests plan as written).** `spawn`/`quiet`
  (~60 lines), `virtualTime()` over Bun's fake timers, `heldBrain()`, and
  seams that refuse at run time. This gets most of the testing value for
  the least cost. It does not give typed errors, one retry vocabulary,
  scoped shutdown or checked wiring. It is the right fallback.
- **Effection.** Structured concurrency only (scopes, tasks, resources),
  small. It has no DI, typed errors or schedules, so it covers less of
  the brief.
- **neverthrow or a wider `core/result.ts`.** Typed errors only.
- **A DI container (awilix, tsyringe).** Wiring only, and decorators
  besides. Riker's constructor options already do this part.
- **fp-ts.** Merged into Effect's line; not a separate choice now.

## 9. How this meets the open designs

- **Deterministic tests.** §3.1 of the tests plan (spawn, quiet,
  `engine.idle()`, the left-work check) is `FiberSet` plus the engine's
  scope. §3.2's virtual time is `TestClock`, with no global patching; its
  world clock is a custom `Clock` layer. §3.5's held brain is a layer of
  `Deferred`s, and "seams that refuse" become compile errors. §6's
  seeded scheduler has a seam: `Scheduler` is a `Context.Reference`, so a
  test can provide its own per fiber. That is not tried yet. Decide on
  Effect before the plan's slice 2 builds `core/work.ts`.
- **A headless engine.** The engine as a layer graph does not depend on
  the renderer. `riker serve` becomes `Layer.launch(EngineLive)` under a
  runtime whose SIGTERM interrupts it and runs every finalizer, and the
  TUI either builds the same layers in-process or attaches as a client.
  The open questions (who owns the home lock, PTYs, the tmux watch) stay
  questions. Effect makes starting without the renderer and stopping
  cleanly cheap, not the design.
- **Plugins.** A `RikerPlugin` becomes a layer that provides its
  connectors, drafts and actions and requires core's services.
  Loading external plugins has one hard part: an outside package gets its
  own copy of core's module state. A plugin that gets `Store`, `Brain`,
  `Mux` and the logger from context, never by import, removes that.
  `ActionKind`'s lent `ask`/`prompt`/`step`/`write` are already
  capability passing; services make it uniform.
