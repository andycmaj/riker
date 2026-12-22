# Agents

A terminal work manager with Chat and Board views, and GitHub and Slack as
the only connections. The app shell is
[`@andycmaj/opentui-app`](https://github.com/andycmaj/opentui-app) (boot,
focus, keymap, theme, toast, modals, palette, help). The structure mirrors
`tilt-tui` and `kube-tui`, and the embedded terminal is copied from
`kube-tui/src/terminal`.

## Packages

A bun workspace (`packages/*`, hoisted installs). A package imports another
by name, `@riker/core/store`, from its `src/` (each `exports` `"./*":
"./src/*.ts"`), never by relative path across packages; nothing is built.
One root `tsconfig.json` and one `bun test` cover them all. Dependencies run
one way: cli → tui → fixtures → {triage, github, slack} → core →
code-review-plannotator, and the harnesses (`harness-claude`,
`harness-codex`) → core, brought by tui, fixtures and slack; the three
plugins never import each other, and
`packages/core/test/boundaries.test.ts` fails on an import that goes the
other way (a new package gets a line in its `ALLOWED`).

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
  sections (`configSection(key, defaults, merge)`: core keeps what the file
  holds under that key as written, the plugin reads it whole with
  `section.of(config)`), a `reviews` source (what the guide reads beside a
  PR asked of the owner, the commit they last reviewed, and where a PR's
  head is now) and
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
  there), declines returned as `denied`, nothing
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
  its instructions' hash (a Codex thread keeps the ones it started with,
  so a change starts a new session). Tests script `test/support/fake-server.ts`, an
  app-server in memory; `script/smoke.ts` is one real turn. Riker never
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
  for macOS and Linux on arm64 and x64). A compiled binary cannot hand
  another process a script inside it, so it runs its own scripts as
  subcommands of itself (`scriptArgv`, `core/self.ts`: `riker tools`,
  `riker demo-agent`). Releases are `.github/workflows/riker-release.yml`,
  run by hand: `script/version.ts` bumps the root package.json (what
  `riker --version` says, `core/version.ts`) and tags vX.Y.Z, the binaries
  go up as the release's assets (`mise use -g github:andycmaj/riker`), and
  the opentui-apps site is told through the opentui-site-dispatch GitHub App once `SITE_APP_CLIENT_ID`/`SITE_APP_KEY` are set. The entry tells core where
  riker-tools is (`setToolsCliPath`, `core/self.ts`); core never reaches up for
  it. Run from a linked worktree, it names the main checkout's copy
  (`lastingEntry`), since briefs and hooks outlive the worktree;
  `RIKER_TOOLS_ENTRY` pins one, and a start refuses when it is gone.

Tests live beside their package (`packages/<name>/test/`).

## Architecture

- **`packages/core/src/` is the domain, with no opentui/solid imports.** It holds the
  store (`bun:sqlite`, `~/.riker/riker.db`), the agent pool, hooks,
  outbound (drafts; plugins send), learning, the Assistant, the Advisor and
  the engine that ties them together and runs its plugins. Triage and the
  connections are plugin packages. Unit-test it in `packages/core/test/` with
  `freshHome()` (which returns the test's store) and `fakeBrain()`.
- **The brain is a seam** (`core/brain.ts`: `Thought`, `think()`,
  `routeRuntimes`, the tagged errors; below): core knows no runtime. A
  harness package brings one: `@riker/harness-claude`'s `claudeRuntime`
  (`claude -p`, user settings skipped with `--setting-sources ""` so the
  user's hooks never leak into what triage reads back) and
  `@riker/harness-codex`'s. Every entry point hands its brain in: the TUI
  and riker-tools `rikerBrain()` (`tui/src/plugins.ts`, both runtimes
  through `routeRuntimes`), a fixture its own, a test `fakeBrain()` or
  `useBrain()`. Only claude's resumed totals are turned into a call's own
  cost.
- **What Riker reaches outside itself through is `core/seams.ts`**: one
  `Seams` object (the brain, the mux, a sender in front of every draft,
  the embedder, the stray claudes) that the entry point makes
  (`liveSeams`) and hands the Engine, which hands it to its pool,
  drivers, desk and plugins (`ConnectorContext.seams`, `Triage.next`).
  Nothing reads a seam from a module global, so two engines in one
  process never share one. A function that reaches a seam takes the
  seams first (`seams: Pick<Seams, "mux">`); code that holds them reads
  the field when it uses it, never at construction. Where riker-tools is
  is not a seam: it calls nothing, and the entry point says it once
  (`setToolsCliPath`).
- **Coding agents run as interactive `claude` in tmux**, one window per task
  in its project's session (`core/projects.ts`), in a worktree made by `wt`.
  `core/agents.ts` builds the command line and the brief. The Canvas embeds a
  grouped viewer session in a PTY. Hooks call `packages/cli/src/riker-tools.ts`, which is
  plain TS and needs no Solid preload. Those hooks write to SQLite, and the TUI
  notices through `PRAGMA data_version`.
- **`core/mux.ts` is the only door to tmux and wt**, and the only importer of
  `libtmux` (alpha, pinned exactly). Identity is the `@riker_project` /
  `@riker_task` user options, never names. Tests use `packages/core/test/support/fake-mux.ts` (`useMux`); real
  tmux checks use a private server (`-L`), never the default one. tmux
  refuses a command past about 16KB, so long text never rides one: a coding
  start's brief is a file (`--append-system-prompt-file`, under
  `paths.launch`), and `sendLine` pastes a long line through `load-buffer -`.
- **Where a repo is checked out is `core/repos.ts`**: `repos` in
  config is the owner's one path per repo; `core/checkouts.ts` (behind the
  Mux) inspects a path and scans `repoRoots` for checkouts. Every coding
  start checks the path first, and `needs: path` carries what is wrong and
  what was found. Nothing is mapped unless the owner picks it.
- **A terminal program an agent opens (a diff viewer) splits its own
  window**: `riker-tools pane [--zoom] [--wait] -- cmd`, so it shows in the
  viewer instead of a window of its own. `tagWindow` also sets `@riker_tools`
  (how to call riker-tools) for scripts in that pane; `packages/core/contrib/revdiff/` is
  revdiff's user-layer launcher that does this.
- **Every name Riker goes by is `core/brand.ts`** (command, tools, home,
  `RIKER_*` env, `RIKER-` refs, `@riker_*` tmux options, entrypoint), with
  aug's spellings in `LEGACY`: never spell one inline. Riker was aug, and
  until the compat window closes (docs/rename-riker.md) reads take both:
  `envVar()`, `optionFormat()`, `refNumber()` (AUG- forever), legacy
  install markers as ours but stale. `core/migrate-home.ts` moves `~/.aug`
  to `~/.riker` at start (`riker migrate --check` says how).
- **What Riker writes outside its home is `core/install.ts`**: one registry
  (`hooks`, `statusline`, `revdiff`) of idempotent install, uninstall and
  state, behind `riker install|uninstall [name] [--check]`. The engine rewrites
  stale ones at start, but only those made for its own `RIKER_HOME`. Scripts
  it writes are embedded (`with { type: "text" }`) so the compiled binary
  carries them. Setup a user would otherwise do by hand goes here.
- **Things outside Riker are Subjects** (docs/subjects-design.md): one
  key each from `core/subjects.ts` `subjectKey()` (a thread key is its
  own key; every spelling of a PR, Slack thread or Notion page folds into
  one). The `edges` table ties a task or project to them: `came_from`,
  `follows`, `works_on`, `reviews` (these four route a thread's
  messages), `self_reviews` (a Code Review of the owner's own PR: routes
  and holds nothing), `refs` (a link), `plans` (a project to every task
  node and Subject its plan links, `store.setPlanEdges` with each
  version); `mentions` goes Subject to Subject, what a
  message's text links, written by `store.insertMessage` with the messages
  that said it, and neither routes nor holds; so does `submitted_for`,
  a review on the owner's PR to that PR. Everything reads the edges:
  a link is a `refs` edge (`store.linksForTask`/`linksForProject`, one per
  Subject, at its address), a message matches a task by
  `messages.subject_key`. Every write goes through `store.addEdge()`/
  `removeEdge()`/`unlinkSubject()` (a task) or `addProjectEdge()`/
  `removeProjectEdge()`; a task's own `thread_key` and `url` columns write
  their `came_from`/`works_on` edge with the row. `addEdge()` is how a
  task takes a PR: `works_on`
  and `reviews` hold it for one open task, and another is refused with
  the holder; `move link --as` reaches it. Two triggers in `core/db.ts`
  refuse a second open holder from any writer (docs/pr-hold-design.md):
  a task whose own `url` is a held PR, or that comes back open beside a
  new holder, links it instead, and a caller that decided before an
  `await` uses `takeOver(..., sawHolder)`. Briefs carry a
  task's Subjects as one section (`lookup.subjectsBlock`), and
  `riker-tools subjects`/`related` (`store.related`, two edges either way)
  read the graph.
- **People are `core/people.ts`** (docs/subjects-design.md, stage 4a): an
  account (`github:@login`, `slack:@U…`, a team `github:@org/slug`) is an
  identity Subject, written with `authored_by`/`review_requested`/
  `reviewed_by`/`member_of` edges by `core/identities.ts` at ingest and
  from each PR read. A person (`people`, `person:<id>`, the owner's row
  `me`) holds identities through `identity_of`, which only fixed rules
  (the gh login, the Slack self id, one email on both) and the owner's `y`
  on a "Same person?" System task write: never a model, a move verb, an
  agent or the Assistant. Triage asks the graph whether a review is the
  owner's (`askedMe`, `watchedTeams`). `related` walks no people edge.
- **A task's PRs are `core/pr.ts`**: the ones it works on (several, across
  repos), else the one it reviews, came from or links. The engine reads
  every PR an open task holds (checks, reviews, merge queue) into
  `pr_status` by its Subject key on the GitHub clock, 25 PRs to one
  GraphQL query; a task is merged once every work PR not closed is. On
  the rail each PR is a child row under its task's, one step in, one
  line: `repo#N (chip)` (copies keyed `t<id>/<PR key>`), so the task's
  row keeps its width for its title; no blank line parts a task's
  row from its children. A Slack thread the task `follows` is a
  child row the same way (`core/followed.ts`). Each child row leads with
  its source's devicon (`SOURCE_MARK`, a plain mark without a Nerd Font).
  A child is `fresh` when it changed since the owner last looked at the
  task (`changedSince`: `tasks.seen_at`, set by `markTaskSeen` once a
  task's Canvas has been open `SEEN_AFTER_MS`, and again on leaving it;
  `pr_status.changed_at`, set when a read says something new; a Slack
  reply not the owner's after it): its mark in the warning color, and
  "(new reply)" on a thread. Nested means it can change under the owner: `came_from`, `refs` and
  Notion pages stay in the task's detail. Past `MAX_NESTED` children only
  the fresh ones show, then one `t<id>/+` row counts the rest. A Code Review task (`reviews` in
  `buildRail`) with one PR wears it on its own row instead (`reviewPr`,
  no child row), drawn by `components/review-rail-row.tsx`: titled
  `repo#N: subject` (`reviewTitle`, at render time; the stored title is
  kept), the PR's chip first on the sub line, no task ref. Once a PR it
  reviews merges, the merge sweep (`core/review-merge.ts`, before
  `checkMerges`) closes the task as done by `riker` when nothing else it
  holds is open, else drops that `reviews` edge; a PR closed unmerged is
  left alone, and the PRs it settled are kept in kv so the owner's
  `reopen` or relink stays. A Code Review whose PR merged or closed has
  no row in Code Reviews (`buildRail`), open or done; Wins still lists
  it, and the Board and go-to reach it as a task. Rows under
  Wins are `components/win-rail-row.tsx`: no project or channel on the
  sub line. A task row's sub line is its ref, age and source
  (`taskSub`): the lane is its bar and mark, never a word there. The line
  under the title, above the sub line, is what the mark cannot say
  (blocked by, the guide's stage), else the task's next step, else the
  lane's stock words ("ready: yours to close"), only when there is one
  (`useTaskWord`, counted by `rowsOf`). Next steps are
  `core/next-step.ts`: the last write-up's first Next item, a newer note's
  "Next: ...", then the agent's last turn, all in one read the rows share
  (`riker.nextSteps`). Where none says, `NextStepAsker` asks
  `digests.watcherModel` once per new write-up, note or turn and keeps the
  answer on the task (`tasks.next_step`, `next_step_from`). A coding
  task's Canvas header shows the same line (`TaskHeader`). Every row draws through `components/rail-row-shell.tsx`. The Canvas's header shows them (marked
  stale when the last read failed). `P` opens ghdash in the Canvas
  (`components/use-pr-dash.tsx`) on the PR row under the cursor, else
  the task's one PR, else asks which.
- **The rail's PR lens is `core/my-prs.ts`**: `f,p` swaps the rail for
  the owner's open PRs, a heading per repo, oldest first. `@riker/github`
  `my-prs.ts` lists them with one GraphQL search a poll (`is:pr is:open
  author:@me`), writes each read to `pr_status` and the list whole to
  kv, and links a PR no open task has to the open task on its head
  branch (`store.openTaskForBranch`), so one an agent never linked is
  still its task's within a poll. A PR an open task has (`store.openTaskWith`) is a copy of that
  task's row (`t<id>@mine/<PR key>`, `pr` set, so its keys and Canvas are
  the task's); any other is a `pr` row (`m/<PR key>`). Enter goes back to
  the tasks on the task's PR row, or offers a coding task on the PR
  (`desk.taskForPr`); `o,p` shows it in ghdash on the Canvas either way
  (a PR no task has gets its own, `lensDashId`). Under its repos, and
  under Code Reviews in `f,r`, `withPrTasks` lists every other task on
  the rail that works on or reviews a PR (`RailPrs.onPr`) as Tasks on
  PRs: its own row and nested rows, once; `f,r` only while one of those
  PRs is not merged or closed (`RailPrs.livePr`). Another lens is one more
  `RailLens`: `f,r` is Code Reviews (`lensSections`), which the tasks
  lens leaves out, its filter bar counting them; going to a task the
  lens leaves out switches lens.
  `t,c` on a PR row (nested under a task, or a PR lens row) makes a Code
  Review task for that PR (`core/review-from-pr.ts`, the `review` move):
  one per PR, made from the task, which stays. Someone else's PR is held
  by the review (a task that worked on it keeps a link); the owner's own
  is read through `self_reviews`, which holds nothing, so the task that
  works on it keeps it, and the review's agent reviews on the worktree
  and its notes go to that task (`selfReviewTarget`), closing the review.
- **Reviews on the owner's PRs are `core/reviews.ts`** (docs/subjects-
  design.md, Code review nodes): each review submitted on a PR an open
  task works on, after Riker first read it, is a `review` Subject
  `submitted_for` the PR, written by the PR read (`store.setPrReviews`),
  but the owner's own and CI bots' (`github.reviewBotsIgnore`). One not
  handled (its threads resolved; else an approval, or a commit after it)
  on an open PR GitHub does not call ready (`pr_status.merge_state`) puts
  the task in phase and lane feedback (`prsByTask().feedback`), and is a
  one-line row under its PR's (`prReview`, `childDepth` 2); Enter shows
  it on the Canvas (`components/review-view.tsx`). Its agent reads them
  in the brief and `riker-tools feedback`.
- **Every gh call goes through `@riker/github` `client.ts`** (the poll,
  PR status, the guide's review context, Send, an agent's `riker-tools
  gh-get`): `gh api -i`, so GitHub's
  rate-limit headers are read on every answer, and a call into a paused
  budget fails as `GhThrottled` ("rate limited until 14:05") before gh
  runs; any other failure is a `GhFailed` or `GhEmpty`. Nothing there
  retries. Tests fake gh with `githubPlugin({ run })`; the
  `api`/`prs` seams (sim, older tests) replace whole calls instead.
- **When Riker may call GitHub is `@riker/github` `gate.ts`**: a spent
  budget (REST or GraphQL) pauses until its reset, kept in `kv` across
  restarts; a secondary limit honors `retry-after`, else waits a minute and
  doubles while it recurs; under `REST_RESERVE`/`GRAPHQL_RESERVE` a budget
  waits for the reset (the owner's Send still goes); a failed poll backs
  off (doubling, jittered, capped); a PR that keeps failing backs off
  alone. Each backoff is a `Schedule` it steps per failure. The engine's GitHub status line says each of these.
- **Claudes started outside Riker are `core/strays.ts`**: found through Claude
  Code's own `~/.claude/sessions/<pid>.json` (pid, session id, cwd, tmux
  pane). The `adopt` move and `A` on the Board's Columns make one a coding task: one in
  tmux keeps running and its window moves into the project's session; one in
  a plain terminal is recorded as saved, so Start resumes it in a window.
- **Slack goes through a `SlackTransport`** (`@riker/slack`): `token`,
  `claude-mcp` (a persistent `claude -p` whose session can only read, plus a
  one-shot send call), or `mcp` (a stub). claude.ai connectors load even with
  `--setting-sources ""`, but under `-p` they connect before the first request
  only with `MCP_CONNECTION_NONBLOCKING=false` (`brainEnv`), and a tool runs
  only if a granted capability names it. A call with no `mcp__` rule gets
  `--strict-mcp-config` and loads none: late-connecting connectors re-add
  their schemas every resumed turn and miss the prompt cache (Knowledge #26,
  claude 2.1.322).
- **The Slack remote is `@riker/slack` `remote.ts`** (`docs/slack-remote.md`):
  opt-in (`remote.enabled`), separate from the triage poller. It reads one
  conversation only the owner is in (self-DM or a private channel), hears
  the owner's own plain lines into Home (author `SLACK_AUTHOR`, core's
  `heardVia("Slack")`) and posts the Assistant's answer in the thread,
  marked `[riker]`. A turn answering Slack asks as `SLACK_ASKER`
  (`askedVia`); `runMove` holds the moves in `CONFIRM_MOVES`
  for the owner's yes in that thread (`confirm.ts`, the plugin's move guard).
- **Views read through the read model** (`core/read-model.ts`), never the
  store: `riker.task(id)`, `riker.turns(id)`, `riker.pendingAction(id)` and the
  rest sit on the Riker context. Each read names the tables it queries, and
  re-runs only when one of them changes: triggers bump a counter per table
  in `table_versions`, so a write from any process says what it touched. A
  new read is one entry in `reads(store, desk)` (a function that takes the
  store first is wrapped in `on()`, so a view never passes it);
  `packages/core/test/read-model.test.ts` fails if its
  SQL touches a table it does not name. Pure row helpers (`taskRef`,
  `turnSteps`) are `core/rows.ts`.
- **The rail has a cursor and a selection** (`cursorKey` and `selectedKey`
  in `context/riker.tsx`). The selected row shows on the Canvas
  (`components/canvas.tsx`, focus pane `canvas`), Chat's main pane. Say "the
  Canvas" and "selected", never "the table", "content" or "on the table".
  Task actions (`components/task-actions.ts`, the key handlers on a row) act
  on the cursor row from the rail and on the selected row from the Canvas,
  and `select()` moves both. A Win or Due task has a second row under
  its heading (`t<id>@wins`, `copy: true`), and a task's PR child rows
  are copies too (`t<id>/<PR key>`, `pr` set): `selectedKey` is always the
  task's `t<id>`, the cursor a row key, so find rows with `rowFor` and
  compare with `baseKey`, and leave copies out of anything that counts or
  lists tasks (rail-status-design.md, Listed twice).
- **The desk owns every owner move** (`core/desk.ts`): one method per thing
  the owner can do, over the store, the lifecycle and the task's driver.
  Components call `components/actions.tsx`, which asks the desk, opens
  dialogs and toasts the outcome; `use-agent-start`, `use-editor` and
  `use-viewer` beside it hold the start dialogs, $EDITOR and the embedded
  viewer. Nothing in `components/` imports `core/projects`. The engine
  (`core/engine.ts`) is what runs: pollers, timers, the moves drain and the
  tmux watch; it owns a desk. Triage returns effects and does not start
  agents itself.
- **`messages` is the inbox** (`@riker/triage` `worker.ts`): each row has a
  `state` (`new | triaging | done | failed`), `attempts` and `next_at`.
  Pollers only insert and then save their cursor; the engine's one worker
  (`triageInbox`, calling the plugin's `Triage.next`) claims due rows oldest first, resets stale claims at
  start, retries a failed model call on `TRIAGE_RETRY` (a `Schedule`) up
  to `TRIAGE_MAX_ATTEMPTS`, then leaves it on the Inbox tab. A burst on one
  thread (rows within `BATCH_WINDOW_MS`) is one chain run on the latest,
  carrying all their text; the earlier rows follow it (rule `batch`).
  Ask a row's state, never its `reason` string.
- **Triage is a chain of rules** (`TRIAGE_RULES` in `@riker/triage` `triage.ts`): each
  returns `ok(outcome)` to claim a message or `pass(why)` to hand it on
  (`core/result.ts`), in the order listed, and `runChain` runs them. Gates
  come first; the rules after them read the model's verdict, asked at most
  once. Only a message `triage.escalate` names (the `escalation` rule)
  reaches `new task`; other work is held in the Inbox for the owner's `m`.
  A new rule is one entry in that list. Rules get config as a value
  (`TriageDeps`, from the engine per message). Noise patterns live in
  `config.triage.noise`; the `noise` move (the owner's and the Assistant's)
  appends one through the desk, and the next message reads it. Every run
  is recorded (`triage_runs`, one `triage_steps` row per rule tried, and
  a `project` step when a new task is filed under a project: its repo's
  one project, else the one the model named). A pull request review is
  coding, on the PR's repo and `pr:N`, with a guided Plannotator review as
  its brief: the `review ask` rule always makes one when a PR requests a
  review of, or tags, the owner or a team they watch (`watchedTeams`: the ones
  their account is `member_of` but `triage.ignoreTeams`, and
  `triage.reviewTeams`; who was asked is read at ingest, a tagged team
  from the comment); the
  `slack review ask` rule always makes one when a Slack DM, or a message
  tagging the owner, mentions exactly one PR (`store.mentionedBy` over it
  and the messages it carries; whatever the model says); and a
  review the model finds elsewhere (`review_pr`) becomes one too. One task per PR: a later ask
  from either side joins it. A PR that asks or tags only teams they do
  not watch is filed FYI with no model (`others' review`). An
  unmapped repo is said on the task, never guessed; Start asks.
- **Wins history is `task_events`** (triggers in `core/db.ts`, read by
  `core/wins-board.ts`): what happened to a task, kept after its columns
  move on; `blocked` and `unblocked` come from `task_blockers`. The Board's tab 1 (`components/wins-tab.tsx`) shows a day's
  Wins and what else got done (docs/rail-status-design.md, Wins).
- **What an agent made is linked to its task by a hook** (`core/made.ts`):
  a coding session's PostToolUse `made` hook (`hookSettings`, matcher
  `MADE_TOOLS`) fires on Write/Edit and on the tools that make things
  (Artifact, the artifacts and Claude Docs servers, Notion pages, Slack
  canvases and drafts, Google docs). `madeLink` decides: a file is a
  document by extension and place (not temp, scratch, dependencies,
  Claude's or Riker's state; in a checkout only new prose outside
  tests/tooling, never README/AGENTS.md or an edit); a connector by the URL
  its result names. `linkMadeArtifact` adds it as a `refs` edge once per
  Subject, so a rewrite links nothing new. A headless turn passes
  `files: false` (its files are already What it made). A PR is the
  task's work, not a link: a second PostToolUse entry fires `made` on
  Bash only for `gh pr create` (Claude Code's `if`, `PR_CREATE_IF`), and
  `madePrs` reads the URL gh printed into `linkPr`, as `riker-tools pr`
  does (a PR another open task holds stays with it). A file no hook
  sees (a screenshot a browser tool saved, a test's log) is found by
  `linkFoundDocuments` at each Stop and session end: `foundDocuments`
  walks only the task's worktree and work folder for media, logs and
  documents born since the session's `made_scanned_at`, drops what git
  tracks (one `ls-files` per checkout) and repo asset folders, and links
  at most `MAX_FOUND`. The cursor moves past what it linked, so a link
  the owner took off stays off.
- **Docs is the Board's tab 6** (`core/documents.ts`,
  `components/docs-tab.tsx`): every link and doc Riker holds (task links,
  project docs and journals, each task's thread and PR, files agents made,
  URLs in notes and messages filed on tasks, the brain docs), one row per
  address with all its owners, read from what is stored and never fetched.
  A link is an http(s) URL or a file on disk (`core/links.ts`): a web
  address opens through the system opener; a file a browser shows
  (`opensInBrowser`: pages, most images, PDFs, web video) asks whether
  terminal-browser (`use-browser.tsx`) or the opener takes it, and goes
  to the opener when terminal-browser is not on PATH or the terminal does
  not answer the kitty graphics probe (`terminal/graphics.ts`, wrapped for
  tmux, since opentui says no there); another image or
  recording (`opensInViewer`, a fixed list) opens through the opener, any
  other file in $EDITOR, nothing else opens. The Inbox, Wins and Docs tabs share one list
  (`components/expand-list.tsx`); a new list view uses it.
- **The Inbox is the Board's tab 4** (`core/inbox.ts`,
  `components/inbox-tab.tsx`): every message triage saw and every Advisor
  idea, newest first, with the chain that routed it. Every inbox and
  triage action lives there; the rail holds tasks and projects only. A row
  older than config `inbox.expireDays` is archived (`archived_at` on
  `messages` and `ideas`, by the engine's sweep at start and hourly):
  only the `archived` filter shows it, and nothing is deleted, since
  tasks, turns, triage runs and edges read those rows.
- **Config is handed down, never reached for** (`core/config.ts`). An entry
  point makes the `ConfigSource`: `index.tsx` a `fileConfig()` (config.json,
  re-read when its mtime changes), tests (`freshHome()`, `testConfig()`) and
  the fixture day a `fixedConfig()`. The engine gives it to its pool,
  drivers and desk, which call `get()` each time they use a setting, so an
  edit applies without a restart; functions below them take the `RikerConfig`
  value, and components read `desk.config()`. A plugin's keys (`github`,
  `slack`, `remote`) are its `ConfigSection`s, read with `section.of`;
  the engine refuses one that takes a core key. Writes (`noise`, a repo
  mapped mid-start) are `update()` on the desk. `loadConfig()` is one read
  for an entry point that has no source (riker-tools' log and tmux server).
- **The agent lifecycle is `core/lifecycle.ts`.** Every change to a task's
  `agent_state` or a session's state is one of its named transitions
  (`sessionStarted`, `sessionActivity`, `sessionEnded`, `turnFinished`,
  `workFinished`, `taskClosed`, ...). Nothing else writes those columns.
- **What a rail row says is `docs/rail-status-design.md`**: four axes,
  the task's lifecycle (`status` plus a phase derived from `merged_at`,
  `pr_status` and `task_blockers`: `phaseOf`), the agent's state, rail
  grouping (`laneOf` in `core/lanes.ts`, whose order is the rule) and tags
  (priority, Wins). A new lane gets a filter pill in
  `RAIL_FILTERS` or a place in `UNFILTERED_LANES`; `packages/core/test/rail.test.ts`
  fails otherwise.
- **A task's agent is behind `core/driver.ts`.** `ChatDriver` (the pool's
  `claude -p` turns) and `TmuxDriver` (`projects.ts`) implement `start`,
  `stop`, `close`, `deliver`, `wake` and `isLive`; the desk picks one with
  `inTmux(task)` (coding, and the onboarding interview's System task) and
  nothing above the driver branches on it. What a coding
  start still needs comes back as `needs: repo | path | branch`.
- **Task actions are skills Riker runs on one task** (`core/task-actions.ts`,
  `docs/task-actions-design.md`). Built-ins (`summarize`) are registered
  there and their skills ship in Riker's own plugin (`packages/core/plugin`,
  written under `RIKER_HOME/plugin`); config `actions` changes, turns off or
  adds one. `desk.runAction` runs it headless or on a fork of the agent's
  session (`core/run-action.ts`), and its answer is a `TurnRole.action` turn,
  never the agent's; where a live agent hides the chat (`chatHidden`), it
  opens over the Canvas and `.` reads it again (`ActionAnswerModal`); `pane` (the quiz) runs interactive claude in a split
  of the agent's window. `guide` saves its answer into Plannotator
  (`@riker/code-review-plannotator`; Riker's words for its turn are
  `core/guide-turn.ts`). Before its batches the guide reads the tickets
  the change names (`core/tickets.ts`: PR description links, the branch
  name, the task's Subjects) in one headless call with gh's reads and the
  general role's connector reads, and adds them to every batch's prompt;
  a ticket nothing grants is named as not read, and no read stops it.
  `.` opens the picker; the palette lists each one;
  `actions.<name>.key` binds one at start, in the footer on the rows it
  applies to. What is offered (`actionsFor`, `whyNotOffered`) counts a
  worktree the task's repo can make; what runs (`whyNot`, and every
  trigger) needs it on disk. `desk.prepareAction` makes it in between, on
  the task's branch with no agent (`projects.ensureCheckout`), so a review
  triage files offers its guide on arrival and never runs it by itself.
  A worktree stays where it was made (wt makes it from the refs on disk
  and fetches nothing), so before the guide reads one, before its review
  opens again, and before an agent starts on a PR asked of the owner
  (`readyReview`), `core/pr-head.ts` fetches the PR's head and base and
  fast-forwards a clean worktree on its branch; anything it cannot move is
  reviewed as is, said to be possibly out of date, and a start whose
  worktree still shows no change says so. The findings
  keep the commit they were written against, and a review reopened after
  the PR moved past it leaves them out.
  Triage marks that PR as one to review (`reviewedPr`, `core/pr.ts`): its
  guide's review opens in Plannotator's PR mode, whose Post to GitHub
  sends the owner's review and closes the task (but Request Changes,
  below), and nothing goes to the agent. On the owner's own work, notes go to the agent, resuming one
  whose session ended; a bare Approve sends nothing. Plannotator runs with
  `--json` so `desk.finishReview` reads how it ended (`reviewExit`).
  Start on that task runs its agent instead, which does the review itself
  (`riker:code-review`, from `ensureReviewPlugin`, loaded with
  `--plugin-dir`): its own guide (`plannotator guide import --pr`), the
  review on the PR with its findings posted through Plannotator's live
  annotation API, and what Plannotator printed handed back by the
  `review_closed` move, where only a Post to GitHub closes the task. A
  Post as Request Changes, from either, keeps the task and its agent open,
  waiting on the PR's author (`core/review-wait.ts`): their reply or a
  re-request reaches it as any message on the PR does, and a push (the
  PR read's `head_oid` moving) wakes the agent to continue the review.
  Riker's guide never runs for it.
- **Other processes ask for moves through `core/moves.ts`.** One registry
  (verb, args, help, example, run) feeds `riker-tools move <verb>` and its
  `--help`, the Assistant's prompt and the engine's dispatch, which runs each
  on the desk. An arg's `values` are all it takes (`runMove` refuses others)
  and its `default` what the move uses without it; help and the prompt read
  both through `argText`. riker-tools
  inserts a `moves` row and waits; the engine claims it on `data_version`,
  runs it, and writes one line back. A new verb goes in the registry, nowhere
  else. A move that would open a dialog answers `needs ...` in words instead.
  A move's `--file` (any path the caller can read, `-` for stdin) is read by
  riker-tools in the caller's process (`core/move-files.ts`) and its text
  rides the row; `runMove` refuses a path, so the engine never opens a file
  a move names. A file from `drafts/docs` (where the Assistant writes
  Markdown) goes once the move is made.
  `AGENT_MOVES` is what a task's agent may ask for, on its own task and the
  tasks it made (`from_task_id`; its `new` defaults `--from` to its own),
  plus `note` on any open task: a note for that task's agent
  (`core/task-notes.ts`), in its brief or its `riker-tools feedback`, never
  typed into it or waking it. "Move" means this bus; the
  owner's keys are task actions.
- **Timers are `core/timers.ts`** (the `timers` table): a follow-up
  (once; `followup`, an agent's too), a schedule (a tiny rule: daily,
  weekdays or day names at a local time; `schedule`, the owner's and the
  Assistant's) and the owner's reminder (`remind`, mirrored in
  `tasks.remind_at` for the rail). A timer never wakes anyone itself: the
  engine's tick turns a due one into a `timer`-channel message and marks it
  done, or moves a schedule to its first slot after now, in one write (a
  missed one fires once at start). The `timer` triage rule, first in the
  chain, files it on its task and returns a `timer` effect; the desk wakes
  the agent (a chat turn, a line in a live coding window, or a resume). A
  timer message is `from_me`, so it is never a reply target. A reminder, or
  a follow-up or schedule the owner or the Assistant set, stays unread,
  which lists its task under the rail's **Due** (first under Home) until
  the owner opens it; an agent's own follow-up only wakes the agent. The Canvas header and the
  Inbox's `timers` filter show them. The Board's tab 7 (`g,T`,
  `components/timers-tab.tsx`, rows from `timerRows`) lists every one
  set and every one still ringing. `T,n` sets a new one on a task (the
  cursor row's to start with: its kind, when, its note, then a yes,
  `desk.setTimer`), and `T,e` changes one; both take the owner's words: the
  timers' own grammar is read at once, anything else by
  `brain.schedulerModel` (`core/timer-words.ts`, also `retime --when`),
  whose answer stands only if those parsers take it, and the tab says the
  reading back for a yes. It changes one through the desk's
  `retime` and `snooze`, which the moves of those names run too, and
  cancels one with `cancelTimer` (`unschedule` for a follow-up or
  schedule; a reminder's task comes back). A moved timer keeps its id
  (`T3`), and ctrl+z puts it back at its time.
- **ctrl+z is `core/undo.ts`**: the desk keeps this session's moves (the
  owner's keys and the Assistant's verbs, never a task's own agent's),
  newest first, 50 deep, in memory. A desk method that changes a task wraps
  itself in `onTask(what, ...)`, which keeps the task as it was before and
  after; undo puts back only the parts the move changed, and refuses when
  any of them changed since. One with outside effects (start, send, archive)
  wraps itself in `cannot(what, why, ...)`, and a verb that reached no
  recording desk method is kept as one by `runMove`, so ctrl+z names it
  rather than reaching past it. A new desk method that changes a task
  goes through `onTask`; one that writes outside Riker's rows, `cannot`.
- **A project carries docs and a plan** (its `refs` edges; `core/plan.ts`
  below). `lookup.projectContext` puts the docs and the plan's opening,
  outline and the task's own section in every brief of a task in the
  project, so a task's own brief need not repeat them;
  `core/project-doc.ts` is the one file the owner edits its name, repos and
  docs in. What a project is for is its plan's opening. `projects.brief` is
  from before plans: a plan's write takes it into the opening and clears it
  (`withBrief`; the engine does so at start for every plan-driven project),
  and a bucket's stays readable (its tasks, the project doc, `project
  <name>`) until the owner deletes it in the project doc. Nothing writes a
  new one. `project_goals` and `tasks.goal_id` are no longer read or
  written.
- **A project's plan is `core/plan.ts`** (docs/plans-design.md): one
  Markdown file beside its journal; a project with one not empty is
  plan-driven, else a bucket. Steps are read only in its Steps section
  (between `<!-- riker:steps -->` markers): a checklist line there is a
  step and its links are its work, never a `RIKER-` ref. At start the
  engine fences a plan with checklist lines and no markers
  (`fenceSteps`, `desk.fencePlans`) and wakes its manager to link each
  task with `step`; `p,E` seeds a first plan with empty markers. A made step's
  title links its brief, `steps/N.md` (task N; `task:N` reads the same),
  which is that task's brief (`taskBrief`, no history) and is expanded
  under its step for every reader (`expandSteps`); an unmade step keeps an
  indented body, which `new --step` moves into the file and `step` links.
  A brief rewritten by anyone but the task's agent reaches a running agent
  as a note and a typed line; its own agent's rewrite wakes the manager.
  The `plan` move replaces only the Steps section (`writeSteps`; `--whole`
  the file). A step's state is read from its work, never written back. Each write names
  the `plan_versions` row it was drafted from (`plan` move,
  `desk.writePlan`), and one drafted from an older version becomes a task
  for the owner to reconcile. Every version (an edit outside Riker, read
  as one by `currentPlan`, too) goes through `addVersion`, which sets the
  project's `plans` edges; `plan_revert` puts one back as a new version
  (`reverts`), never ctrl+z; the journal tick writes a line per version
  (`planLine`, on its own cursor). The manager reads it whole, a task its own
  section and the outline, Home the counts and top sections. The owner
  sees it on the project's Canvas, a Plan tab beside the manager's chat
  (`components/plan-tab.tsx`, `p,p`; a bucket has no tabs): each step a
  row with the rail's chip for its work (`planLines`), Enter selects its
  task, `p,E` edits it. A step marked `<!-- riker:hold -->` waits for the
  owner; a manager's write that drops a hold is refused.
- **A plan can start its next step by itself** (`core/auto-start.ts`):
  the owner's `projects.auto_start` (`auto` move, `p,a`, the project
  doc's `Auto-start:` line; `store.setAutoStart` writes it with a
  `project_events` row). `readyStep` says why each step is not ready;
  the engine's `autoStartTick` starts the first ready one as `auto` after
  the manager's wake turn, a plan task's session end, or the switch
  turning on: one per check, never queued past `maxActiveAgents` or the
  spend cap, a failed start skipped until the owner starts it. A manager
  on a wake turn (asker `manager RIKER-N woken`) may never `start`.
- **A project's manager is `core/manager.ts`**: a `kind: manager` task
  (`store.managerOf`, one per project), made by the owner's first line on
  the project's row (`desk.sayToProject`) or promoted from a task in it
  (`manager` move, `desk.promoteManager`; `overseerCandidates` names the
  ones that read as an overview). Like Home it is a conversation, not
  work: `store.ts`'s `WORK` filter keeps it out of every list, its kind out
  of `task_events`, and `runMove` refuses moves on it but `tell` and
  `stop`. Its turn is the pool's, Assistant-shaped (`managerCall`, on `brain.projectManagerModel`, else `assistantModel`): the
  project whole each turn (`projectPicture`, the changed lines on a
  resumed session), asking as `manager RIKER-0000`, which `runMove` scopes
  to its project's tasks and the ones it made (`managerRefuses`,
  `MANAGER_DENIED`). It writes `projects.standing` (`project_standing`),
  which the project's detail, Canvas and journal status show. A task its
  plan links (`stepFor`) done, dropped, merged, blocked or unblocked wakes
  it by `riker` (`engine.wakeOnEvents`, `wakeLines`) as soon as the
  250ms watch sees `task_events` move: events in one look are one turn;
  a manager mid-turn or waiting for a slot gets no second, its events
  held in kv until that turn ends and the reason saying how long; and
  one the manager made itself (its asker in the event's detail) wakes
  nothing. A task's agent asks it for a plan change with
  `request_plan_changes` (`desk.requestPlanChange`): a queued wake naming
  the task, its step and its words, which the manager may accept, adjust
  or decline; the move never writes the plan. A done task whose agent never called done waits, up to
  `WRITE_UP_WAIT_MS`, for the watcher's say on the session its close
  ended (`noteWatched` in `core/digests.ts`: a digest, or why none), so
  the wake carries the write-up or says why there is none; a session
  still running is never waited on. The rail's
  project row wears its mark (`managerMark`, from the task's state and
  `updated_at`, never sessions, which every step bumps).
- **A finished session is written up once** (`core/digests.ts`,
  docs/session-digests-design.md): a `digests` row from `riker-tools done`'s
  flags, or from the haiku watcher (`core/digest-watcher.ts`) for a coding
  session that ended without `done` but changed something (and for a
  plan's step whatever the switches say: the journal tick runs while any
  project has an open manager). Each Stop counts commits since the last
  write-up (`sessions.unwritten_commits`); an idle agent with some says
  "finished? no done yet" on the rail. Two readers,
  both off by default: the project journal (`core/journal.ts`, a file
  under `RIKER_HOME/projects/<slug>/`; the engine is its only writer, from
  `task_events`, and writes only between its markers) and the task's story
  (`core/story.ts`, versioned rows beside the brief, owner pins). Config
  holds the defaults; `projects.journal|story` and `tasks.story` override
  them (`J`, `move story|journal`). Digests are redacted and never logged.
- **The brain docs are `core/docs.ts`** (files under `~/.riker/docs`, budgets,
  the trash, LEARNED.md's header and sections), kept at start by
  `core/doc-sync.ts` (the SOUL rename, notify-only shipped updates by one
  hash per doc in `kv`, the onboarding offer). Every Riker edit to a doc the
  owner has not asked for is a proposal on a `kind: system` task
  (`core/proposals.ts`, `doc_proposals`): the Advisor's daily
  `core/doc-pass.ts`, the onboarding interview (`core/onboard.ts`, the
  `propose_doc` move) and shipped versions. A proposal is a whole text
  drafted against `base`; review and accept lay only its own changes over
  the doc as it is now (`rebased`, git merge-file), so lines written since
  are kept, and one whose lines changed since stays open. A shipped version
  replaces yours. No history. The pass also reads Knowledge (`core/knowledge.ts`,
  with facts it checks: an entry's task gone, files it cites gone from the
  repo) and may propose merging and retiring entries, on a System task of
  their own (`doc: Knowledge`); accept retires the old rows (`hub.retired_at`,
  `superseded_by`), which `listKnowledge` then leaves out.
  The interview is interactive claude in its System task's own window
  (`inTmux` in `core/driver.ts`), shown in that task's Canvas; it writes
  drafts to `drafts/docs` and hands them in with `propose_doc --file`.
- **Home is a `kind: home` task** (`store.homeTask()`), and its agent is the
  Assistant (`core/assistant.ts`): a resumed `claude -p` allowed only
  `riker-tools`. `listTasks()` never returns it, so nothing that lists work
  sees it. A turn's path, its command line and what it costs in the prompt
  cache are `docs/assistant-lifecycle.md`. Its log, and a project
  manager's (a project's Canvas is that conversation, never its task
  list), reads as a text thread (`components/chat-bubbles.tsx`): each
  turn its own bubble in the theme's card background, what was typed or
  heard on the left, each answer on the right, whole. Nothing folds, and
  nothing wraps a question with its answers.
- **What a headless agent may call is `core/capabilities.ts`.** Config
  grants each role (`general`, `assistant`, `manager`; none inherits
  another's) capabilities: connector tools
  (`slack.read`), commands (`Bash(<cmd>:*)`) or a Claude Code plugin, loaded
  with `--plugin-dir` and its hooks off. A skill's `allowed-tools` join the
  allow list once it runs, so a plugin whose skills ask for more than its
  capability grants is not loaded. Coding agents load the user's settings and
  have every enabled plugin already. A role can also take a writing style
  (`capabilities.styles`, `core/styles.ts`): a Claude Code output style
  (`plugin:style` or a .md path), its file's text laid at the end of the
  role's system prompt, since headless calls skip the user's `outputStyle`
  and run no plugin hooks. No role gets `gh api` (a prefix rule
  cannot keep `-X POST` off it): agents read GitHub with `riker-tools
  gh-get <path>`, always a GET. Writes are dropped (`WRITE_VERB`) except
  `docs.write`'s own Claude Docs writes and `notion.write`'s Notion page and
  comment writes, each only on its own connector. A denied connector call gets a
  `grant:` step naming the config key (`grantHint`), and `connectorNote`
  tells every headless agent where grants live.
- **A connection in progress is `core/link-state.ts`**: connecting,
  connected, or failed with a short reason, and failed on its own past its
  timeout (`LinkTracker`). The pollers' status lines (`riker.links()`) and
  an embedded terminal before its first output (`TermState.link`) keep one;
  `components/link-mark.tsx` is the one look, animated only while
  connecting and mounted. Its marks are never a rail mark
  (`link-state.test.ts`). Motion off (config `motion: false`,
  `RIKER_MOTION=0`, bun test) draws still marks, the working spinner too.
- **Logging is `core/log.ts`**: `logger(scope)` writes lines to `riker.log`
  under `RIKER_HOME`, never to the terminal (the TUI owns it). It is off unless
  `RIKER_LOG`, `log.enabled` in config, or `RIKER_DEV` (set by `bun run dev`)
  turns it on. Log where an error is swallowed into a status line, and use
  `log.time()` for timings.
- **What model calls cost is `core/spend.ts`**: `think()` records each
  call's `total_cost_usd` and tokens in `spend` (local day, task, role from
  the call's `spend` tag). A resumed call (a fork too) reports its
  session's whole total, since claude restores the cost state, so its row
  costs the difference from what the session had cost before: the last
  `spend.session_total` for it, else the last `cost-state` line in the
  session's own jsonl (`core/session-log.ts`); a total below that means
  nothing was restored. The Slack reader's persistent session reports a
  running total too, so it records the difference per turn. `config.spend` caps
  the day: past it the pool queues `by: "riker"` turns with the reason and the
  Advisor and doc pass skip; the owner's turns and coding Starts still run.
  The sidebar's status line, the table header, the Board's Cost tab and
  `riker-tools spend` show it. A resumed general turn sends only the turns
  since its last finished answer (`unheard`), and the coding brief only the
  last `CODING_BRIEF_TURNS`; the Advisor asks only when `workPicture()`'s
  hash moved. A chat turn leaves a session idle past the prompt cache's
  hour, and Home one past `chat.homeMaxTokens` of context (`leaveSession`,
  from `sessions.context_tokens`), for a new one that reads the talk back.
  The Assistant's "Where things stand" is counts, not rows,
  and a resumed session gets only its changed lines (or one "unchanged"
  line) against what that session last heard (`heardWhere`, in `kv`).
- **Perf counters are `core/perf.ts`**, on with the log (off again with
  `log.perf: false`): per-minute histograms per op plus the slowest examples
  past `log.slowMs` (default 50), in `perf.db` under `RIKER_HOME` (its own
  file, so a flush never moves riker.db's `data_version`). `log.time()` feeds
  it; hot paths call `timing`/`measure`/`perfStart` directly (read-model
  reads, the TUI's refresh fan-out, engine ticks, every real `mux.*` call,
  frames). Names and numbers only, never content. `riker-tools perf` reports
  p50/p95/max per op; each brain call adds `brain.init.<role>`,
  `brain.first-reply.<role>` and `brain.call.<role>`.
- **A headless call sees only the connector tools it may run**
  (`@riker/harness-claude` `mcp-tools.ts`): claude.ai connectors load whole, so `claudeRuntime`
  denies by name every `mcp__` tool an earlier init line listed that the
  allow list does not name (Home's context 166k to 34k tokens,
  `docs/assistant-lifecycle.md`).
- `packages/tui/src/keymap.ts` is the single binding table
  (docs/keyboard-leader-design.md). Every command has one key, the same
  wherever it applies: single keys are movement and a list's own moves
  (`j/k`, `G`, `h/l`, `n/N`, `[`/`]`, Enter, space, Esc, `/`, `:`, `?`);
  every other command is a sequence under a labeled group (`KEY_GROUPS`:
  `g,r` go to the rail, `t,d` done, `x,i` ignore) or a chord. No key is
  bound to two commands in a pane, so a move that differs by row gets its
  own sequence and `relevant` only hides it where it does nothing;
  `packages/tui/test/keymap.test.ts` checks both, and that no group starts
  with a movement key (`l` moves only on the Board, so it is the links
  group on the rail and the Canvas: `l,1`..`l,0`, `link-keys.ts`, each
  named in which-key by its binding's `label`). A key that does one thing
  per Board tab (Enter, `/`, `h/l`, `g,t`) is one command whose handler asks the tab (`first` in
  `board-mode.tsx`). Each mode (Chat, Board) has its own `FocusProvider`.
  `TerminalsProvider` sits above both, so PTYs survive the switch. A view's
  own `KeyHints` read the key from the live table (`useKeyFor`), so an
  override shows there too.
- The chord engine is opentui-app's (`@opentui/keymap` underneath): keys
  spelled `ctrl+\`, `F` (shift+f), `g,r`; `KeymapProvider` takes the groups
  and timing (`keys.escapeMs`, `whichKeyMs`, `sequenceMs`); `<WhichKey>`
  lists a pending sequence's next keys, from `left` at the Canvas's bottom
  left; `applyKeyOverrides` lays config's `keys.bind` (command id to key,
  `null` unbinds) over the table, and
  `KeyNotices` in `app.tsx` toasts what it refused. An older config's
  `keys.goTo/back/forward/railChord` are read as `keys.bind`
  (`legacyBinds`).
- The footer and the `?` help (`components/focus-help.tsx`) show the same
  thing: the bindings reachable from the focused pane, through
  `helpBindings` in `keymap.ts` (relevant to `HelpCtx` first, then the first
  binding per key; only the `terminal` scope while one is attached). The
  footer folds each group into its prefix (`g go to`), or names the one
  move a group has for the row; a sequence typed so far leads it (`g…`).
  `?` lists each group's keys, then each scope's. A binding that applies
  only sometimes says so with `relevant`, or both will list it where it
  does nothing. The Board's tab is `HelpCtx.board`.
  The `:` palette lists the same set (`packages/tui/src/palette.ts`: one entry per
  command, movement left out, a binding about the row is the one whose
  `relevant` declines with no row) plus the moves with no key, and runs a
  key's command through `keymap.dispatchCommand` on the pane under it.
  It opens on Context (the pane's and the row's, flat, titled for the row:
  each view's `subject`); tab shows All (app-wide and keyless too,
  grouped). The mode is `paletteMode` on the Riker context, one per session.
- Keymap layers run before a focused `<input>`, but a key that types never
  dispatches while one has focus (opentui-app's typing guard; `typing: true`
  keeps one on, like the box's space). Any other handler reachable from the
  chat box must decline (`unlessTyping`).
- A key listed in the `terminal` scope gets past an attached terminal (an
  agent, the editor, ghdash; the passthrough lets that scope's keys
  through): `ctrl+\` detaches and `ctrl+e` shows or hides the rail and
  stays attached. Every other key goes to the terminal, so everything else
  is detach, then its key. Config's `keys.terminal` (`terminalKeys` in
  `keymap.ts`) keeps more keys for Riker (`"ctrl+z": "riker"`, a binding
  there naming the command the key runs on the app or Canvas) or sends a
  default on (`"ctrl+e": "pass"`); the last detach key never passes.
- A full-screen terminal (`fullScreen`, terminal-browser) is never drawn
  by the emulator, which drops kitty graphics: attached, it gets the real
  terminal (`terminal/handoff.ts`). Riker suspends its renderer, copies
  stdin and stdout raw to the PTY and keeps only ctrl+\ (fixed: no
  keymap reads raw bytes); output while detached is dropped, and the
  modes the program set are put back on attach and undone on detach.
- k,j typed fast (an escape sequence, `escape: true` in the `input`,
  `canvas`, `board` and `terminal` scopes) goes back to the rail from
  everywhere but vim. The engine never sees it: the box types the k and
  takes it back out (`useInputEscapes`), the Canvas and the Board move on
  the k at once and take the j (`usePaneEscapes`), and a terminal's
  passthrough holds the k and sends it on a timeout or a break. Only vim
  gets k,j raw: a terminal where vim or nvim has the keys (the editor, the
  vim claude opens with ctrl+g, annodiff's nvim split off the agent), so
  its j and k never wait. The host asks while attached (`VimFocus` in
  `core/vim-keys.ts`: a key asks when the last answer is 500 ms old and a
  held k goes once the answer says vim; an idle terminal asks every 5 s,
  every 500 ms while vim has the keys; vim in the tty's foreground group,
  by ps; an
  agent's through `Mux.vimFocused` on its window's active pane), never
  tmux's `pane_current_command`, which names only the group's leader.
- `[` goes back (closing a dialog with no text box, leaving the Canvas
  first: a layer with no target under every other, `shell.tsx`) and `g,h`
  goes Home.
- A task's tab (`g,b`, `g,n`, `g,u`) shows over its live agent's terminal
  instead of attaching to it (`tabsOverAgent`, `task-tabs.tsx`), and the
  tab bar offers the agent back: `g,a` shows it again, attached.
- A default ctrl chord must reach Riker inside tmux with `extended-keys`
  off: never `ctrl+j/m/i/h` (the newline, Enter, Tab and Backspace bytes),
  `ctrl+b` (tmux's prefix), `ctrl+h/j/k/l` (vim-tmux-navigator) or `ctrl+[`
  (Esc). `packages/tui/test/keymap.test.ts` fails on one.
- A one-off note about an upgrade (the keys changed) is `core/notices.ts`:
  said once per home, and a new home (the onboarding offer, the fixture
  day, the sim) starts with every one seen.
- Navigation history is `core/nav-history.ts`, held by the Riker context:
  every change of the selected row or the view is a visit (recorded once per
  handler, so a switch plus a select is one), `[`/`]` go back and forward,
  and the go-to list puts the recent rows first.
- A `Pane` is `flexShrink=0`, so a growing child (scrollbox, terminal host)
  needs `flexBasis={0}` or it pushes the footer off-screen.
- **`docs/architecture.html` is the public architecture walkthrough**
  (standalone HTML, hosted as is). A change to what it shows (a package or
  `RikerPlugin` field, a triage rule, a lifecycle transition, a move verb,
  a task action, a table, a one-door file, a source file) updates the page
  in the same branch, and its footer's commit stamp: replace the commit,
  never add what changed (that is the commit message; a test holds the
  stamp to one sentence). Done when headless
  Chrome's `--dump-dom` shows every section filled and no console errors.
- **`docs/keyboard.html` is the keyboard reference** (standalone, beside
  it): what the footer lists in each place and every binding by scope, as
  JSON that `packages/tui/src/keys-doc.ts` makes from the keymap through
  `helpBindings`. A key change runs `bun run docs:keys`;
  `packages/tui/test/keys-doc.test.ts` fails until it does. A new place to
  stand (a pane, a Board tab) is one entry in its `PLACES`.
- **Both pages are published to GitHub Pages**
  (https://andycmaj.github.io/riker/) by `.github/workflows/pages.yml` on
  every push to main. `bun run docs:site` (`packages/tui/src/site.ts`)
  builds `_site/`: the two pages with a shared nav, the keyboard data
  rebuilt from the keymap, and an index. Nothing else under `docs/` is
  published; a new public page is one entry in `SITE_PAGES`.
  `packages/tui/test/site.test.ts` fails on anything that reads like a
  token, a home path, an email or a Slack id.

## The check before main

There is no CI. `bun run check` (`packages/cli/script/check.ts`) is the
one check: `bun run typecheck`, `bun run lint`, then `bun test`, about
four minutes. Main takes a PR only when its head commit carries the
`riker/check` status, and only when it is up to date with main
(`.github/rulesets/main.json`). `docs/check-before-main.md` explains how
the parts work together.

- Push with `bun run push [git push args]`, for example
  `bun run push -u origin HEAD`. It runs the check, pushes, then posts
  `riker/check` on HEAD. Give it a 10-minute timeout: the tests outlast
  the Bash tool's default 2 minutes.
- After a rebase onto main, push again the same way. A new commit has no
  status until its check passes.
- `bun install` points git at `.githooks` (the `prepare` script, which
  sets `core.hooksPath` for every worktree of the clone). `pre-commit`
  runs the type check and lint. `pre-push` refuses a branch whose tree
  has not passed the full check, and runs the check when the branch is
  HEAD of a clean worktree.
- A pass is kept per tree under the shared git dir (`riker-check/`), so
  `bun run push` after `bun run check` does not run it twice. Only a
  clean worktree records a pass.
- If you pushed with plain `git push`, run `bun run check --sign`. It
  posts the status, and it reuses the pass that the hook recorded.
- Never push with `--no-verify`, and never post `riker/check` by hand.
  Nothing on GitHub can tell such a status from a real one.

## TypeScript

- `bun run lint` is oxlint then `oxfmt --check`; show it passing beside
  `bun run typecheck` (`bun run check` runs both, then the tests). oxlint (`.oxlintrc.json`) runs its correctness
  rules (no unused imports or variables, among them; `no-control-regex` is
  off, since terminal code matches escapes), wants every `if`, `else`,
  `for` and `while` body braced, nested ones too, and runs type-aware rules
  on the real compiler: no floating or misused promises, no `await` on a
  non-promise, no switch that misses a case of its union without a
  `default`. oxfmt (`.oxfmtrc.json`) is prettier's style at 80 columns and
  leaves Markdown and template literal contents alone. `bun run format`
  fixes the braces and the formatting; the rest is by hand.
- `packages/*/src` reaches time and the world through ports, so a test
  can hold them. `riker/no-raw-timer` refuses `setTimeout`,
  `setInterval`, `setImmediate` and `Bun.sleep` (use the engine's
  `Runner`, below). `riker/no-raw-clock` refuses `Date.now()`, `new
  Date()` and `performance.now()` (take `at` from the caller, or
  `runner.now()`). `riker/no-raw-world` refuses `Bun.spawn`, `fetch` and
  `child_process` outside the one-door modules (`DOORS` in
  `packages/cli/script/lint-rules.ts`: mux, brain, embed, the gh client,
  the Slack transports, the PTY).
- **These three rules are a ratchet.** The 236 sites from before them
  stay, but none is added. `packages/cli/script/raw-baseline.json` holds
  each file's count per rule. A file may keep its count, and one more
  site fails lint, naming every site in the file, since the rule cannot
  tell which one is new.
  - If lint names one, move your new site onto the port: the runner, an
    `at` parameter, or a door's function. If the file really is a door,
    add it to `DOORS`.
  - Never raise a count to get past lint, and never hand-edit the file.
  - If you move a site onto a port, run `bun run lint:baseline` and
    commit the lower count in the same branch.
    `packages/cli/test/lint-rules.test.ts` fails until the file matches
    today's count, so a count only goes down.
  - A file you are already changing for other work is a good place to
    move one more site.
- Never use `any`. Node/Bun types only.
- Comments follow **Comments** below. No JSDoc.
- Enums as `const X = {...} as const`, never TS `enum`.
- Read Solid props lazily. Annotate `<Show>`/`<Match>` accessor children (they
  do not infer here).

## Effect

The engine's runtime shell is on Effect (`effect`, pinned at 4.2.1 in
core and the TUI; docs/effect-architecture.md). `core/engine-layer.ts` is
the layer; the TUI's entry point and its context run it. The desk, the
pool and the drivers hand back Effects for what reaches outside Riker's
rows. Everything else stays plain TypeScript, and Effect calls it. Models know v3 better than
v4: v3's `Context.Tag` is v4's `Context.Service`, `Effect.fork` is
`Effect.forkChild`, and `TestClock` comes from `effect/testing`. Each
module's doc comments (`node_modules/effect/src/<Module>.ts`) carry "When
to use" and "Gotchas"; read them, not your memory of v3.

- **Plain ports inside, Effect at the layer.** Code below the layer
  takes a plain TypeScript interface and never imports `effect` (a door
  module does, for its tagged errors and its Effect form, and a retry
  policy is a `Schedule` value); the
  layer implements it with fibers and Effect's `Clock`. The engine stays
  plain this way, and a test still steps it on one virtual clock.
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
  one runs or it waits its turn), Stop is `FiberMap.remove`, which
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
  never goes through `core/runner.ts`, which runs no Effect but steps a
  `Schedule` by hand: run it in the layer (`Effect.repeat`, `FiberSet.run`). The engine hands its
  runner to the pool, the desk and the drivers; code they reach takes
  `this.runner` (the desk's `spawn` or `fork` for a move), never `setInterval`,
  `setTimeout` or `void promise`. `plainRunner()` is for an engine built
  without its layer (most tests); `engineLayer` forks each loop and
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
  package imports core's `logger` (`boundaries.test.ts`) or reaches for a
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
- **The store is handed down.** `makeStore(db)` (`core/store.ts`) is one
  object over one database, with its own change listeners and batch
  counter; no module holds one. Whoever owns the database makes it:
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
  `engine-loops.test.ts` are whole files to copy. The layer has started the engine before the body runs,
  so its start-up work is done: make tasks, moves and timers inside the
  body. Wait for a promise with `yield* Effect.promise(() => p)`, and use
  plain `expect`. Never `Bun.sleep` in an Effect test.

Gotchas:

- `TestClock.adjust` returns once the fibers it woke have suspended. A
  promise they started may still be running, so `yield* idle` before
  asserting what it wrote.
- `idle` waits only for work that went through `spawn` or `track`. A
  promise dropped deeper down (a door's, or a `.then` nobody returns) is
  not counted, so return it into the spawned work.
- `TestClock` moves Effect's clock and `runner.now()`, which
  `engineTest` starts at `TEST_NOW`. `Date.now()`, `Bun.sleep` and
  SQLite's `'now'` do not move, so `frozenClock()`/`withClock()` still
  name the date for code that reads `Date`. A loop under test reads
  `runner.now()` (`fireTimers` does). One that still reads `new Date()`
  needs both moved: `advanceClock(ms)`, then `TestClock.adjust(ms)`.
- A forked loop's first step is scheduled, not run inline. `every`
  delays its first run by `ms`, as `setInterval` does.
- An Effect that is built and never yielded does nothing. oxlint's promise
  rules cannot see that, so `riker/no-unyielded-effect` flags a statement
  that builds one (`Effect.sleep(1);` with no `yield*`).

## Comments

A comment is short and stays true with nothing but the file to read it by.

- Say why, or the constraint the code cannot show (a tool's limit, a
  workaround, an order that matters). Never what the line plainly does:
  delete a comment that only restates the code.
- No history. No task refs (`RIKER-0123`, `AUG-0045`), agent sessions,
  past versions, what changed or why it changed: that is the commit
  message. A ref used as data (a parser's example input, a demo task) is
  fine.
- Code that reads old data (a migration, aug's names) says what that data
  looks like, not how it came to be.
- A file opens with a short paragraph on what it is for and the rules it
  keeps, not a design doc; one that needs more points at `docs/`.
- Wrap at 80 columns, like the code.
- A test says what it holds, not which bug it came from.

```ts
// Bad: history, and a ref that means nothing in a year.
// RIKER-0223: ctrl+o added, since ctrl+[ used to get folded into Esc.

// Good: the constraint, standing alone.
// tmux folds ctrl+[ into Esc; ctrl+o gets through.

// Bad: restates the code. Delete it.
// Skip closed tasks.
if (task.status === "closed") {
  continue;
}
```

## Testing the TUI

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
- `bun test` covers the core. Reproduce a bug in a test before fixing it.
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
- A test reads no clock: `new Date()`, `Date()` and `Date.now()` fail lint
  in `packages/*/test` (`riker/no-wall-clock`, an oxlint JS plugin in
  `packages/cli/script/lint-rules.ts`). Name the date (`TEST_NOW` in
  `@riker/core/test/support/clock`); where the code under test reads the
  clock, `frozenClock()` freezes Date for a file, `withClock(at, fn)` for
  one test, and `advanceClock(ms)` moves it on. A frozen Date does not
  tick, so code waiting on elapsed time hangs under it, and SQLite's own
  `'now'` (task_events triggers) never sees it. A wait loop's deadline is
  `performance.now()`.
- Real-mode checks cost tokens: use `haiku` in a scratch `RIKER_HOME`.
