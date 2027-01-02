# Architecture

The domain's shape: where each concern lives, which module is the only door to a
tool, and the rules each one keeps. `core/x.ts` means `packages/core/src/x.ts`.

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
- **Claudes started outside Riker are `core/strays.ts`**: found through Claude
  Code's own `~/.claude/sessions/<pid>.json` (pid, session id, cwd, tmux
  pane). The `adopt` move and `A` on the Board's Columns make one a coding task: one in
  tmux keeps running and its window moves into the project's session; one in
  a plain terminal is recorded as saved, so Start resumes it in a window.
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
- **The desk owns every owner move** (`core/desk.ts`): one method per thing
  the owner can do, over the store, the lifecycle and the task's driver.
  Components call `components/actions.tsx`, which asks the desk, opens
  dialogs and toasts the outcome; `use-agent-start`, `use-editor` and
  `use-viewer` beside it hold the start dialogs, $EDITOR and the embedded
  viewer. Nothing in `components/` imports `core/projects`. The engine
  (`core/engine.ts`) is what runs: pollers, timers, the moves drain and the
  tmux watch; it owns a desk. Triage returns effects and does not start
  agents itself.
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
- **Config is handed down, never reached for** (`core/config.ts`). An entry
  point makes the `ConfigSource`: `index.tsx` a `fileConfig()` (config.json,
  re-read when its mtime changes), tests (`freshHome()`, `testConfig()`) and
  the fixture day a `fixedConfig()`. The engine gives it to its pool,
  drivers and desk, which call `get()` each time they use a setting, so an
  edit applies without a restart; functions below them take the `RikerConfig`
  value, and components read `desk.config()`. A plugin's keys (`github`,
  `slack`, `remote`) are its `ConfigSection`s, read with `section.of`;
  the engine refuses one that takes a core key. A write is `set(path,
  value)` on the source (`desk.setSetting`, the noise move, a repo mapped
  mid-start): one key into the file as written, so every other key keeps
  following its default and keys Riker does not know stay. It moves an
  older spelling to its new key, and refuses a file that does not parse.
  `update()` replaces the whole value and is for tests and the fixture day.
  `loadConfig()` is one read for an entry point that has no source
  (riker-tools' log and tmux server). A file that does not parse leaves the
  last good config in use (`configTrouble` says why).
- **Every setting is described where it is declared.** `RikerConfigSchema`
  (effect/Schema) is core's keys, and `RikerConfig` is its type. Each field
  carries a `setting` annotation (`core/settings.ts`): a label, a line of
  help, its kind when the schema does not tell it (keys, grants, json),
  `readAtStart`, `secret`, `suggest`. A plugin section's schema does the
  same. Settings (`r,s`, `tui/src/components/settings-modal.tsx`) walks
  them, so a new key shows up there by itself, and a test fails on a key
  with no annotation. A setting read only at start says `readAtStart`:
  Edit config and Settings name it as needing a restart (`needsRestart`).
- **The agent lifecycle is `core/lifecycle.ts`.** Every change to a task's
  `agent_state` or a session's state is one of its named transitions
  (`sessionStarted`, `sessionActivity`, `sessionEnded`, `turnFinished`,
  `workFinished`, `taskClosed`, ...). Nothing else writes those columns.
- **A task's agent is behind `core/driver.ts`.** `ChatDriver` (the pool's
  `claude -p` turns) and `TmuxDriver` (`projects.ts`) implement `start`,
  `stop`, `close`, `deliver`, `wake` and `isLive`; the desk picks one with
  `inTmux(task)` (coding, and the onboarding interview's System task) and
  nothing above the driver branches on it. What a coding
  start still needs comes back as `needs: repo | path | branch`.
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
- **Riker's tools for an agent with no `riker-tools` are
  `core/agent-tools.ts`** (a general turn on Codex, whose shell cannot
  write SQLite): one registry, `Engine.tools`, each entry a name, an input
  schema and a handler that takes the calling task. `riker_lookup` and
  `riker_move` are core's, `gh_get` is `@riker/github`'s
  (`PluginContributions.tools`). `serveTools` binds them to one task for
  `Thought.served`, so the caller is never read from the call or an env
  var. A move goes through `makeMove`: a `moves` row claimed at once, then
  `runMove` as `agent RIKER-0000`. Every schema rides every request, so a
  new ability is a lookup or a verb, not a tool. `turnInstructions(config,
  served)` names these tools and `generalAllow` leaves the `riker-tools`
  rules out; Claude's agents keep `riker-tools` on Bash.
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
  hash moved. One Advisor tick runs at a time (its doc pass included),
  and its model call stops after `ADVISOR_CALL_LIMIT_MS`. A chat turn
  leaves a session idle past the prompt cache's hour, and Home one past
  `chat.homeMaxTokens` of context (`leaveSession`, from
  `sessions.context_tokens`), for a new one that reads the talk back.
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
  `brain.first-reply.<role>` and `brain.call.<role>`. Durations are read
  with `performance.now()`, which stops while the Mac sleeps: a call in
  flight across a sleep counts only its awake time.
- **A headless call sees only the connector tools it may run**
  (`@riker/harness-claude` `mcp-tools.ts`): claude.ai connectors load whole, so `claudeRuntime`
  denies by name every `mcp__` tool an earlier init line listed that the
  allow list does not name (Home's context 166k to 34k tokens,
  `docs/assistant-lifecycle.md`).
