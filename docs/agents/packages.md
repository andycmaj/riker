# Packages

What each workspace package holds, and the rule on how packages import each
other. `core/x.ts` means `packages/core/src/x.ts`.

A bun workspace (`packages/*`, hoisted installs). A package imports another
by name, `@riker/core/store`, from its `src/` (each `exports` `"./*":
"./src/*.ts"`), never by relative path across packages; nothing is built.
One root `tsconfig.json` and one `bun test` cover them all. Dependencies run
one way: cli → tui → fixtures → {triage, github, slack} → core →
code-review-plannotator, and the harnesses (`harness-claude`,
`harness-codex`) → core, brought by tui, fixtures and slack; the three
plugins never import each other. The lint rule `riker/package-boundaries`
refuses an import that goes the other way. `ALLOWED` in
`packages/cli/script/lint-rules.ts` says which package may import which, and
a new package gets a line there
([typescript.md](typescript.md)).

- **`@riker/core`**: the domain (below: `core/x.ts` means
  `packages/core/src/x.ts`), its embedded text (`defaults/`, Riker's plugin
  `plugin/`, `contrib/revdiff/`) and the test helpers other packages' tests
  import (`@riker/core/test/support/helpers`: `freshHome()`, `fakeBrain()`;
  `seams`: `useMux()` and the other seams; `fake-mux`).
- **Plugins** (`core/plugins.ts`): what another package adds to Riker. A
  `RikerPlugin` is a name, its `config` sections and a `layer` that
  provides `Plugin` (its parts) and requires core's services (`Config`,
  `Db`, `Brain`, `Mux`; `Log` has a default; `core/services.ts`), read
  with `pluginEnv`. Its parts are a `Triage` (at most one), `connectors` (each a
  status line, attached at construction, started off the fixture day),
  `drafts` (each a `DraftKind`: it builds a draft from a task's last
  message, words it, rewrites its text and sends it; core holds them in
  `Drafts`, `desk.drafts` for the TUI), move `guards`, its `config`
  sections (`configSection(key, schema, defaults, merge)`: the schema is
  the section's type and, by each field's `setting` annotation, what
  Settings lists; core keeps what the file holds under that key as
  written, the plugin reads it whole with `section.of(config)`), a `reviews` source (what the guide reads beside a
  PR asked of the owner, the commit they last reviewed, and where a PR's
  head is now), `tools` an agent Riker serves its tools to may call
  (`core/agent-tools.ts`) and
  `assistant` lines for the Assistant's system prompt. Core's vocabulary stays open: a `Channel` is a string, a
  `DraftAction` a `type` plus the plugin's own fields. An entry point hands
  the engine its list (`rikerPlugins()` in `tui/src/plugins.ts`, which
  `index.tsx` and riker-tools both read; the fixture day and the sim have
  their own); core imports none of them. A test picks only what it drives: `githubPlugin({ api,
  prs, clock })`, `slackPlugin({ transport, remoteLink })`. A plugin
  made in a test's own words is `pluginOf(name, parts)`;
  `githubPlugin().connector` and `slackPlugin().poller` reach what its
  layer built.
- **`@riker/triage`**: the chain of rules (`src/triage.ts`) and the inbox's
  worker (`src/worker.ts`); `triagePlugin()`.
- **`@riker/github`**: notifications in (`ingest.ts`), the issues of the
  repos `github.watch` names (`issues.ts`), the one door to gh
  (`client.ts`), the rate-limit gate (`gate.ts`), each task's PR status read (`pr-status.ts`; the rail's words
  for it stay `core/pr.ts`), a review's context (`review-context.ts`), its draft (`draft.ts`, sent through gh in
  `send.ts`), its config (`config.ts`), the poll (`connector.ts`);
  `githubPlugin()`.
- **`@riker/slack`**: the transports (`transport.ts`, `token.ts`,
  `claude-mcp.ts`, `mcp.ts`), the poller and the remote (`connector.ts`,
  `remote.ts`, `remote-links.ts`), its draft (`draft.ts`), its `slack` and
  `remote` config (`config.ts`), the hold on moves asked from Slack
  (`confirm.ts`, `confirmGuard`); `slackPlugin()`.
- **`@riker/code-review-plannotator`**: the guided review as a library, runnable
  without Riker: the patch (`patchFor`, origin/<base> merge base), batches of
  related files (`planBatches`), the calls with an injected `ask`
  (`reviewInBatches`), fitting the guide to the patch, the Plannotator
  snapshot, import and live comments, and the job instructions
  (`skill/SKILL.md`, which Riker's plugin ships as `riker:guide`). It knows
  nothing of Riker: warnings go to `setGuideLog`, which Riker points at
  riker.log. Without Riker, `review()` runs it end to end with any `ask`;
  `claudeAsk` is one on a fresh read-only `claude -p` that keeps each
  call's cost and tokens; `bun packages/code-review-plannotator/src/cli.ts
  review [--model] [--batch-chars] [--no-plannotator] [--open]` writes
  guide.json, guide-findings.json and usage.json. Its evals (`src/eval/`,
  `bun run eval:review corpus|run|rescore|report`, `evals/README.md`) run
  frozen cases (a merged PR with up to three of its own lines rewritten
  wrong) at each model and batch budget under a dollar cap, score each
  cell's recall by the line window and a haiku judge and its precision by a
  sonnet rater (each finding a bug, risk, nit or wrong against the code),
  and commit everything under `evals/`. The plan they follow is
  `docs/todos/review-evals-plan.md`.
  From them the guide runs on sonnet at 100k by default;
  `actions.guide.model` and `actions.guide.batchChars` change them per
  deployment.
- **`@riker/harness-claude`**: Claude as a harness
  (docs/codex-app-server-plan.md, Harnesses): its runtime, a `Thought`
  on headless `claude -p` (`runtime.ts`, the one door to that process:
  arguments, the stream-json reader, steps, denials, cost), and the
  connector tools a call is shown (`mcp-tools.ts`). Claude's coding agent
  (interactive claude in tmux, its hooks) is still in core.
- **`@riker/harness-codex`**: Codex as a second runtime. Riker's own Codex home
  (`home.ts`: a `CODEX_HOME` under `RIKER_HOME` with hooks, apps, plugins
  and memories off, so the owner's `~/.codex` never reaches a headless
  turn; `riker configure codex` writes it and signs it in once). `client.ts`
  is the one door to codex, which starts every codex process: the sign-in,
  and `codex app-server` (JSONL over a `Transport`, requests paired with
  responses, the server's own requests through one handler). The protocol
  Riker speaks is typed by hand (`protocol.ts`), and its `CONTRACT`
  `test/contract.test.ts` checks against the installed codex's schema.
  `runtime.ts` thinks a `Thought` on it: one app-server per call, a thread
  per session (its id is the session id), every command asked
  (`untrusted`) and answered from the call's allow rules (`approvals.ts`:
  a chain passes only when every command in it does, a redirect,
  substitution or subshell never; an accepted command may write past
  Codex's writable roots, so the rules are the gate, though it still runs
  under Codex's seatbelt, where SQLite cannot write: `riker-tools` fails
  there, so Riker's tools come with the call, `Thought.served`, go on the
  thread as dynamic tools and are answered in the engine,
  `core/agent-tools.ts`), declines returned as `denied`, nothing
  asked of the owner, tokens but no dollars, failures as core's tagged
  brain errors. A strict `outputSchema` stops the model running tools, so
  a thought with tools works in one turn and answers in the schema
  (`schema.ts`) in a second. `codexRuntimes()` is what the TUI's and
  riker-tools' brain (`rikerBrain()`, `tui/src/plugins.ts`) hands
  `routeRuntimes`. Which runtime a general task's turns run on is
  `runtimeFor` (`core/agents.ts`): its own (`tasks.runtime`, the `runtime`
  move), else `config.runtime.general`; a role granted a connector or
  plugin stays on claude (`claudeOnly`), and Home, managers and coding
  agents always do. A chat session keeps its runtime, that runtime's id
  for it (`sessions.runtime_id`, a Codex thread, which a resume names) and
  the hash of its instructions and served tools (a Codex thread keeps the
  ones it started with, so a change starts a new session). Tests script `test/support/fake-server.ts`, an
  app-server in memory; `script/smoke.ts` is one real turn,
  `script/pool-check.ts` two through the pool, with a lookup and moves. Riker never
  installs Codex (docs/codex-app-server-plan.md).
- **`@riker/fixtures`**: the demo day, the offline GitHub sim and a fake
  claude.
- **`@riker/tui`**: the UI (`index.tsx`, app, components, context, terminal,
  keymap, palette) and `cli.ts`, the `riker` argv parser.
- **`@riker/cli`**: what a shell runs. `src/riker.ts` is the one entry (`bun
  run demo|sim`, the dev launcher, the compiled binary; `riker tools ...` is
  riker-tools) and `src/riker-tools.ts`, riker-tools' entry, whose commands
  are `src/tools.ts`: each leaf made with `tool()`, which asks for an
  example, each arg with its description, and `src/help.ts` renders every
  page (a move's from its registry entry) from them;
  `packages/cli/test/help.test.ts` fails on a command, move or arg without
  help. `script/riker.ts` is the dev launcher
  (`bun dev`: runs from anywhere, restarts on `RESTART_CODE`) and
  `script/compile.ts` builds `dist/riker` (`--all`: `dist/riker-<os>-<arch>`
  for macOS and Linux on arm64 and x64). On a Mac it re-signs each macOS
  binary ad hoc, because some bun versions leave one that macOS kills at
  launch. A compiled binary cannot hand
  another process a script inside it, so it runs its own scripts as
  subcommands of itself (`scriptArgv`, `core/self.ts`: `riker tools`,
  `riker demo-agent`). Releases are `.github/workflows/riker-release.yml`,
  run by hand on main, and make no commit: main's rules take changes only
  through a pull request. `script/version.ts` bumps the highest vX.Y.Z tag
  (or takes the override) and refuses a tag that exists.
  `compile.ts --all --version X.Y.Z` defines `RIKER_BUILD_VERSION`, which
  is what the binary's `riker --version` says (`core/version.ts`); from
  source it says the root package.json's `0.0.0-dev`. The publish job makes
  a draft release with the four binaries as assets
  (`mise use -g github:andycmaj/riker`), then publishes it: only then does
  GitHub make the tag, so a failed run leaves no tag. It moves the `latest`
  tag, and tells the opentui-apps site through the opentui-site-dispatch
  GitHub App once `SITE_APP_CLIENT_ID`/`SITE_APP_KEY` are set. The entry tells core where
  riker-tools is (`setToolsCliPath`, `core/self.ts`); core never reaches up for
  it. Run from a linked worktree, it names the main checkout's copy
  (`lastingEntry`), since briefs and hooks outlive the worktree;
  `RIKER_TOOLS_ENTRY` pins one, and a start refuses when it is gone.

Tests live beside their package (`packages/<name>/test/`).
