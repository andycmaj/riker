# Deterministic tests: a plan

Riker is event driven: the engine's intervals, the moves drain on
`data_version`, the triage worker, timers, the tmux watch, PTYs and
riker-tools in its own process. Many tests wait for those events on the wall
clock (`Bun.sleep`, `setTimeout`, a poll loop with a fixed budget), and under
load the wall clock loses. This plan says what the tests wait for, what tools
exist for doing it without time, and what to build here.

The rule it argues for: **a test waits for the event, never for a time.** It
awaits the promise that does the work, steps virtual time to a timer, waits
for the system to go quiet, or waits for another process's effect with that
process's exit as the only other way out. A fixed sleep is left only where
the thing under test is real time in a real process (a terminal's escape
window, tmux), and then it is an integration test, said to be one.

## 1. Inventory

71 test files sleep or set a timer (about 140 sites); most of the TUI ones
do it through a `settle`/`until` helper each file defines for itself.
Classified by what each one is really waiting for:

| What it waits for | Where (files) | How to wait for it instead |
|---|---|---|
| **A promise it could await**: work it started with `void`, or a sleep after a call that was already awaited | core `home` (8), `driver` (280: turn after `startAgent`), `task-notes`, `brain-docs` (`settle` 20ms: the window start after `acceptDocs`), `action-cancel`, `guide-checkout` (`while isRunning sleep 5`), `guide-action`, `github/poll` (both asks out at once), `slack/remote` (`settled()`: turn finished), `fixtures/sim` (`step`: triage after a poll) | `await` it; where the code fires it with `void`, a quiet barrier (§3.1) |
| **A redraw**: the TUI's coalesced refresh (`coalesce`, 16ms) and Solid's effects, then `renderOnce()` | `settle(ms = 40)` in ~40 `tui/test/*.tsx`; `until(frame contains)` with a 3-5s budget in 8 | flush the coalescer and render (§3.3); no time at all |
| **A timer in the code under test** (its behavior *is* time) | `key-sequences` (chord `SEQUENCE_MS`), `escape-rail` (k,j window), `driver` (start hold `startHoldMs` 40ms), `rail-render` (`SEEN_AFTER_MS + 300`), `error-toast` (toast expiry), `link-mark` (animation, 3 x 500ms), `projects` (tmux watch debounce), `coalesce` (`tick`), `moves` (`setTimeout(drain, 10)` + `pollMs: 5`), `pane` (`pollMs: 5` + 20ms) | virtual time (§3.2): advance to the timer |
| **A distinct timestamp** (rows ordered by `created_at`, same-millisecond ties) | `knowledge-search` (5ms), `task-notes` (5ms), `rail-twins-render` (2ms) | `advanceClock(ms)` under a frozen clock; a sleep only for SQLite's own `'now'` (§2) |
| **Another process's effect** (a row, a file, bytes) | cli `note` (riker-tools queues a move: 200 x 50ms), `db-lock` (child holds the lock: deliberate), `leaks.ts` (processes ending, 3s settle) | look until it is there or the process ends (`seenBefore`, §3.4) |
| **A PTY's bytes or a real child's frame** | `escape-rail`, `mouse`, `attached-paste`, `term-view`, `editor-cleanup`, `terminal-chords`, `select-live-agent` (`VIEWER_MS`), `tabs-over-agent`, `pr-dash`, `task-tabs` | the child says it is ready (`agent-up` already does) and the test waits on that line with the child's exit as the other way out; keep these as the integration layer |
| **Real tmux** | `tui/mux-tmux` (sleeps 50-1500ms, `until`) | tmux's own events (`wait-for`, control mode `%output`) instead of sleeps; stays an integration test on a private `-L` server |
| **Jitter on purpose** (vary interleavings by sleeping a random-ish few ms) | `concurrent`, `github/ingest` (`sleep(n % 3)`), `slack/token`, `code-review-plannotator/batches` | a seeded scheduler that picks the order (§3.6, §6); the property then holds for every seed tried, not for whatever the machine did |

### Absence after a sleep (the weakest kind)

These assert that something did **not** happen once a sleep is over. A slow
machine makes them pass for the wrong reason (the thing had not happened
*yet*), and leftover work from an earlier test makes them fail for the wrong
reason:

- core `home`: "Start on Home does nothing" (`void startAgent`, sleep 10,
  no brain calls). Fixed here: it awaits the start's answer.
- tui `escape-rail`: sleep 300, then no bytes reached the agent (twice), and
  sleep 250 then "still not on the rail".
- tui `mouse`: sleep 200, no bytes; sleep 100, nothing copied.
- tui `key-sequences`: sleep `SEQUENCE_MS * 3`, then the held key ran (and
  nothing else did).
- tui `link-mark`: sleep 500 x3, the frame counter did not move (motion off).
- tui `error-toast`: sleep 60, the info toast is gone and the error stayed.
- tui `rail-render`: sleep `SEEN_AFTER_MS + 300`, the passed-over task was
  not marked seen.
- core `driver`: sleep 40, the stuck start's hold let go.

Under virtual time each becomes "advance past the window, then assert", and
the absence is real: every timer due in the window has fired.

## 2. Where the nondeterminism comes from

- **Timers.** The engine's intervals (moves 250ms, event actions 2s, tick
  30s, triage 15s, merges 2min, advisor 10min), the TUI's `data_version`
  poll (400ms) and redraw coalescer (16ms), the start hold, chord and escape
  windows, toasts, the seen-after timer, poll backoff (`@riker/github`
  `gate.ts`, jittered).
- **Fire-and-forget promises.** About 35 `void this.x()` calls across core
  (`engine` 15, `desk` 6, `driver` 3, `agents` 2), the GitHub and Slack
  connectors (6) and triage. Nothing can tell when they are done, so a test
  sleeps, and a test that ends before them leaves them running into the next
  test (every test file shares one process and one global brain).
- **Other processes.** riker-tools (agents, hooks, these tests) talks to the
  engine only through SQLite; the engine notices by polling `data_version`.
  tmux, `wt`, `gh` and `claude` are behind seams in unit tests (fake-mux,
  `githubPlugin({ run })`, `setBrain`) but real in integration tests.
- **PTYs.** Real children; when their bytes arrive is the OS's business.
- **The clock.** `frozenClock`/`withClock`/`advanceClock` freeze `Date` and
  not `performance.now()`; SQLite's `'now'` (the `task_events` triggers,
  defaults on `created_at`) is never frozen. Same-millisecond ties are a
  known flake source (Knowledge #74).
- **Randomness.** Backoff jitter (`Math.random`), ids. Small, but it makes a
  failing interleaving unrepeatable.

## 3. Proposal

### 3.1 A quiet barrier for in-process work (core)

`core/work.ts`: one way to start work nobody awaits.

```ts
spawn("pool.run RIKER-0003", () => this.run(taskId, reason));
await quiet(); // resolves when nothing spawned is still running
```

- Every `void promise` in `packages/*/src` becomes `spawn(label, fn)`. A lint
  rule (`riker/no-void-promise`, beside `no-wall-clock`) keeps it that way.
- `quiet()` resolves once the in-flight count is zero and stays zero through
  a microtask flush (work that spawns work is waited for too). Tests call it
  instead of sleeping after anything that fires work.
- The test preload's `afterEach` fails a test that leaves spawned work
  running, naming it: "the test left work running: pool.run RIKER-0003".
  That turns today's cross-test races (leftover work writing into the next
  test's brain or home) into a failure in the test that caused them.
- Its cost in production is a counter and a `Set` of labels; `riker-tools
  perf` can show what is in flight.
- The engine exposes it as `engine.idle()`. opencode's session runner does
  the same (`awaitIdle`): idle is something the system says about itself,
  so the model test (§3.6) steps on it as unit tests do, and so does
  Effection's or Effect's scope if core ever moves to one (the seam is the
  same; the library would add cancellation, not determinism).

### 3.2 Virtual time (test support, no core seam)

Bun 1.3.6 ships fake timers (`jest.useFakeTimers()` from `bun:test`).
Checked here: `advanceTimersByTime(30_000)` fires a 30s `setTimeout` and a
1s `setInterval` 30 times, moves `Date.now()` and `performance.now()` by
30,000, and resolves a pending `Bun.sleep(5000)`. That covers the engine's
intervals, `coalesce`, the chord and escape windows, the start hold, toasts,
`waitForMove`'s poll and `watchTmux`'s debounce with no injected scheduler.

`test/support/clock.ts` gains `virtualTime(at = TEST_NOW)`:

```ts
const time = virtualTime();      // fake timers + Date at TEST_NOW, per test
await time.advance(SEQUENCE_MS); // fire due timers, then await quiet()
await time.runDue();             // the next due timer only
```

`frozenClock` stays for tests that only need a fixed date.

**Reading the time is not waiting.** Fake timers move both together. A
test that runs real work (the model test, §3.6) wants them apart, as
opencode's prompt-cache harness has them: its clock's
`currentTimeMillis` is the test's `world.now`, and its `sleep` is real.
The date moves only when the test moves it (an action "hours pass", "next
day"), and nothing that waits can hang on a frozen date. nightmail's
hosts do the same in plain JS: `Date` is a base the test sets plus real
time elapsed since. For Riker that is a `worldClock(at)` in test support
beside `frozenClock`: `Date` at `at` plus elapsed, `advance(ms)` moves the
base, timers untouched.

**SQLite's `'now'`.** nightmail moves Postgres's clock with the JS one: a
`tear_clock` schema whose `now()` is the real one plus an offset held in a
one-row table, first on the `search_path`, with column defaults rewritten
to call it; the host writes the offset whenever it moves `Date`. The
SQLite version is a one-row `clock` table (offset `0` in production) that
every trigger and default reads as a modifier, `datetime('now',
(SELECT offset FROM clock))`, which `virtualTime`/`worldClock` write. The
other way is for the writer to pass `at`, which moves the time into code
the tests already control; which one is a question below. Real processes
(PTYs, tmux, riker-tools) keep real time either way.

### 3.3 The TUI's settle without time

`tui/test/support/render.ts`: one `boot()` for the ~40 files that each
define `settle`/`until`. Its `settle()` flushes the Riker context's
coalescer (`redraw.flush()`, exposed on the context for tests), awaits
`quiet()`, and calls `renderOnce()`: no sleep. `until(frame contains)` stays
for frames that wait on a PTY child, with the child's exit as the way out.

### 3.4 Other processes: wait for the effect or the exit

`test/support/wait.ts` `seenBefore(look, ended)`: look until the thing is
there or the process that would make it has ended. The poll's period never
decides the outcome, and the test's own timeout is the only budget (added
here; cli `note.test.ts` uses it). For the engine side, tests already call
`engine.drainMoves()` directly; `waitForMove` under virtual time needs no
change.

### 3.5 Held boundaries: the test answers, in the order it picks

Where Riker's work crosses into something slow (the model, another
writer), a test holds it there and lets it go one at a time, instead of
racing it.

- **A held brain.** `heldBrain()` in test support: each `think()` joins a
  pending list (role, task, prompt) and waits until the test calls
  `answer(id, reply)` or `fail(id, error)`. `pending()` reads the list.
  opencode's drive backend is this shape (`llm.request` waits for the
  driver's `llm.chunk` and `llm.finish`; a scenario's `hold`/`release`
  pauses a reply midway). It gives the test the order of concurrent turns,
  and makes "nothing was asked" a real assertion: after `engine.idle()`,
  `expect(brain.pending()).toEqual([])`.
- **A held writer.** nightmail steps two real dispatcher instances against
  each other by wrapping the database: each query is matched to a named
  point (lease, claim, record), the instance parks there, and a step
  releases one park and waits until it parks again or finishes. A crash
  bumps the instance's generation, after which its queries never return.
  The same wrapper over Riker's store, parking named writes (claim a move,
  take a pool slot, close a session), lets a test put the engine and a
  second writer (riker-tools' `enqueueMove`, a hook) in any order.
- **Unknown destinations fail.** opencode routes all HTTP through a route
  table, and an unregistered destination fails loudly. Riker's seams
  (`githubPlugin({ run })`, the Slack transport, `setBrain`) should
  default to refusing in tests, so a missing fake is a failure, not a
  real call.

### 3.6 A model test of the engine

A model-based test drives the real engine through seeded sequences of
actions and checks invariants after each one. Its shape is nightmail's
(the largest suite read, six core checkers and five safety models), in
`packages/fixtures/test/model/`:

- `engine.types.ts`: the actions, observations and presets.
- `engine.model.ts`: the reference model, pure (it imports nothing from
  `src/`): its state, weighted choices of what can happen next, the reply
  it expects from each action, idle rules and temporal properties.
- `engine.host.ts`: the real engine on a scratch home, over fake-mux, the
  held brain (§3.5), the sim's offline GitHub, a fake Slack transport and
  the world clock (§3.2), as `open`/`act`/`observe`/`close`. An action
  returns once the engine is idle (§3.1).
- `campaigns/engine.json`: fixed cases, run before any seed: a control, a
  canary, and one case per bug the model has found.

Actions:

- the world: a GitHub event (`sim:do`'s vocabulary), a Slack message,
  hours passing, the next day;
- the owner: start, stop, done, note, remind, link a PR, undo;
- an agent's hooks: session start, activity, Stop, `done`, a move it asks;
- the brain: answer, fail or hold a pending turn;
- the process: **restart** (stop the engine, start another over the same
  home, as opencode's model restarts over the same database) and **crash**
  (drop it without stopping, as nightmail's crash does).

Idle rules, checked whenever the engine is idle:

- an open task has at most one live session; `agent_state` agrees with its
  sessions;
- the pool never runs more than `maxActiveAgents`; nothing waits while a
  slot is free and the cap is not reached;
- no message sits in `triaging`; a PR is held (`works_on`, `reviews`) by
  at most one open task;
- the read model's reads touch only the tables they name;
- undo of the last owner move restores what it changed, or refuses.

Temporal properties, over the whole run's events: a move is finished
exactly once; a due timer fires once, a restart or crash between included;
a task's `agent_state` changes only by the lifecycle's named transitions.

Proof the model catches things, from nightmail:

- **A canary**: the model names one bug the host can inject on request,
  and a campaign case expects it caught, so a rule that never fires is
  seen.
- **Planted bugs**: `plants.json` holds one-line mutations of `src/`
  (file, old line, new line), and a script applies each in a scratch
  worktree and expects the model to fail. nightmail keeps 21 and catches
  21.

Tiers, from nightmail's runner: `bun test` runs the campaign and a few
fixed seeds; a per-change script runs the campaign plus a range of seeds
that rotates every run and is printed for replay; a scheduled run adds
deep walks from the campaign cases and a time budget. Every failure prints
its replay token.

### 3.7 Outside tools considered

| Tool | What it is | Fit here |
|---|---|---|
| FoundationDB simulation | The whole database on one thread in a simulator: every network, disk and clock call through an interface, `BUGGIFY` fault points, seeded | The model to copy for §6: §3.1 + §3.2 are that interface for our async work and time. Its tooling is C++/Flow only |
| TigerBeetle VOPR | Deterministic state machines under a simulated network, storage and clock, seeded faults, run for hours | Same lesson; the scheduled tier of §3.6 |
| Antithesis | A deterministic hypervisor: runs containers unchanged, explores and replays | Would cover tmux, PTYs and riker-tools with no seams, but it is a paid service on Linux containers; not for a laptop test run |
| madsim, turmoil | Rust: swap the tokio runtime for a simulated one | Rust only; the idea (replace the runtime at one seam) is `spawn`'s held mode (§6) |
| Shadow | Runs real Linux binaries over a simulated network | Linux, network-focused; Riker's processes talk through SQLite and tmux, not sockets |
| @sinonjs/fake-timers | Fake timers for JS | Bun's own fake timers do the same (checked above); no dependency needed |
| fast-check | Property and model-based tests in the project's runner: `fc.commands` (model-based, shrinking), `fc.scheduler()` (seeded promise interleavings), `fc.asyncProperty` | Runs inside `bun test`, MIT, mature. Its scheduler wants the promises it orders handed to it, which §3.1's `spawn` gives it. The fallback runner for §3.6 |
| tear (`anomalyco/tear`, MIT) | Model-based and property tests that drive real apps through hosts; seeded weighted choices, shrinking, `tpbt1_` replay tokens, a viewer; and, separately, deterministic simulation: native shims below the runtime and a Bun preload for `*.dst.test.ts` | The runner for §3.6; its simulation side is §6 |

**How tear is used, where it is used.** Two suites, neither of which uses
tear's simulation side:

- **opencode** (`@anomaly/tear` from npm) has one model test,
  `core/test/instructions/cache/prompt-cache.tear.ts`, run by `tear test`
  (`--runs 25 --seed 1` in CI, `--time 10m` for a long run). It drives the
  real session runner over one database with a fake model that records
  each request, through 21 kinds of action (steps, forks, reverts,
  compaction, tool and MCP changes, hours passing, restart), and checks
  the request bytes after each: prefix-stable, view-equals-truth,
  no-op-silence, restart-determinism. A step runs the session until it is
  idle; the clock moves only when an action moves it; sleeps are real.
  Its unit tests also use `propTest` from `@anomaly/tear/pbt/bun` inside
  `bun test`. Its other simulation, drive mode
  (`packages/protocol/src/simulation.ts`), is end to end: the real TUI
  and server, with the UI and the model provider driven over JSON-RPC.
  Its waits are still wall time (`until` text polled every 100ms for up to
  30s, a checkpoint at three equal captures 150ms apart); it compares the
  TS client with the Rust one and does not explore interleavings.
- **nightmail** (`api/tear/`, tear's `@tear/mbt` and `@tear/host` pinned
  to a revision, with the CLI) has the six checkers and five safety models
  §3.6 copies: pure models beside real hosts over a disposable Postgres,
  campaigns, idle rules and temporal properties (`dispatch.once`: a
  possibly accepted row is never resent), canaries, planted bugs, rotating
  seeds, BFS edge coverage to depth 2 in the scheduled tier. Virtual time
  is the `Date` and `tear_clock` pair of §3.2; concurrency is the parked
  instances of §3.5. Per-change runs take about 6 minutes, the scheduled
  one about 15.

Sources: opencode's [drive protocol](https://github.com/anomalyco/opencode/blob/dev/packages/protocol/src/simulation.ts)
and [prompt-cache model](https://github.com/anomalyco/opencode/blob/dev/packages/core/test/instructions/cache/README.md);
nightmail's [tear suite](https://github.com/anomalyco/nightmail/pull/599);
[tear](https://github.com/anomalyco/tear).

Recommendation: build §3.1, §3.2 and §3.5 first (every option needs
them), then spike §3.6 on tear's model runner with nightmail's layout: the
moves drain and pool slots, restart and crash, three idle rules, a canary
and two planted bugs. The spike answers: does `tear test` need tear's
native CLI binary here, how long 100 runs take, and how a failure reads
and replays. If it costs more than it finds, fast-check's `fc.commands`
inside `bun test` runs the same model and host.

## 4. Order of work

1. The two worst offenders (done here, with stress runs as proof): cli
   `note.test.ts` and core `home.test.ts`.
2. `core/work.ts` (`spawn`, `quiet`, `engine.idle()`), the lint rule,
   every `void promise` moved over; the preload's left-work check.
3. `virtualTime()` and `worldClock()`; the SQLite clock (§3.2); convert the
   absence-after-sleep tests first (§1), then the timer-behavior ones.
4. The held brain and the refusing seams (§3.5); the driver and desk
   tests on them.
5. The shared TUI `boot()`/`settle()` with no sleep; convert the ~40 files.
6. The model test spike (§3.6), then the full model and its tiers.
7. `mux-tmux` on tmux's own events; PTY tests on the child's ready line.
8. Deterministic simulation (§6).

Each step ships with the converted files run 50 times under parallel load.

## 5. Open questions

- Time: Bun's fake timers, the world clock, or both (fake timers for unit
  tests of a timer, the world clock for the model test)?
- The left-work check: fail the test at once, or warn for a while?
- SQLite `'now'`: a `clock` row every trigger reads, or the writer passes
  the time?
- The model test's runner: tear (a second runner beside `bun test`, maybe
  a native binary), or fast-check inside `bun test`?
- Where the per-change and scheduled tiers run: a script on this machine,
  or CI?

## 6. Deterministic simulation, later

The model test chooses the **actions** from a seed; within an action, the
engine's own work still runs in whatever order the event loop gives it.
Deterministic simulation chooses that order too, so an interleaving
inside one step is found, and replays exactly.

- **The seams are the ones above.** `spawn` in held mode queues spawned
  work and the seed picks what runs next (tear's
  `TaskHostScheduler.defer(label, fn)` is the same seam); the virtual clock
  fires timers only when the scheduler says; the held brain and held
  writer become choices the seed makes.
- **tear's simulation side** offers the rest: `@anomaly/tear/bun` as a
  preload runs `*.dst.test.ts` files (or any that import
  `@anomaly/tear/dst`) in isolated workers with `dst.advanceMs`,
  `runAllTimers`, `withSchedule` and a seed, and its native shims move the
  clock below JS, SQLite's own `now` included (untested on `bun:sqlite`).
  That would retire the SQLite clock row of §3.2.
- **Still outside it:** tmux, PTYs and `claude`. They stay the integration
  layer (§1), or each becomes a process host speaking a protocol, as
  opencode's drive mode does for its TUI and model provider.
- **When:** after the model test runs on its tiers and finds a bug it
  cannot reproduce, because the order inside one step decides it.
