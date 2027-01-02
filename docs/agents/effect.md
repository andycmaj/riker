# Effect

How the engine's runtime uses Effect, and the idioms a change must follow.
`core/x.ts` means `packages/core/src/x.ts`.

The engine's runtime shell is on Effect (`effect`, pinned at 4.2.1 in
core and the TUI; docs/effect-architecture.md). `core/engine-layer.ts` is
the layer; the TUI's entry point and its context run it. The desk, the
pool and the drivers hand back Effects for what reaches outside Riker's
rows. Everything else stays plain TypeScript, and Effect calls it. Models know v3 better than
v4: v3's `Context.Tag` is v4's `Context.Service`, `Effect.fork` is
`Effect.forkChild`, and `TestClock` comes from `effect/testing`. Each
module's doc comments (`node_modules/effect/src/<Module>.ts`) carry "When
to use" and "Gotchas"; read them, not your memory of v3.

Import each module from its own entry (`import * as Effect from
"effect/Effect"`), never from `"effect"`. The barrel loads all of Effect,
about 50 ms on every riker-tools start, and lint refuses it.

- **Plain ports inside, Effect at the layer.** Code below the layer
  takes a plain TypeScript interface for time and work it does not await
  (the `Runner`, below); the layer implements it with fibers and Effect's
  `Clock`, so a test still steps the engine on one virtual clock. Effect
  is for what reaches outside Riker's rows (the desk, the drivers, the
  pool, a door's tagged errors, a retry `Schedule`); everything else stays
  plain TypeScript.
- **A desk method that reaches outside Riker's rows returns an `Effect`**
  (`core/desk.ts`): it starts, stops, tells or closes an agent, calls
  tmux, git or the brain, or sends. Nothing happens until it runs:
  `desk.run(effect)` runs one to its end as the engine's work,
  `desk.fork(label, effect)` without awaiting it, and the TUI's
  `riker.run`/`riker.fork` do the same through its runtime. A method
  that only reads or writes rows stays plain, and so do `runAction`'s
  `done`, `actionsSettled` and the attached terminal's `viewer` and
  `vimFocused`. A driver's `start`, `stop`, `close` and `deliver` are
  Effects too. Each names the doors whose failures it passes on, in its
  type (`Effect<CloseResult, MuxError>`, a start's `StartError`), so a
  caller handles them with `catchTag`. Where a body still awaits plain
  Promise code (projects.ts, a door), the desk's
  `reach(Door.mux, ...)(work)` wraps it (`core/doors.ts` `through`): a
  rejection that is a named door's tagged error fails the Effect with
  it, anything else is a defect. A door left out is quieter, not wrong.
  Test the same way:
  `await desk.run(desk.close(id))`, never `await desk.close(id)`, which
  only builds it.
- **The pool's turns are a `FiberMap` keyed by task** (`core/agents.ts`,
  from `runner.fibers()`): `request` runs one turn to its end (false when
  one runs or it waits its turn; one asked for while a turn runs is one
  more turn after it, a burst's latest reason, never after a Stop), Stop is `FiberMap.remove`, which
  interrupts the turn and aborts its brain call, and the turn records
  itself stopped as it is interrupted (`Effect.onInterrupt`). The
  engine's stop interrupts every turn; under the layer the map closes
  with the engine's scope. A test that needs a turn mid-flight holds one
  with `holdTurn(pool, id)`.
- **The move under way follows a desk Effect** (`core/undo.ts`): who
  asks, and whether a desk method recorded the move, ride in Node's
  async context through awaits and in the fiber's context through an
  Effect. Effect's scheduler runs many fibers from one callback, so a
  fiber never reads the async context: `desk.run` carries the move into
  the fiber (`undos.carry`), the desk's `reach(...)` carries it back
  out (`undos.within`), and `undos.trackEffect` records an Effect as
  one move.
- **What the engine does not await goes through its `Runner`**
  (`core/runner.ts`): `every(label, ms, fn)` for a loop, `repeat(label,
  schedule, fn)` for one on a `Schedule`, `after(ms, fn)`
  for a timeout (it returns the cancel), `spawn(label, () => promise)`
  for work fired and forgotten, `track(() => promise)` for work a caller
  awaits that the engine still answers for, `idle()` for when no spawned
  or tracked work runs, and `now()` for the time. `run(effect)` and
  `fork(label, effect)` are track and spawn for an Effect (a desk
  call's), and `fibers()` a FiberMap that lives as long as the runner.
  A body for `every` or
  `after` returns nothing (`() => undefined`): write
  `() => { this.fireTimers(); }`, not `() => this.fireTimers()`. A body
  that returns a Promise, an Effect or a value is a type error, because a
  returned Promise or Effect would be dropped unrun. A repeating Effect
  never goes through `core/runner.ts`, which steps a `Schedule` by hand
  and runs only one-shot Effects: run it in the layer (`Effect.repeat`, `FiberSet.run`). The engine hands its
  runner to the pool, the desk and the drivers; code they reach takes
  `this.runner` (the desk's `spawn` or `fork` for a move), never `setInterval`,
  `setTimeout` or `void promise`. `plainRunner()` is for code that builds an
  engine without its layer, and for older tests; a new test of the
  engine's loops, timers or moves runs on the layer (below); `engineLayer` forks each loop and
  timeout into one `FiberSet` and each spawned or tracked work into
  another, every loop on `Schedule.spaced`. Closing the layer's scope is
  the engine's stop: its loops end and the work left is interrupted.
- **A connector's clock is `ctx.every(schedule, () => this.poll())`**:
  the poll now and again after each wait the `Schedule` gives
  (`Schedule.spaced(ms)` for a steady one), each run the engine's work,
  so `idle` waits for a poll in flight and stop interrupts it.
- **A plugin is a layer.** Its `layer` makes its parts from core's
  services (`yield* pluginEnv`: the store, config, the brain and mux,
  the logger) and hands them to its constructors; nothing in a plugin
  package imports core's `logger` (lint refuses it) or reaches for a
  store. What it holds open (a Slack session) closes in a finalizer
  (`Effect.addFinalizer`), which runs when the engine stops. The engine's
  layer builds each plugin's layer in its own scope (`buildPlugins`); an
  `Engine` made without it, and riker-tools, build them now with
  `pluginsNow`. A plugin never builds a runtime of its own.
- **A retry or backoff is a `Schedule`** (`core/schedule.ts`): the
  GitHub gate's `failureBackoff` and `SECONDARY_BACKOFF`, triage's
  `TRIAGE_RETRY`. Inside a fiber, `Effect.retry`/`Effect.repeat` runs
  one. Where the count lives between polls or in the database, the
  caller steps it by hand (`stepper`, `delayAt`), with Random pinned in a
  test. A test steps a policy or runs it under `TestClock`.
- **Work nobody awaits is a ratchet too.** `riker/no-raw-void` flags
  `void promise` in `packages/*/src` but `core/runner.ts` and the
  one-door modules, which keep their own process's plumbing;
  `raw-baseline.json` counts what is left. `riker/no-detached-fiber`
  flags `forkDetach` anywhere, and `Effect.runFork`, `runPromise` and
  `runSync` in src outside the edges (`RUN_EDGES` in
  `packages/cli/script/lint-rules.ts`).
- **The TUI holds one `ManagedRuntime`.** `index.tsx` builds it from
  the engine's options (`engineRuntime(setup)`; the demo's is
  `fixtureSetup`, the sim's `simSetup`), which starts the engine, and
  disposes it at exit. `App` hands it to `context/riker.tsx`, whose
  `riker.run(desk.x())` (awaited) and `riker.fork(label, desk.x())`
  (not) run a key's desk call as the engine's work; `riker.track` and
  `riker.spawn` do the same for a promise. A component hands the Effect
  a desk method returns straight to one of them: it never builds or
  composes one, and never writes `void`. A test's `new Engine` (or
  `installFixture`) gets a runtime over its own runner (`runtimeOf`).
  A test never makes a `ManagedRuntime` of its own but to test this one.
- **A seam is a service.** `class Brain extends Context.Service<Brain,
  BrainFn>()("riker/Brain")`, with a `live` layer that is the real one
  and a `layer(impl)` for a stand-in. The services are Brain, Mux,
  Sender, Embedder and StraySource (`Seams` in `core/services.ts`);
  `engineLayer` requires every one and gathers them into the plain
  `Seams` object (`core/seams.ts`) it hands the engine, so a layer that
  leaves one out does not type-check.
- **The store is handed down.** `makeStore(db, clock)` (`core/store.ts`)
  is one object over one database, with its own change listeners and
  batch counter; no module holds one. It stamps every row with `clock`
  (`store.now()`), and no SQL reads `'now'`: a task_events trigger takes
  its time from a column the writer set, and the store writes the
  `unblocked` event itself. Whoever owns the database makes it:
  `Db.live` opens and migrates riker.db, makes the store and closes it
  after the engine stops, `Db.layer(store)` gives one the caller made
  (`freshHome()` returns the test's), and a plain entry point (the TUI,
  riker-tools, a script, the fixture day, the sim) makes one at start.
  The engine hands it to its pool, drivers, desk, plugins
  (their layer's `Db`, the `Triage` calls, move guards) and the
  read model; the TUI context has `riker.store`. A class reads
  `this.store`; a free function that reads the store takes it first
  (`inTmux(store, task)`), so one that forgets it does not type-check.
  The brain gets it as its second argument from `think()`.
- **The store stays synchronous.** Effect code calls it through
  `Db.useSync((store) => ...)`, and a transaction through
  `Db.batch((store) => ...)`,
  which fails with `DbLocked` when another process held the write lock
  past `busy_timeout`. Nothing awaits between a read and the write it
  guards; where a write must follow a long await (a model call, the
  owner's input), it checks a version instead (`WHERE version = ?`, as
  plans and undo do).
- **A failure in a loop or in spawned work is logged, and the loop goes
  on**: `Effect.catchCause` with the `logged(label)` helper, as a throw in
  a `setInterval` callback did. Tracked work's rejection goes back to its
  caller as it was thrown.
- **A door fails with tagged errors.** Each door module defines its
  failures as `Data.TaggedError` classes and exports their union:
  `BrainError` (`BrainStopped | BrainExited | BrainFailed`, core/brain.ts),
  `MuxError` (`MuxFailed`, core/mux.ts), `ProcError` (`ProcFailed`,
  core/proc.ts), `GhError` (`GhThrottled | GhFailed | GhEmpty`,
  @riker/github), `SlackError` (`SlackFailed | SlackUnset`,
  @riker/slack). A door translates whatever its tool threw into one of
  them, keeping the raw error as `cause`; its message is the tool's own
  words, which callers show. They extend `Error`, so plain callers still
  `await` and catch; read a failure by its `_tag` or class (`troubleOf` for
  GitHub, `isSlackError` for Slack), never by matching its words. A door's Effect form puts the
  union in the type: `Proc.run`/`Proc.checked`, `gh(() => client.x())`.
  A run-to-end child process (git, gh, wt, ps) goes through core/proc.ts;
  a long-lived one (claude's stream, the Slack session, a PTY) keeps its
  own door.
- **A job that reaches a door goes through `Jobs`** (core/jobs.ts):
  `jobs.spawn(Job.x, work)` or `await jobs.run(Job.x, work)`, which never
  rejects (`{ ok: false }`). Under the layer, core/engine-jobs.ts handles
  each tag of the job's door by name with `Effect.catchTags`; a job's
  Effect has no error left in its type, so a new tag does not type-check
  until every job that reaches its door handles it. A throw that is no tag
  of the door is a defect, logged. A new engine job that calls the brain or
  tmux is one `Job` entry and one line in `JOBS`.
- **A test of the engine runs on its layer under `TestClock`**
  (`test/support/effect.ts`):

  ```ts
  test("drains on its next look", () =>
    runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine, idle, spawn } = yield* EngineService;
        yield* TestClock.adjust("250 millis");
        yield* idle;
        expect(store.getMove(id)!.status).toBe(MoveStatus.done);
      }),
    ));
  ```

  `engineTest(store, mux)` uses `freshHome()`'s config and store and the
  seams the test set (`fakeBrain()`, `useSender()`, ...), so those still
  run in `beforeEach`; `packages/core/test/engine-timers.test.ts` and
  `engine-loops.test.ts` are whole files to copy. The layer starts the
  engine before the body runs, but its start-up jobs (reconcile, tmux
  tags) may still run: make tasks, moves and timers inside the body. Wait
  for a promise with `yield* Effect.promise(() => p)`, and use plain
  `expect`. Never `Bun.sleep` in an Effect test.

  A body that ends with spawned or tracked work still running fails, and
  the failure names each label: "the test left work running: reconcile,
  held". End the body with `yield* idle`. Loops and timeouts are not
  counted. A test that proves the scope's close interrupts its work passes
  `{ leavesWork: true }` as `runEngine`'s third argument.

- **Code that waits without an engine takes `Timers`** (`core/runner.ts`,
  the Runner's `after` and `now`): `runInPane`, `waitForMove`,
  `coalesce`, `VimFocus`, `watchTmux`. `sleep(timers, ms)` is its wait.
  Its test runs in `runTimers((timers) => Effect.gen(...))`
  (`test/support/timers.ts`), which puts them on `TestClock`; inside
  `runEngine`, `yield* testTimers` gives them on the engine's clock.

Gotchas:

- `engineTest` reads the test's seams as it is called. Set a brain with
  `fakeBrain()` before it, not in the body.
- `TestClock.adjust` returns once the fibers it woke have suspended. A
  promise they started may still be running, so `yield* idle` before
  asserting what it wrote.
- `idle` waits only for work that went through `spawn` or `track`. A
  promise dropped deeper down (a door's, or a `.then` nobody returns) is
  not counted, so return it into the spawned work.
- `TestClock` moves Effect's clock, `runner.now()` and the rows the
  store stamps, which `engineTest` starts at `TEST_NOW`: `Db.live` makes
  the store on the layer's Clock, and `engineTest` binds a `freshHome()`
  store to it while the layer lives. `Date.now()` and `Bun.sleep` do not
  move, so `frozenClock()`/`withClock()` still name the date for code
  that reads `Date`, and for a store outside the layer. A loop under test reads
  `runner.now()` (`fireTimers` does). One that still reads `new Date()`
  needs both moved: `advanceClock(ms)`, then `TestClock.adjust(ms)`.
- A forked loop's first step is scheduled, not run inline. `every`
  delays its first run by `ms`, as `setInterval` does.
- An Effect that is built and never yielded does nothing. oxlint's promise
  rules cannot see that, so `riker/no-unyielded-effect` flags a statement
  that builds one (`Effect.sleep(1);` with no `yield*`).
