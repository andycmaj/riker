# Deterministic tests: a plan

Riker is event driven: the engine's loops, the moves drain on
`data_version`, the triage worker, timers, the tmux watch, PTYs and
riker-tools in its own process. Many tests wait for those events on the wall
clock: `Bun.sleep`, `setTimeout`, or a poll loop with a fixed budget. Under
load, the wall clock loses. This plan says what the tests wait for, which
seams let them wait without time, and what is left to build.

The rule it argues for: a test waits for the event, never for a time. A
test can do one of four things:

- Await the promise that does the work.
- Step virtual time to a timer.
- Wait for the engine to go quiet.
- Wait for another process's effect, with that process's exit as the only
  other way out.

A fixed sleep stays only where the thing under test is real time in a real
process (a terminal's escape window, tmux). Such a test is an integration
test, and says so.

The engine's runtime is on Effect (docs/agents/effect.md). Its `Runner`,
`engineLayer`, `TestClock` and refusing seams are the seams this plan first
proposed to build by hand. Section 3 says which part each one covers and
what is still missing.

## 1. Inventory

72 test files sleep or set a timer: 61 in the TUI and 11 in the other
packages. Only two of them are in core, and both wait on another process.
Core's other tests wait on `idle` and `TestClock`. Most of the TUI files sleep through a
`settle`/`until` helper that each file defines for itself. The table sorts them by what each
one waits for.

| What it waits for | Where (files) | How to wait for it instead |
|---|---|---|
| A promise it can await: work it started with `void`, or a sleep after a call that was already awaited | `github/poll` (both asks out at once), `slack/remote` (`settled()`: turn finished), `fixtures/sim` (`step`: triage after a poll), `harness-codex/client` (`sleep(0)`), `code-review-plannotator/guide` | `await` it. Where the code does not await it, `yield* idle` (§3.1) |
| A redraw: the TUI's coalesced refresh (`coalesce`, 16ms) and Solid's effects, then `renderOnce()` | `settle(ms = 40)` in most `tui/test/*.tsx`, `until(frame contains)` with a 3-5s budget in 8 | flush the coalescer and render (§3.3), with no time at all |
| A timer in the code under test (its behavior is time) | tui `key-sequences` (chord `SEQUENCE_MS`), `escape-rail` (k,j window), `rail-render` (`SEEN_AFTER_MS + 300`), `error-toast` (toast expiry), `link-mark` (animation, 3 x 500ms) | `TestClock.adjust` to the timer (§3.2) |
| A distinct timestamp (rows ordered by `created_at`, same-millisecond ties) | tui `rail-twins-render` (2ms) | move the engine's one clock (§3.2) |
| Another process's effect (a row, a file, bytes) | core `db-lock` (child holds the lock on purpose), `leaks.ts` (processes ending, 3s settle), `harness-claude/manager-real` (a real `claude`) | look until it is there or the process ends (`seenBefore`, §3.4), as cli `note` and `move-file` do |
| A PTY's bytes or a real child's frame | `escape-rail`, `mouse`, `attached-paste`, `term-view`, `editor-cleanup`, `terminal-chords`, `select-live-agent` (`VIEWER_MS`), `tabs-over-agent`, `pr-dash`, `task-tabs` | the child says it is ready (`agent-up` already does), and the test waits on that line with the child's exit as the other way out. These stay the integration layer |
| Real tmux | `tui/mux-tmux` (sleeps 50-1500ms, `until`) | tmux's own events (`wait-for`, control mode `%output`) in place of sleeps. It stays an integration test on a private `-L` server |
| Jitter on purpose (vary interleavings by sleeping a few ms) | `github/ingest` (`sleep(n % 3)`), `slack/token`, `code-review-plannotator/batches` | a seeded scheduler that picks the order (§6). The property then holds for every seed tried, not for whatever the machine did |

### Absence after a sleep

These tests assert that something did not happen once a sleep is over. They
are the weakest kind. A slow machine makes them pass for the wrong reason,
because the thing did not happen yet. Leftover work from an earlier test
makes them fail for the wrong reason.

- tui `escape-rail`: sleep 300, then no bytes reached the agent (twice), and
  sleep 250 then "still not on the rail".
- tui `mouse`: sleep 200, then no bytes. Sleep 100, then nothing copied.
- tui `key-sequences`: sleep `SEQUENCE_MS * 3`, then the held key ran (and
  nothing else did).
- tui `link-mark`: sleep 500 x3, the frame counter did not move (motion off).
- tui `error-toast`: sleep 60, the info toast is gone and the error stayed.
- tui `rail-render`: sleep `SEEN_AFTER_MS + 300`, the passed-over task was
  not marked seen.

Under virtual time each one becomes "adjust past the window, then assert".
The absence is then real, because every timer due in the window fired.

## 2. Where the nondeterminism comes from

- Timers. The engine's loops (moves 250ms, event actions 2s, tick 30s,
  triage 15s, merges 2min, advisor 10min) run on the `Runner`. The TUI's
  `data_version` poll (400ms), redraw coalescer (16ms), chord and escape
  windows, toasts and seen-after timer are the TUI's own. Poll backoff is
  a `Schedule` (`@riker/github` gate, jittered).
- Work nobody awaits. The engine's goes through `runner.spawn` and
  `runner.fork`, so `idle` waits for it. A promise dropped below that (a
  door's, a `.then` nobody returns) is not counted.
- Other processes. riker-tools (agents, hooks, these tests) talks to the
  engine only through SQLite, and the engine notices by polling
  `data_version`. tmux, `wt`, `gh` and `claude` are seams in unit tests
  (fake-mux, `githubPlugin({ run })`, the `Brain` service) but real in
  integration tests.
- PTYs. They are real children. The OS decides when their bytes arrive.
- The clock. Time is read in three places today. `TestClock` moves Effect's
  clock and `runner.now()`. The store stamps rows with `db.ts` `now()`,
  which is `new Date()`. Four `task_events` triggers use SQLite's `'now'`
  (`SQL_NOW`). Same-millisecond ties are a known flake source (Knowledge
  #74).
- Randomness. Backoff jitter and ids. This is small, but it makes a failing
  interleaving unrepeatable. A test pins Effect's `Random` where a
  `Schedule` jitters.

## 3. The seams

### 3.1 The quiet barrier and left work

The `Runner` (`core/runner.ts`) is the quiet barrier. Work that the engine
does not await goes through `spawn(label, fn)` or `fork(label, effect)`.
Work that a caller awaits goes through `track` or `run`. `idle()` resolves
when none of this work runs. Under `engineLayer`, spawned and tracked work
is a `FiberSet`, so closing the layer's scope interrupts it. `riker/no-raw-void` and
`riker/no-detached-fiber` keep new work on the runner, and
`raw-baseline.json` counts what is left. A test of the engine yields
`idle` after anything that fires work.

Code that waits without an engine (`runInPane`, `waitForMove`, `coalesce`,
`VimFocus`, `watchTmux`) takes `Timers`, the runner's `after` and `now`.
Its test runs in `runTimers` (`core/test/support/timers.ts`), which puts
those timers on `TestClock`.

The left-work check is still to build. It fails a test that leaves
spawned or tracked work running, and names the work:

- If spawned or tracked work still runs when the layer's scope closes, a
  test on the layer (`runEngine`) fails at once. The failure names each
  label, for example "the test left work running: pool.run RIKER-0003".
  Loops are not counted, because a loop runs until the engine stops.
- A test on `plainRunner` cannot interrupt a promise, so its leftover work
  can run into the next test. For now the preload prints a warning that
  names the work. When those tests move to the layer (§4), the warning
  becomes a failure.

The check fails at once on the layer because few tests run there today,
and each new one starts clean.

### 3.2 Virtual time and one clock

`TestClock` is the virtual time. `engineTest` starts it at `TEST_NOW`,
and `TestClock.adjust(ms)` fires every loop and timeout due in that time.
`runner.now()` reads the same clock. A test that adjusts and then yields
`idle` sees the work that the woken fibers started. Bun's fake timers are
not used.

The engine has one clock, the runner's:

- The store gets the clock from `makeStore(db, clock)` and stamps rows
  with it. `db.ts` `now()` is removed.
- No SQL reads `'now'`. The four triggers that use `SQL_NOW` take their
  time from a column that the writer set on the row, as `ev_task_created`
  and `ev_session_ended` already do. Where no such column exists, the store
  writes the event row itself.
- Under the layer, one `TestClock.adjust` moves every timestamp. A test
  that does not use the layer freezes `Date` with `frozenClock()`, as
  today. The TUI's own reads of `Date` (ages on the rail) stay on
  `frozenClock()`.

The writer passes the time, rather than SQLite reading a clock row,
because the store is already synchronous code under the runner. A clock row
needs a test to write it on each adjust, and nothing in `TestClock` does
that.

The model test (§3.6) needs no separate world clock. Only an action
("hours pass", "next day") moves `TestClock`. A promise the engine awaits
still settles in real time, so nothing that waits hangs on a frozen date. Real processes (PTYs, tmux, riker-tools) keep real time.

### 3.3 The TUI's settle without time

`tui/test/support/render.ts` gives one `boot()` to the TUI files that each
define `settle`/`until`. Its `settle()` flushes the Riker context's
coalescer (`redraw.flush()`), waits for the runtime's `idle`, and calls
`renderOnce()`, with no sleep. `until(frame contains)` stays for frames
that wait on a PTY child, with the child's exit as the way out.

### 3.4 Other processes: wait for the effect or the exit

`seenBefore(look, ended)` (`core/test/support/wait.ts`) looks until the
thing is there or the process that makes it ended, then looks one last
time. The poll's period never decides the outcome, and the test's own
timeout is the only budget. cli `note.test.ts` uses it for the move that
riker-tools queues. On the engine side, tests call `engine.drainMoves()`
directly, or adjust the clock to the drain loop.

### 3.5 Held boundaries: the test answers, in the order it picks

Riker's work crosses into slow things: the model and other writers. At
that point a test holds the work and lets it go one at a time, in place of
racing it.

- Refusing seams. Every test starts with a brain, a mux and a stray source
  that refuse (`core/test/support/seams.ts`). If a test calls one, the test
  fails, also when the code caught the throw. A missing fake is a failure,
  not a real call.
- A held turn. `holdTurn(pool, id)` holds one pool turn mid-flight.
- A held brain (to build). `heldBrain()` in test support: each `think()`
  joins a pending list (role, task, prompt) and waits until the test calls
  `answer(id, reply)` or `fail(id, error)`. `pending()` reads the list.
  opencode's drive backend has this shape. It gives the test the order of
  concurrent turns, and makes "nothing was asked" a real assertion: after
  `idle`, `expect(brain.pending()).toEqual([])`.
- A held writer (to build). nightmail steps two real dispatcher instances
  against each other through a wrapper on the database. Each query matches
  a named point (lease, claim, record), and the instance parks there. A
  step releases one park and waits until it parks again or finishes. The
  same wrapper over Riker's store (`Db.batch`) parks named writes: claim a
  move, take a pool slot, close a session. A test then puts the engine and
  a second writer (riker-tools' `enqueueMove`, a hook) in any order.

### 3.6 A model test of the engine

A model-based test drives the real engine through seeded sequences of
actions and checks invariants after each one. It runs on fast-check
(`fc.commands` with `fc.asyncModelRun`) inside `bun test`. There is no
second runner and no native binary. Its layout is nightmail's, in
`packages/fixtures/test/model/`:

- `engine.types.ts`: the actions, observations and presets.
- `engine.model.ts`: the reference model, pure (it imports nothing from
  `src/`): its state, weighted choices of what can happen next, the reply
  it expects from each action, idle rules and temporal properties.
- `engine.host.ts`: the real engine on `engineLayer` under `TestClock`
  (`runEngine`), on a scratch home, over fake-mux, the held brain (§3.5),
  the sim's offline GitHub and a fake Slack transport. An action returns
  once the engine is idle.
- `campaigns/engine.json`: fixed cases that run before any seed: a
  control, a canary, and one case for each bug the model found.

Actions:

- The world: a GitHub event (`sim:do`'s vocabulary), a Slack message,
  hours passing, the next day (a `TestClock.adjust`).
- The owner: start, stop, done, note, remind, link a PR, undo.
- An agent's hooks: session start, activity, Stop, `done`, a move it asks.
- The brain: answer, fail or hold a pending turn.
- The process: restart (close the layer's scope, then build another layer
  over the same home) and crash (drop the runtime without running its
  finalizers).

Idle rules, checked whenever the engine is idle:

- An open task has at most one live session.
- A task's `agent_state` agrees with its sessions.
- The pool never runs more than `maxActiveAgents`.
- Nothing waits while a slot is free and the cap is not reached.
- No message sits in `triaging`.
- At most one open task holds a PR (`works_on`, `reviews`).
- The read model's reads touch only the tables they name.
- Undo of the last owner move restores what it changed, or refuses.

Temporal properties, over the whole run's events:

- A move finishes exactly once.
- A due timer fires once, also across a restart or crash.
- A task's `agent_state` changes only by the lifecycle's named
  transitions.

Proof that the model catches things, from nightmail:

- A canary. The model names one bug that the host can inject on request,
  and a campaign case expects it caught. A rule that never fires is then
  seen.
- Planted bugs. `plants.json` holds one-line mutations of `src/` (file,
  old line, new line). A script applies each one in a scratch worktree and
  expects the model to fail. nightmail keeps 21 and catches 21.

Every failure prints its seed and path, which replay it with
`fc.assert(..., { seed, path })`.

### 3.7 The tiers

| Tier | What runs | Where | Budget |
|---|---|---|---|
| `bun test` | the campaign and a few fixed seeds | every `bun test`, so `bun run check` | under 20 seconds |
| Per change | the campaign and a range of seeds that rotates every run, printed for replay | `bun run push`, after the check. A failure stops the push | 60 seconds |
| Scheduled | deep walks from the campaign cases | a nightly GitHub Actions workflow on `ubuntu-latest`. A failure opens an issue with the replay seed, which Riker's triage then sees | about 15 minutes |

The scheduled workflow never posts `riker/check`, which stays the local
check before main (docs/check-before-main.md). The repository is public, so
the nightly run costs no Actions minutes.

### 3.8 Outside tools considered

| Tool | What it is | Fit here |
|---|---|---|
| FoundationDB simulation | The whole database on one thread in a simulator: every network, disk and clock call through an interface, `BUGGIFY` fault points, seeded | The model to copy for §6. The `Runner` and `TestClock` are that interface for our async work and time. Its tooling is C++/Flow only |
| TigerBeetle VOPR | Deterministic state machines under a simulated network, storage and clock, seeded faults, run for hours | Same lesson. It is the scheduled tier of §3.7 |
| Antithesis | A deterministic hypervisor: runs containers unchanged, explores and replays | It covers tmux, PTYs and riker-tools with no seams. But it is a paid service on Linux containers, not for a laptop test run |
| madsim, turmoil | Rust: swap the tokio runtime for a simulated one | Rust only. The idea (replace the runtime at one seam) is Effect's `Scheduler` service (§6) |
| Shadow | Runs real Linux binaries over a simulated network | Linux and network only. Riker's processes talk through SQLite and tmux, not sockets |
| Bun fake timers, @sinonjs/fake-timers | Fake timers for JS | Not used. `TestClock` moves the engine's time, and a frozen `Date` covers the rest |
| fast-check | Property and model-based tests in the project's runner: `fc.commands` (model-based, shrinking), `fc.scheduler()` (seeded promise interleavings), `fc.asyncProperty` | The runner for §3.6. It runs inside `bun test`, MIT, mature |
| tear (`anomalyco/tear`, MIT) | Model-based and property tests that drive real apps through hosts: seeded weighted choices, shrinking, `tpbt1_` replay tokens, a viewer. Separately, deterministic simulation: native shims below the runtime and a Bun preload for `*.dst.test.ts` | If fast-check's shrinking or replay is not good enough, tear is the fallback for §3.6. Its simulation side is an option for §6 |

How tear is used where it is used. Two suites use it, and neither uses
tear's simulation side:

- opencode (`@anomaly/tear` from npm) has one model test,
  `core/test/instructions/cache/prompt-cache.tear.ts`, run by `tear test`
  (`--runs 25 --seed 1` in CI, `--time 10m` for a long run). It drives the
  real session runner over one database, with a fake model that records
  each request. It has 21 kinds of action, among them steps, forks,
  reverts, compaction, tool and MCP changes, hours passing and restart. After each
  action it checks the request bytes: prefix-stable, view-equals-truth,
  no-op-silence, restart-determinism. Its drive mode
  (`packages/protocol/src/simulation.ts`) is end to end: the real TUI and
  server, driven over JSON-RPC. Its waits are still wall time.
- nightmail (`api/tear/`, tear's `@tear/mbt` and `@tear/host` pinned to a
  revision) has the six checkers and five safety models that §3.6 copies.
  Its pure models run beside real hosts over a disposable Postgres. It has
  campaigns, idle rules, temporal properties, canaries, planted bugs and
  rotating seeds. Its scheduled tier adds edge coverage to depth 2.
  Per-change runs take about 6 minutes, the scheduled one about 15.

Sources: opencode's [drive protocol](https://github.com/anomalyco/opencode/blob/dev/packages/protocol/src/simulation.ts)
and [prompt-cache model](https://github.com/anomalyco/opencode/blob/dev/packages/core/test/instructions/cache/README.md);
nightmail's [tear suite](https://github.com/anomalyco/nightmail/pull/599);
[tear](https://github.com/anomalyco/tear).

## 4. Order of work

Built:

- The `Runner` with `spawn`, `track` and `idle`, and the `Timers` port.
- The engine layer under `TestClock`, and `runTimers`.
- The refusing seams and `holdTurn`.
- The lint rules for work nobody awaits.
- Core's tests on `idle` and `TestClock`, with no sleep.
- `seenBefore`, with the cli `note` and `move-file` tests on it.

To build, in order:

1. The one clock (§3.2): the store takes the runner's clock, and no SQL
   reads `'now'`.
2. The left-work check (§3.1): a failure on the layer, and a warning on
   `plainRunner`.
3. Move the engine tests that build `new Engine` on `plainRunner` to the
   layer. The left-work warning then becomes a failure.
4. The held brain and the held writer (§3.5), with the driver and desk
   tests on them.
5. The shared TUI `boot()`/`settle()` with no sleep, and the TUI files
   converted to it.
6. `mux-tmux` on tmux's own events, and PTY tests on the child's ready
   line.
7. The model test spike on fast-check (§3.6): the moves drain and pool
   slots, restart and crash, three idle rules, a canary and two planted
   bugs.
8. The full model, `plants.json` and its script, and the three tiers
   (§3.7).
9. Deterministic simulation (§6).

Each step ships with the converted files run 50 times under parallel load.

## 5. Decisions

- Virtual time: Effect's `TestClock`. Bun's fake timers are not used, and
  the model test needs no separate world clock (§3.2).
- SQLite's `'now'`: the writer passes the time. The store takes the
  runner's clock, and no SQL reads `'now'` (§3.2). A clock row needs a
  test to write it on every adjust, and nothing in `TestClock` does that.
- The left-work check: a layer test fails at once. A `plainRunner` test
  gets a warning until it moves to the layer (§3.1).
- The model test's runner: fast-check inside `bun test`, with nightmail's
  layout. If fast-check's shrinking or replay is not good enough, tear is
  the fallback (§3.6).
- The tiers: the campaign and fixed seeds run in `bun test`. Rotating
  seeds run in `bun run push`, with a 60-second budget. If the nightly GitHub
  Actions run fails, it opens an issue (§3.7).

## 6. Deterministic simulation, later

The model test chooses the actions from a seed. Within an action, the
engine's own fibers still run in whatever order Effect's scheduler gives
them. Deterministic simulation chooses that order too, so an interleaving
inside one step is found and replays exactly.

- The seams are Effect's. Its `Scheduler` is a service that a layer can
  replace: a seeded scheduler picks which ready fiber runs next. Only an
  adjust from the test makes `TestClock` fire timers. The held brain and held
  writer become choices that the seed makes.
- tear's simulation side is the other option: `@anomaly/tear/bun` as a
  preload runs `*.dst.test.ts` files in isolated workers with
  `dst.advanceMs`, `runAllTimers`, `withSchedule` and a seed. Its native
  shims move the clock below JS (untested on `bun:sqlite`).
- Still outside it: tmux, PTYs and `claude`. They stay the integration
  layer (§1), or each becomes a process host that speaks a protocol, as
  opencode's drive mode does for its TUI and model provider.
- When: after the model test runs on its tiers and finds a bug that it
  cannot reproduce, because the order inside one step decides it.
