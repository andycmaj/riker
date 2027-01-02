# Testing

Test seams, clocks and leaks, and how to try a change in the real TUI.
`core/x.ts` means `packages/core/src/x.ts`.

- One Riker runs per `RIKER_HOME` (`core/home-lock.ts`), so a worktree's
  `bun dev` on the real home is refused while the owner's Riker runs. Try a
  change with `bun run demo` or a scratch `RIKER_HOME`.
- A Riker run from a worktree hands its agents and hooks the main
  checkout's riker-tools (`lastingEntry`, `core/self.ts`), so a branch's own
  riker-tools change (a new verb, a changed hook) is not what they run. Pin
  the branch's copy with
  `RIKER_TOOLS_ENTRY=$PWD/packages/cli/src/riker-tools.ts bun dev`, and the
  briefs and hooks it writes name that path.
- `bun run demo` runs the fixture day. Drive it in tmux with a unique session
  name and `tmux capture-pane -p`. Under opentui's synchronized output a
  capture can hold a stale frame of anything animated: run with
  `RIKER_MOTION=0` for still marks, or read the pane's bytes
  (`tmux pipe-pane -o 'cat > file'`) to see frames.
- `bun run sim [review-cycle|review-ask] [--brain fake|haiku]` is the real
  TUI on a scratch home against an offline GitHub (`packages/fixtures/src/sim/`).
  With the fake brain a task action (the guided review) still calls the real
  model, on the owner's word only; its PRs are not on GitHub, so a review
  opens on the worktree, never in Plannotator's PR mode (the generator's
  GitHub target is for that). The engine's `github.api`/`github.prs` seam reads a JSON state file, Send
  writes to it, so triage, `pr_status`, the rail, `riker-tools feedback` and
  nudges run unchanged with no GitHub call. From another terminal,
  `bun run sim:do pr-open [--mine] [--team reviewers] | comment | mention |
  review --verdict approve|changes|comment --comments N | resolve [--all] |
  ci fail|pass |
  push | merge | rerequest | close | play <scenario> | state` changes it, and the sim polls on the write. Its
  repo `sim/riker` is a remote-less clone of Riker whose PR branches are
  each one real commit laid over main, so a task on one starts in a
  worktree with a real diff of review size; the
  seeded coding task's `--mine` PR is linked to it. A scenario is a list of
  events in `SCENARIOS` (`events.ts`); `packages/fixtures/test/sim.test.ts` reads the fake
  through `pollGithub` and `readPrBatch`, so it cannot drift from them.
- `bun run gen` is the review activity generator (`packages/fixtures/src/gen/`,
  docs/code-reviews-design.md): a colleague asking the owner's review, on the
  running sim (`--target sim`) or a real lab repo as a GitHub App (`--target
  github`, `gen setup` lists the owner's steps, `gen check` tests them).
  `gen once ask|team|tag|rerequest|tick`, or `gen start|stop` for a stream
  within its limits (`plan.ts`, the whole author loop, no I/O); `--plant`
  (GitHub only) has haiku hide one bug per PR and keeps where in its state.
- Reproduce a bug in a test before fixing it.
- A test starts with seams that reach nothing (`core/test/support/seams.ts`,
  reset before each test by the preload): a brain, a mux and a stray
  source that refuse, no sender of its own, no embedder, and the real
  riker-tools path. Hand an engine, a pool or a function `testSeams()`
  (a test that leaves them out does not type-check), and put a fake in
  them with `fakeBrain()`, `useBrain()`, `useMux()`, `useSender()`,
  `useEmbedder()` or `useStrays()`; `useToolsCliPath()` names another
  riker-tools. Never a `set*` from src (`seams.test.ts` fails on one).
  A test that called a refusing seam fails, even when the code under
  test caught the throw. `installFixture` takes seams a test puts in
  place of the demo's.
- A test run leaves nothing on the machine (`core/test/support/leaks.ts`,
  in the preload): its temp files go in one folder of its own
  (`TMPDIR`), removed at its end. A test fails that leaves `EDITOR`
  (`false` in tests) or the agent flag changed, or a demo home behind
  (installFixture ignored its `RIKER_HOME`); the run fails, and kills them,
  when processes it started still run at its end.
- A test leaves no work running. On the engine's layer, `runEngine` fails
  a body that ends with spawned or tracked work still running, and names
  each label ([effect.md](effect.md)). A promise cannot be interrupted, so
  on a `plainRunner` the preload prints a warning that names the work:
  "the test left work running on plainRunner: chat deliver".
- A test reads no clock: `new Date()`, `Date()` and `Date.now()` fail lint
  in `packages/*/test` (`riker/no-wall-clock`, an oxlint JS plugin in
  `packages/cli/script/lint-rules.ts`). Name the date (`TEST_NOW` in
  `@riker/core/test/support/clock`); where the code under test reads the
  clock, `frozenClock()` freezes Date for a file, `withClock(at, fn)` for
  one test, and `advanceClock(ms)` moves it on. A frozen Date does not
  tick, so code waiting on elapsed time hangs under it. A `freshHome()`
  store stamps its rows with Date, frozen or not, until `engineTest`
  binds it to the layer's `TestClock`. A wait loop's deadline is
  `performance.now()`.
- `bun run test:e2e` runs the few end-to-end tests
  (`packages/tui/test/e2e/`) on `@andycmaj/tui-test`: the real app on the
  fixture day, each test in a tmux server and homes of its own. It needs
  tmux 3.8. A plain `bun test`, and so `bun run check`, skips them. A
  failure leaves the last screen, a recording and a trace under
  `test-results/`. `bun run test:e2e:record` keeps them for every test,
  with a pause after each key so a replay (`asciinema play`) can be
  followed. `test:e2e` sets `TMPDIR=/tmp` because macOS caps a
  socket path at 104 bytes. Keep the suite to what makes the TUI unusable
  when it breaks; everything finer is a render test.
- A test waits for the work, never for a time (`Bun.sleep`, a poll loop).
  Work the engine fired: `await engine.idle()`, or `yield* idle` on the
  layer. A loop, a timeout or a debounce: step `TestClock`, once to just
  before it is due and once onto it ([effect.md](effect.md)). A call held
  midway: a promise the fake resolves as it is reached, and one the test
  opens. Calls that answer out of order: `lastFirst()`
  (`core/test/support/last-first.ts`). An order of rows by time:
  `advanceClock(ms)`. Real time is left only where another process keeps it
  (`db-lock.test.ts`, `leaks.ts`, cli's `note.test.ts` and
  `move-file.test.ts`). There a test waits with `seenBefore(look, exited)`
  (`core/test/support/wait.ts`): it looks until the thing is there or the
  process ended.
- Real-mode checks cost tokens: use `haiku` in a scratch `RIKER_HOME`.
