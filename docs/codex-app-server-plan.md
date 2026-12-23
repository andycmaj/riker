# Codex app-server as a second runtime: plan

What it would take to run a general task's headless turns on Codex
app-server instead of `claude -p`, and what to prototype first. Riker keeps
task ownership, scheduling, lifecycle and UI; Codex only answers turns. The
Claude runtime stays as it is.

Evidence levels used below:

- **verified**: seen in a live probe against `codex-cli 0.172.0` on this
  machine (the runtime's real turns and the contract test since on
  0.177.0) (docs/proof/codex-app-server-probe.md has the script and the
  log lines).
- **schema**: read in the protocol bindings that version generates
  (`codex app-server generate-ts --out DIR`, and `--experimental` for the
  experimental fields).
- **docs**: the public app-server page (developers.openai.com/codex/app-server,
  now served from learn.chatgpt.com/docs/app-server) or the repo's
  `codex-rs/app-server/README.md` at tag `rust-v0.172.0`.
- **unverified**: inferred, not seen. Each one is a prototype check.

## How Claude is wired today

- One seam for model calls: `AgentRuntime = (call: Thought, store: Store)
  => Promise<ThoughtResult>` (`packages/core/src/brain.ts:137`), the
  `brain` of the `Seams` an entry point builds (`core/seams.ts`, held by
  the engine as the `Brain` Effect service) and run through `think(store,
  seams, call)` (`:174`), which also records spend. `claudeRuntime`
  (`:558`) spawns `claude -p --output-format stream-json`, one process per
  call, and parses the stream (`parseStreamLine`). Failures are tagged:
  `BrainStopped`, `BrainExited`, `BrainFailed`. These are the names after
  the rename under **Naming**.
- A general task's turn is the pool's `turnNow`, an Effect
  (`packages/core/src/agents.ts:615`): picks the session to resume
  (`chatResume`, `:364`; `leaveSession`, `:380`), writes the session and
  the running turn (`sessionStarted`, `:665`), builds the call
  (`generalCall`, `:244`: `TURN_SCHEMA`, `turnInstructions`,
  `GENERAL_TOOLS`, `generalAllow`, plugin dirs, `RIKER_TASK_ID`), then calls
  `think()` (`:753`) with `onStep` (live steps), `onTool` (link made
  artifacts) and an `AbortSignal` (Stop: interrupting the turn's fiber
  aborts it). The answer is `TURN_SCHEMA`'s
  structured output when Claude returns one: Claude enforces
  `--json-schema`, and Riker only casts `result.structured` to
  `TurnAnswer` without checking its shape. When there is no structured
  output, the answer is the plain text (`body` and `did` are
  `result.text`).
- Riker makes the session id (`randomUUID()`, passed as `--session-id`) and
  `sessions.id` is that id (`packages/core/src/db.ts:105`).
- Stop is `pool.stop` (`agents.ts`) aborting the signal, which kills the
  process. A turn cut off by a Riker restart is ended by `recoverAtBoot`
  (`packages/core/src/lifecycle.ts:493`) and reads "stopped", with Continue.
  `recoverAtBoot` already takes a `survives(session)` callback, used today for
  coding agents in tmux.
- Tools: fail closed. `--permission-mode dontAsk` plus `--allowedTools`
  rules; anything else is denied and comes back as `permission_denials`,
  which become `denied:` and `grant:` steps (`capabilities.ts:538`
  `grantSteps`). Capabilities (`capabilities.ts`) are claude.ai connector
  tools, `Bash(<cmd>:*)` command rules, and Claude Code plugins.
- Spend: `think()` records `total_cost_usd` per call, minus the resumed
  session's prior total (`spend.ts:80` `priorSessionCost`, `:91`
  `turnCost`). The daily cap (`spend.ts:112` `capReached`) holds the turns
  Riker starts by itself.

## Naming

With two runtimes, the names should say what they are: one Brain that
thinks, in more than one runtime. Done as one rename commit with no change
in behavior (`e932c3e`, redone on the Effect architecture; 2399 pass, 0
fail):

| Was | Now | Why |
| --- | --- | --- |
| `BrainCall` | `Thought` | what the Brain is asked to think; `think(thought)` reads as it does |
| `BrainResult` | `ThoughtResult` | follows `Thought` |
| `Brain` (the function type) | `AgentRuntime` | the thing that runs a thought: Claude or Codex; the `Brain` Effect service keeps its name, as what holds it |
| `claudeBrain` | `claudeRuntime` | one runtime among several |
| (new) | `codexRuntime` | the adapter this plan is about |
| (new) | `routeRuntimes` | one brain over claude's runtime and the others an entry point hands in, picked by `thought.runtime` |
| `think()` | `think()` | stays the one entry: runs the seams' brain, records spend |
| `turnSystem` | `turnInstructions` | it is the turn's instructions on either runtime: `--append-system-prompt` on Claude, `developerInstructions` on Codex |

`BrainStopped`, `BrainExited`, `BrainFailed` and `fakeBrain()` keep their names: the Brain is still the
whole that thinks, and the fake stands in for all of it. The owner
suggested `claudeThought` for `claudeBrain`; the rename went with
`claudeRuntime`, since a `Thought` is the request and the function runs
one. One more rename commit changes it if the owner prefers.

## Harnesses: a runtime and a coding agent

A vendor Riker runs agents on is a harness package,
`@riker/harness-<agent>` (`harness-claude`, `harness-codex`). A harness
offers up to two interfaces, which are different contracts:

| | Runtime (`AgentRuntime`, the brain) | Coding agent (`CodingHarness`) |
| --- | --- | --- |
| Who owns the loop | Riker: a thought in, an answer out | the agent: a long-lived interactive session the owner can attach to |
| What Riker gets | text, structured answer, steps, denials, usage, per call | events: turn started and ended, tool used, asking, finished, ended |
| What Riker sends | the thought; Stop as an abort | launch with the brief, resume, a line delivered, interrupt, close |
| On a restart | the call in flight is lost; the turn reads as stopped | the session keeps running; Riker finds it again |
| Also | resume by session id | strays and adopt, install (hooks, status line), the transcript (write-ups, forks) |
| Used by | triage, the Assistant, managers, general tasks, task actions, the Advisor, learning, write-ups | coding tasks in tmux |

Above both stays the seam that already exists, `AgentDriver`
(`ChatDriver` runs the runtime, `TmuxDriver` the coding agent). Below both
is one vendor: one binary, one sign-in, one home, so one package. A harness
may offer only one interface (opencode might be a coding agent alone). A
coding harness turns its vendor's events into the lifecycle's own
transitions (`sessionActivity`, `turnEnded`, `sessionEnded`), so no hook
payload crosses into core.

Today `@riker/harness-claude` holds Claude's runtime and
`@riker/harness-codex` Codex's. Claude's coding agent is still in core
(`agents.ts` launch and hook settings, `hooks.ts`, `strays.ts`,
`adopt.ts`, `install.ts`, the digest watcher, forks in `run-action.ts`);
`CodingHarness` is defined with the Codex coding-agent investigation, so a
second implementation shapes it, and both move into their packages then.
Claude used as a tool rather than as Riker's agent (the Slack reader's
persistent session, the guided review's `claudeAsk`) stays where it is.

## Codex app-server in one paragraph

`codex app-server` speaks JSON-RPC 2.0 without the `jsonrpc` field,
newline-delimited JSON over stdio by default, or WebSocket on
`--listen ws://127.0.0.1:PORT` / `unix://` (docs; verified for stdio and
ws). The client sends `initialize`, then the `initialized` notification
(verified). A **thread** is a persisted conversation (a rollout JSONL under
`~/.codex/sessions/YYYY/MM/DD/`, verified); a **turn** is one user input and
everything the agent does for it; an **item** is a message, command, file
change, MCP call, web search and so on. The server streams notifications
(`turn/started`, `item/started`, `item/agentMessage/delta`, `item/completed`,
`thread/tokenUsage/updated`, `turn/completed`) and sends the client
server-initiated requests for approvals (`item/commandExecution/requestApproval`,
`item/fileChange/requestApproval`, `item/permissions/requestApproval`) and
for client-side tools (`item/tool/call`, experimental). Everything is marked
experimental; the schema changes between versions (the owner's managed
daemon runs 0.174.0 while the CLI is 0.172.0, verified with `pgrep`).

## Client library: which TypeScript SDK

The official TypeScript SDK (`@openai/codex-sdk`, 0.174.0 on npm,
learn.chatgpt.com/docs/codex-sdk) does **not** talk to app-server. It
spawns `codex exec --experimental-json` for each run
(`sdk/typescript/src/exec.ts:95` at `rust-v0.172.0`, the same on main).
The Python SDK (`openai-codex`) is the one that drives app-server over
JSON-RPC (docs).

What `@openai/codex-sdk` gives (source, `src/*.ts` at `rust-v0.172.0`):
`startThread` / `resumeThread(id)`, `run` / `runStreamed` with
`item.started|updated|completed` events, `outputSchema`, `signal:
AbortSignal`, `turn.completed` with that turn's `usage` (input, cached,
output, reasoning tokens: per turn, no subtraction), and options for
`approvalPolicy`, `sandboxMode`, `workingDirectory`,
`additionalDirectories`, `networkAccessEnabled`, `webSearchMode`, `model`,
`modelReasoningEffort`, `env` (so `CODEX_HOME`), `codexPathOverride` and
`configOverrides`.

What it cannot do, because `codex exec` has no client to ask: answer
approval requests (Riker could not apply its role rules per command; only
the sandbox and a fixed policy decide), serve client-side tools
(`item/tool/call`, so `riker-tools` moves need a sandbox hole), interrupt by
protocol (abort kills the process), or keep a turn alive across a Riker
restart (process model B).

Built: a thin typed client of Riker's own over app-server
(`packages/harness-codex/src/client.ts`). Its types are the subset Riker speaks,
typed by hand from the bindings `codex app-server generate-ts` writes
(`protocol.ts`), not the ~800 generated files checked in; `CONTRACT` there
names every method and field Riker relies on, and
`test/contract.test.ts` checks it against the schema the installed codex
generates, so a version that drops or renames one fails a test. It is about the size of the probe's
`Server` class: spawn, JSONL framing, request ids, notifications,
server-initiated requests. The approval and dynamic-tool checks passed (follow-up 2), so the
`exec`-based SDK is not needed; it stays the fallback only if a later
Codex version takes those away.

## 1. Threads and Riker sessions

**Mapping: one Codex thread is one Riker chat session; one Codex turn is one
Riker agent turn.**

- Codex makes the thread id (UUIDv7) on `thread/start`; the client cannot
  choose it (schema: `ThreadStartParams` has no id). The pool writes its
  session row before it thinks (`sessionStarted`, with Riker's own id), so
  the session keeps both: `sessions.id` stays Riker's, and a new
  `sessions.runtime_id` holds the thread id the result hands back
  (`ThoughtResult.sessionId`). A resume passes `resume: runtime_id`.
- `sessions` needs a `runtime` column (`claude` | `codex`), so `chatResume`
  resumes a session only on the runtime that made it. `think()` already
  skips `priorSessionCost` (Claude's JSONL) for a thought on another
  runtime.
- The Codex turn id comes back from `turn/start` at once (verified). The
  adapter holds it in memory for Stop (`turn/interrupt {threadId,
  turnId}`); nothing stores it in the prototype. Storing it is phase 2
  (section 3, B).
- Instructions: leave `baseInstructions` unset. It replaces Codex's
  built-in system prompt, which covers shell, patching and sandbox use,
  and Riker would have to rewrite all of that. `turnSystem(config)`
  (`turnInstructions` after the rename) goes in `developerInstructions`,
  the counterpart of `--append-system-prompt`.
- **A resumed thread keeps the instructions it started with** (verified):
  a thread started with "Always answer in French", resumed in a new
  process with `developerInstructions: "Always answer in German"`, answered
  in French, and the rollout file holds only the French line; resumed with
  none, still French. Claude takes the system prompt fresh on every call;
  Codex does not. So the session row keeps a hash of the instructions it
  started with, and a turn whose `turnInstructions` hash differs leaves the
  session for a new one that reads the conversation back (one more reason
  in `leaveSession`, like a manager's model change). What changes turn to
  turn (`grantedNote`, denials) belongs in the turn's input, not the
  instructions. `thread/settings/update` (experimental) says changing
  instructions "does not rewrite the thread's existing instructions"
  (schema), so it is no way around this.
- The prompt (`turnPrompt`) is the turn's `input: [{type: "text", ...}]`.
  `unheard()` already sends only what a resumed session has not seen; that
  carries over unchanged. Resume works across processes with history intact
  (verified: a new process answered from the first turn's context).
- The structured answer is `outputSchema` on `turn/start`. **Codex sends it
  as an OpenAI strict schema** (verified: `TURN_SCHEMA` as it is fails the
  turn with `'schema.additionalProperties' is required to be supplied and to
  be false when strict is true`). The adapter must rewrite the schema:
  `additionalProperties: false` on every object, every property in
  `required`, optional ones (`action`) made nullable. A strict schema works
  (verified: the final `agentMessage` text is the JSON). Do not change
  `TURN_SCHEMA` for Claude; transform it in the adapter (built:
  `packages/harness-codex/src/schema.ts`).
- **With a strict `outputSchema` the model runs no tools** (verified, 3 of
  3 real turns: "no command execution tool is available in this turn").
  Codex only passes the schema on to the model (`codex-rs/core/src/session/
  turn.rs`, `output_schema`); why the model then calls nothing is
  **unverified**. So a thought that may use tools runs two turns on its
  thread: the work, with no schema, then a short answer turn with the
  schema ("Give your answer to the message above in the required format.
  Run nothing more."). A thought with no tools answers in one turn. The
  answer turn costs one more request, mostly cached.
- The answer, as on Claude: `JSON.parse` the final message as
  `TURN_SCHEMA` and use it as `structured`; when parsing fails, the answer
  is the plain text (`structured: null`, `text` the message), so
  the pool's turn takes the same plain-text path it takes for Claude.
  The rewrite's `null` for an absent `action` is turned back into a
  missing field before the cast.
- The final answer is the last `agentMessage` item with
  `phase: "final_answer"`; earlier ones are `phase: "commentary"` (verified).
- `leaveSession`'s 55-minute idle rule is tuned to Anthropic's one-hour
  cache. OpenAI's cache lifetime is **unverified**; keep the rule for the
  prototype and measure `cachedInputTokens` after idle gaps (and across a
  process change, which read 0 once). Once measured, file the lifetime in
  Riker's Knowledge (`knowledge add --topic codex`), and set Codex's own
  `idleMinutes` from it.

Isolation, the counterpart of `--setting-sources ""`:

- The owner's `~/.codex/config.toml` applies to app-server threads
  (verified: the thread started on the owner's `model` and
  `model_reasoning_effort = "high"`). The owner's `~/.codex/hooks.json`
  applies too unless turned off: its `Stop` hook runs Plannotator with a
  345600-second timeout, which would hang a headless turn. The probe ran
  with `--disable hooks --disable apps` (verified those flags exist;
  `codex features list`).
- App-server threads land in the owner's Codex history, tagged
  `source: "vscode"` (verified), so they show up in `codex resume`.
- Recommendation: Riker runs Codex with its own `CODEX_HOME` under
  `RIKER_HOME` (its own `config.toml`: model, no hooks, no apps, no
  memories), and the owner signs in there once with `riker configure codex`.
  That is a new command, not an `install` entry: `riker install` is for
  what Riker writes outside its home (`core/install.ts`), and Riker never
  installs Codex; it configures the Codex already on the machine to run
  under Riker's home. Whether `auth.json` can be shared instead of a second
  sign-in is **unverified**; do not copy credentials around.

## 2. Streaming and interrupting a turn

Notification order for one turn (verified):
`thread/status/changed {active}`, `turn/started`, `item/started` /
`item/completed` per item (with `item/agentMessage/delta` between), one
`thread/tokenUsage/updated` per model request, `thread/status/changed
{idle}`, then `turn/completed {turn: {status, error, items, durationMs}}`.
`turn/completed` carries the final `agentMessage` in its summary `items`
(verified, `itemsView: "summary"`).

Mapping onto `BrainCall`:

| Riker | Codex |
| --- | --- |
| `onStep(step)` | `item/started`: `commandExecution.command`, `fileChange` paths, `mcpToolCall` `server/tool`, `webSearch` query, `dynamicToolCall` tool. `describeStep` style, one line. |
| `onTool(call)` | `item/completed` for `fileChange` (paths written; feeds `linkMadeArtifact`) and `mcpToolCall`/`dynamicToolCall` (result). |
| `text` | final `agentMessage.text` |
| `structured` | `JSON.parse` of that text when `outputSchema` was sent |
| `isError` | `turn.status === "failed"` (`turn.error.message`, `codexErrorInfo`) |
| `context` | `tokenUsage.last.inputTokens` (a request's input includes cached; verified fields) |
| `denied` | approvals the adapter declined (section 4) |

Interrupt (verified): the abort signal sends `turn/interrupt {threadId,
turnId}`; the reply is `{}` and `turn/completed {status: "interrupted"}`
follows within milliseconds, with a running `sleep 20` command cut short.
The adapter then throws `BrainStopped`, the same as Claude, so the pool
turn's handling of it is unchanged. Whether the killed command's
child processes are reaped is **unverified**.

`turn/steer` (schema, docs) adds input to a running turn. Riker has no use
for it in the prototype: a line typed mid-turn starts the next turn as
today.

Errors: an `error` notification with `willRetry: true` means the server
retries and the turn stays active (docs). With `willRetry: false` the turn
ends `failed` (verified with the schema error above). `codexErrorInfo`
names `usageLimitExceeded`, `rateLimitExceeded`, `contextWindowExceeded`,
`unauthorized` (schema): map the first two to a queue reason, the last to a
"sign in" status line.

## 3. Recovery after a Codex or Riker restart

Two process models. The prototype uses the first.

**A. One stdio child per turn (like `claude -p`).** Riker spawns
`codex app-server`, runs `initialize`, `thread/start` or `thread/resume`,
one `turn/start`, waits for `turn/completed`, and closes stdin.
Startup is cheap (verified: `initialize` 0.4s, `thread/start` 0.6s).

- Codex dies mid-turn: stdout closes, the adapter throws, the turn fails
  as today. The next turn resumes the thread in a new process; the turn that
  was cut off reads `interrupted` in the thread (verified: SIGKILL mid-turn,
  then `thread/resume` in a new process lists it as `interrupted`, and the
  thread is `idle` and usable).
- Riker dies mid-turn: the child goes with it (stdio closes). On boot,
  `recoverAtBoot` ends the session as it does for Claude. Same behavior as
  today, nothing lost but the turn in flight.
- Token use from a model request in flight when the process died is lost
  (verified in part: the resumed thread's total equals the last
  `tokenUsage/updated` before the kill, and no update came for the request
  the kill cut off).

**B. One long-lived app-server that Riker owns (phase 2).** Riker starts it
on a loopback WebSocket or a Unix socket under `RIKER_HOME`, and connects
to it from the engine.

- A turn keeps running when its client disconnects (verified: client killed
  4s into a turn running `sleep 12`; 25s later a new client's
  `thread/resume` showed the turn `completed` with its final answer). A
  thread unloads 60s after its last subscriber leaves
  (`thread_unload_delay_secs`, docs); a turn's own lifetime past that is
  **unverified**.
- So a Riker restart need not lose a turn: `recoverAtBoot`'s `survives`
  callback says yes for a Codex session whose server is up and whose thread
  is `active`; the engine reconnects, resumes the thread, and finishes the
  Riker turn from `turn/completed` or from `thread/turns/list` if it
  finished while Riker was down.
- This is where the Codex turn id is stored: a turn row keeps it (new
  column, e.g. `turns.runtime_turn_id`), so after reconnecting Riker can
  match its running turn to the Codex turn, and Stop can still interrupt a
  turn started before the restart. Process model A has no use for it: a
  turn cut off by a restart is ended at boot, as with Claude.
- Costs: a process Riker must supervise (restart, version check, port or
  socket, `--ws-auth capability-token` on WebSocket), and the event plumbing
  moves out of a per-call function into the engine.
- Do not use the owner's managed daemon (`codex app-server daemon`): it
  runs the owner's config and hooks, its version drifts from the CLI, and
  `daemon update` "may interrupt running work" (`--help`).
- `codex app-server proxy --sock` against a self-started `--listen unix://`
  hung on `initialize` in the probe (unverified why; the docs say the Unix
  socket speaks WebSocket over an HTTP upgrade, so the proxy may be for the
  daemon's socket only). WebSocket on loopback worked.

## 4. Tools, sandbox and approvals against Riker capabilities

Codex has no allow-list of tool rules like `--allowedTools`. It has a
sandbox (`read-only`, `workspace-write` with `writableRoots` and
`networkAccess`, `danger-full-access`), an approval policy (`never`,
`on-request`, `untrusted`, or `granular`), and approval requests the client
answers (schema). Riker answers them itself, from the role's grants, and
never asks the owner mid-turn: that keeps "fail closed, deny, then say what
to grant".

| Riker today | Codex equivalent | Status |
| --- | --- | --- |
| `Read`, `Grep`, `Glob` | shell reads (`cat`, `ls`, `rg`) | verified: they run, under `read-only` with `never`, or once Riker accepts them under `untrusted` |
| `Write(./**)`, `Edit(./**)` | `workspace-write` on the task's work folder (`paths.work(taskId)`) with `excludeSlashTmp` and `excludeTmpdirEnvVar` on | verified: with `never`, a write in the work folder lands and one outside is refused. Without the two excludes, `/tmp` and `$TMPDIR` are writable too (verified) |
| `Bash(ls:*)`, `Bash(cat:*)`, capability commands | `approvalPolicy: "untrusted"`: every command comes to Riker as `item/commandExecution/requestApproval` with `command` and the parsed `commandActions`; Riker answers `accept` when a role rule matches, else `decline` | verified: all of `ls`, `cat`, `echo`, `pwd`, `git status` asked (no trusted set skips approval in 0.172.0); a declined command ends `declined` and the model says so. **An accepted command runs outside the sandbox**: an accepted `touch` wrote under `read-only` and outside `writableRoots`, which `never` refused |
| `denied:` / `grant:` steps | each declined request becomes a `denied` entry; `grantSteps` reads it unchanged | adapter work |
| gh reads (`GH_READS`), `riker-tools gh-get` | need network | verified: `curl` and `gh api` fail with `networkAccess: false` and work with `true`; `gh` finds its token inside the sandbox. An accepted `gh` under `untrusted` reaches the network either way |
| `riker-tools` moves | write `~/.riker/riker.db`, outside the work folder, so the sandbox blocks them | served as a dynamic tool instead, below |
| `WebSearch`, `WebFetch` | Codex's own web search item (`webSearch`) | schema; config key unverified |
| claude.ai connectors (`slack.read`, `notion.*`, `docs.*`) | none. Codex has its own MCP servers (`config.toml` `mcp_servers`, maybe per thread through `ThreadStartParams.config`) and ChatGPT apps | not portable; a task whose role grants a connector stays on Claude |
| Claude Code plugins (`--plugin-dir`) | none; Codex has its own plugins and skills | not portable |

**The model under `untrusted` with nobody to ask** (verified in real
turns, `packages/harness-codex/script/smoke.ts`): Codex tells the model commands
need approval, and at `effort: low` it often ran nothing ("command
execution requires approval in this environment"). A line in the
developer instructions saying approvals are answered at once by Riker
(`APPROVALS_NOTE`) brought low effort to 2 of 3; at the model's default
effort it ran the commands 3 of 3, Riker accepting `cat` and refusing
`rm`, which came back as a denial. So Codex general turns should not run
at low effort; the prototype's real check confirms this on Riker's own
Codex home and its default model.

What the approval checks mean for the design (all verified on 0.172.0):

- Under `untrusted`, accepting is escalating: the accepted command may
  write past the writable roots. It still runs under Codex's seatbelt,
  which on 0.177.0 keeps SQLite from writing (section 4, `riker-tools`),
  but for files and the network Riker's role rules are the gate, the same
  as `dontAsk` plus `--allowedTools` on Claude, which has no OS sandbox
  either.
- So Riker matches its rules against `commandActions` (Codex's parse of
  the command), not the raw string, which arrives wrapped (`/bin/zsh -lc
  'ls'`) and may chain commands. A command with any action Riker cannot
  match (`type: "unknown"`, or more actions than rules cover) is declined:
  fail closed. Exactly how Codex parses pipes and `&&` into actions is
  **unverified**; the adapter's tests pin it.
- `decline` works though `availableDecisions` lists only `accept`,
  `acceptWithExecpolicyAmendment` and `cancel` (verified). `cancel` likely
  ends the turn (**unverified**); Riker never sends it.
- The alternatives, for later: `never` with the sandbox as the only gate
  (no per-command rules, so no `grant:` steps), or `on-request` /
  `granular`, where the model runs sandboxed and asks only to escalate
  (**unverified** how often it asks).

**`riker-tools` cannot run over Bash on Codex** (verified on 0.177.0,
docs/proof runs 9 and 10). An accepted command may write past the
writable roots (a `touch` anywhere lands, even through a script), but it
still runs under Codex's seatbelt (`CODEX_SANDBOX=seatbelt` in its
environment), and there SQLite can neither create a database nor write
one: `sqlite3 new.db "create table t(x)"` fails with "unable to open
database file", and `riker-tools task` fails opening `riker.db` ("attempt
to write a readonly database", from the migrations every open runs). The
same commands outside Codex work. `RIKER_TASK_ID` and the `riker-tools`
`PATH` do reach the command (verified). So `riker-tools`, lookups and
moves alike, must be served by Riker itself: client-side tools are on the
prototype's path, and the comparison below decides only their transport.

`riker-tools` and `gh-get` could also be given to Codex as **client-side tools**:
`dynamicTools` on `thread/start` (experimental, needs `experimentalApi:
true`), served by Riker on `item/tool/call` (verified: the model called a
`riker_task` tool, the request carried the `threadId`, and Riker's
`contentItems: [{type: "inputText", text}]` answer came back in the
model's reply). Riker then runs
the move or the GET in its own process, with the caller already known (no
`RIKER_TASK_ID` env, no sandbox hole for the database), and its answer is
the tool result. The alternative, adding `RIKER_HOME` to `writableRoots`,
gives the model write access to Riker's whole home and is not acceptable.
Dynamic tools persist in the thread and come back on resume (verified,
docs/proof run 11), so a changed tool starts a new thread, as changed
instructions do.

**Decided: Riker's tools reach agents as MCP, hosted by a Riker server;
dynamic tools until then.** Both transports keep the database out of the
agent's process; they differ in reach.

| | Dynamic tools | Riker MCP server |
| --- | --- | --- |
| Who it serves | Codex app-server only | any runtime that speaks MCP: Codex (`mcp_servers`), headless Claude (`--mcp-config`), interactive coding agents on either, and later runtimes such as opencode |
| Knowing the calling task | free: the call arrives on the thread Riker started, so Riker knows the task | needs setup per thread: the server must be told the task, e.g. started per thread with `RIKER_TASK_ID` in its env through the thread's `config` override (unverified that a per-thread `mcp_servers` override works) |
| Approvals | none: Riker serves the call itself | goes through Codex's MCP approval and elicitation flow (`granular.mcp_elicitations`, tool `readOnlyHint`); how a headless thread passes it is unverified |
| Stability | experimental (`experimentalApi`) | MCP is a stable, shared protocol |
| Fit with today | new path beside `riker-tools` on Bash | could replace `riker-tools` on Bash for every agent, Claude's too |

Why MCP for the long term:

- One surface for every runtime: Claude Code, Codex and opencode all speak
  MCP, where today each needs its own path (Bash allow rules on Claude,
  dynamic tools on Codex).
- No shell between the agent and Riker. The Bash path is where the
  friction has been: prefix rules (`Bash(riker-tools move note:*)`),
  shell quoting, `--file` for long text and Markdown headings that cannot
  ride a command line, and now Codex's seatbelt keeping SQLite closed.
  Typed arguments end all of it.
- Riker decides who is asking: the server knows the calling session, so
  `AGENT_MOVES` and own-task checks run there, not by matching command
  strings or trusting an env var.
- It is what a Riker server hosts (the headless engine, `riker serve`,
  decided in RIKER-0483): MCP over local HTTP, a per-session token naming
  the caller, so no agent process opens SQLite.

What it costs, and how to keep that down:

- Context: every MCP tool's schema rides every request, and a resumed
  session whose tool list changes misses the prompt cache (Knowledge #26;
  hiding unused connector tools took Home from 166k to 34k tokens).
  `riker-tools` over Bash costs only prompt text. So a few coarse tools,
  not one per verb: `riker_lookup`, `riker_move {verb, args}`,
  `riker_note`, `riker_done`. Whether headless Claude and Codex defer an
  MCP tool's schema until it is used is **unverified**.
- Hooks stay commands: Claude Code hooks run a shell command, so
  `riker-tools hook` stays, and so does the CLI for the owner and scripts.
- Without a server, a stdio MCP server per agent would still open SQLite
  itself (and whether Codex sandboxes an MCP server it starts is
  **unverified**), which only moves the problem.

So, in order:

1. Now, for the Codex prototype: dynamic tools served by the engine, which
   already holds the Codex client. Build them as one registry (name,
   schema, a handler that takes the calling task).
2. With `riker serve`: the server exposes that registry as MCP over local
   HTTP, and `riker-tools` becomes a thin client of the same server.
3. Before moving Claude's agents off Bash: measure the schema tokens and
   cache misses on a real Home turn and a general turn, and move only if
   the coarse set costs about what the Bash rules do.

`item/tool/requestUserInput` and `mcpServer/elicitation/request` must be
answered at once (decline / cancel): a headless turn has nobody to ask. The
docs say nothing about a request left unanswered; assume it blocks the turn.

## 5. Usage, cost and spend limits

What Codex reports:

- `thread/tokenUsage/updated` after every model request (verified), with
  `total` (the thread's running total, persisted: a resumed thread in a new
  process reports the same total, verified) and `last` (that one request,
  **not** the turn: a turn with a command made two updates, verified), each
  `inputTokens`, `cachedInputTokens`, `cacheWriteInputTokens`,
  `outputTokens`, `reasoningOutputTokens`, plus `modelContextWindow`.
- No dollar figure anywhere in a turn's events (verified, schema).
- `account/usage/read {threadId}` returns `threadUsage` with
  `estimatedUsageUsdMicros` "when its billing route is available" (schema);
  on this ChatGPT sign-in it returned `threadUsage: null` (verified).
- `account/rateLimits/updated` after each request (verified): on a ChatGPT
  plan, `usedPercent` of a window (here a 30-day window at 3%), and
  `spendControlReached`, `credits`.

So per-turn token use is reliable: the turn's use is the last `total` before
`turn/completed` minus the `total` before `turn/start` (turns on one thread
never overlap). Dollars are not reported:

- On a ChatGPT plan there is no per-token bill; the real limit is the plan's
  `usedPercent`. Riker's daily USD cap does not describe it.
- On an API key the bill is per token but the protocol does not say it.

Recommendation: record exact tokens; record USD as an estimate from a
per-model price table in config (`codex.prices`), with a column saying it is
estimated; enforce `config.spend` on that estimate so the cap keeps working;
and add a Codex-only hold on Riker-started turns when `usedPercent` passes a
threshold or `spendControlReached` is true. Report Codex estimates apart
from Claude's real costs on the Cost tab.

Measured overhead: a one-line turn sent about 14,600 input tokens on its
first request (Codex's own instructions and tool definitions; verified,
`gpt-6-luna`). The first turn after a new process had `cachedInputTokens:
0` (one sample; whether the cache survives a process change is
**unverified**).

## 6. Prototype: one general task, headless

Scope:

- The runtime is decided per task: a task's own `tasks.runtime` when set,
  else the role's default from config (`runtime.general: "claude" |
  "codex"`, default `claude`). One resolver (`runtimeFor(task, config)`),
  read at each turn like the models are. The owner sets a task's runtime
  with a move (`runtime RIKER-0000 --to codex`, one entry in the moves
  registry, so the Assistant can too); clearing it goes back to the
  default. A changed runtime starts a new session, since `chatResume` only
  resumes a session on the runtime that made it.
- A `codex` config section: `bin`, `model`, `effort`, `prices`,
  `usedPercentHold`.
- The rename under **Naming** lands first, on its own.
- A `codexRuntime` (an `AgentRuntime`) beside `claudeRuntime`, process
  model A, on Riker's own typed app-server client (**Client library**).
  The seams' brain is `routeRuntimes(claudeRuntime, codexRuntimes())`,
  which runs a thought on the runtime its `runtime` names; `claudeRuntime`,
  `claudeArgs` and the stream parser do not change. Only the pool's
  `turnNow` for a general task sets `runtime`.
- In the adapter: strict-schema rewrite of `TURN_SCHEMA`, and the
  plain-text fallback when the answer does not parse; session id from
  `thread/start`; `turnInstructions` as `developerInstructions`, its hash on
  the session, a new session when it changes; Codex turn id held in memory
  for Stop; `onStep`/`onTool` from
  items; interrupt on abort; approvals answered from `generalAllow(config)`
  (command rules only); `riker-tools` lookups and `AGENT_MOVES` and
  `gh-get` as dynamic tools; requests for user input declined; per-turn
  tokens and estimated USD returned in `ThoughtResult` so `think()` records
  them (it must skip `priorSessionCost` for Codex sessions).
- A general task whose role grants a connector or plugin refuses Codex with
  a reason on the turn, and runs on Claude.
- Riker's own `CODEX_HOME`, hooks off, apps off.
- Tests with a fake app-server (a script speaking the JSONL protocol, like
  `fake claude` in `@riker/fixtures`), covering: answer, failed turn,
  interrupt, declined approval, dynamic tool call, process death mid-turn.
  One real check on a scratch `RIKER_HOME` with the cheapest model.

Not in the prototype: Home, managers, triage and the other one-shot calls,
task actions, forks, connectors, plugins, process model B, coding agents.

Done when: a general task on Codex answers in the three sections with a
draft action, its steps stream onto the turn, Stop interrupts it, a refused
command shows `denied:` and `grant:` steps, a move made through a dynamic
tool lands, a restart reads as stopped and Continue resumes the thread, and
the Cost tab shows its tokens and estimate.

## 7. Home, managers and coding agents

**Home / Assistant and project managers: not yet.** They run most often,
which is where the missing dollar figure hurts the cap most; Home's cost
work (`docs/assistant-lifecycle.md`: per-turn model choice, cache-aware
session leaving, `heardWhere` diffs) is tuned to Claude's cache and would
need measuring again; and the Slack remote and connector grants have no
Codex counterpart. Revisit after the prototype, once dynamic tools carry
`riker-tools` well and the token figures are in. If it goes ahead, Home is
the better first candidate than managers: one task, only `riker-tools`.

**Coding agents: a separate investigation, not this adapter.** Coding
agents are interactive in tmux and Riker learns their state from hooks. Two
paths worth comparing:

1. Interactive `codex` in the tmux window with Codex hooks
   (`~/.codex/hooks.json` has `SessionStart` and `Stop`; the full event list
   is unverified) calling `riker-tools hook`, the same shape as Claude
   today, through the `TmuxDriver`.
2. A Riker-owned app-server (process model B) with the tmux window running
   `codex --remote ws://...` on the same thread (docs show `--remote`), so
   Riker reads structured events and the owner keeps a terminal. Unverified
   that a remote TUI attaches to an existing thread.

The second is the bigger prize (live turn state without hooks, interrupt
and recovery from the protocol) and the bigger risk.

## Risks

- Protocol churn: everything is experimental, dynamic tools need
  `experimentalApi`, and versions drift. Mitigation, ports and adapters:
  - **The port is Riker's.** `AgentRuntime` (`(thought) =>
    Promise<ThoughtResult>`) and the events it reports through `Thought`
    (step, tool result, usage, denied call, answer) are in Riker's words
    and never mention Codex. The pool, spend, lifecycle and capabilities
    code talk only to the port.
  - **One door to Codex**, like `core/mux.ts` for tmux and `@riker/github`
    `client.ts` for gh: one module is the only importer of the generated
    bindings, and it translates protocol types to the port's types. A
    protocol change is a change in that module and nowhere else.
  - **Pinned and checked.** The bindings are generated for one Codex
    version and checked in; a test regenerates them from the installed
    `codex` and fails on a difference. At start Riker reads `codex
    --version` and turns the Codex runtime off (tasks run on Claude, with
    the reason on the status line) on a version it was not built for.
  - **Contract tests** run the adapter against the fake app-server fixture,
    whose scripts are recorded from the pinned version's real traffic, so a
    version bump is: regenerate, re-record, see what broke.
  - The same port takes the next runtime (opencode) as one more adapter
    behind its own door.
- An accepted command writes past the writable roots (verified), so a
  rule that matches too much over-grants with little behind it. Riker's matching on
  `commandActions` must fail closed, and its tests must pin how Codex
  parses compound commands.
- Spend: a cap on estimated dollars is only as good as the price table.
- The owner's Codex config, hooks and history leak in unless Riker has its
  own `CODEX_HOME`.

## Follow-up tasks, in order

1. ~~**Rename** (**Naming**)~~: done, `e932c3e`.
2. ~~**Prove the approval and sandbox mapping**~~: done (section 4,
   docs/proof runs 6 and 7). Left **unverified**: a declined
   `requestUserInput` (no prompt made Codex ask), how `commandActions`
   splits pipes and `&&`, and `on-request` / `granular`.
3. ~~**`riker configure codex`**~~: done, `ee2ed22` (new `@riker/harness-codex`
   package, `home.ts`, and `client.ts`, the one door to codex, a `DOORS`
   entry, since main's lint lets only a door start a process; the real codex reads its config with hooks, apps,
   plugins and memories off, and `--strict-config` passes). Not done:
   whether `auth.json` could be shared; the owner signs in once instead.
4. ~~**Typed app-server client**~~: done, `7bdfec0`. The protocol is a
   hand-typed subset checked by a contract test (above), and the fake
   app-server is in memory in `packages/harness-codex/test/support/`, not in
   `@riker/fixtures`: `@riker/harness-codex`'s own tests cannot import a package
   above it. Its scripts follow the probe's recorded traffic.
5. ~~**`codexRuntime` adapter**~~: done, `736c280`
   (`packages/harness-codex/src/runtime.ts`): `Thought.runtime` and
   `routeRuntimes` in core, core's tagged brain errors, Codex's own turn
   durations (the runtime reads no clock), the strict-schema
   rewrite and plain-text fallback, the work turn and answer turn, items to
   steps, interrupt, approvals from the allow rules, `APPROVALS_NOTE`,
   per-call usage. Moved to follow-up 8, with the wiring:
   `sessions.runtime` and the instructions hash on the session.
Re-evaluated on the Effect architecture (the branch is on `f78bfb2`), then
again after the wiring's real check showed `riker-tools` cannot run over
Bash on Codex (section 4):

6. ~~**Runtime per task, wired**~~: done (`tasks.runtime`,
   `runtimeFor`, `claudeOnly`, the `runtime` move, `sessions.runtime`,
   `runtime_id` and `instructions_hash`, `rikerBrain()` at both entry
   points, the pool's turn). Its real check (`packages/harness-codex/script/
   pool-check.ts`, docs/proof run 9) ran a general task's turn on Codex
   through the pool with its thread kept on the session, and found that
   `riker-tools` cannot run there (section 4). What it planned, for the
   record: `tasks.runtime` and
   `runtimeFor(task, config)` over `runtime.general`, the `runtime` move;
   `sessions.runtime`, `sessions.runtime_id` and the instructions hash;
   `routeRuntimes(claudeRuntime, codexRuntimes())` as the brain in
   `liveSeams` at the TUI's and riker-tools' entry points (`index.tsx`,
   `cli/src/tools.ts`; the fixture day and the sim keep claude's); the
   pool's `turnNow` passes `runtime` and `resume: runtime_id`, refuses
   Codex for a task whose grants need connectors or plugins, and runs it
   at no lower than the model's default effort. Then the real check on
   one general task on Riker's own Codex home, including `RIKER_TASK_ID`
   reaching a `riker-tools` move; measure the prompt cache's lifetime there
   and file it in Knowledge.
7. ~~**Client-side tools for `riker-tools`**~~: done
   (`core/agent-tools.ts`, `Engine.tools`): `riker_lookup`, `riker_move
   {verb, args}` over `AGENT_MOVES` and `OWN_TASK_MOVES`, and
   `@riker/github`'s `gh_get`, offered as `dynamicTools` on `thread/start`
   and served in Riker's process on `item/tool/call`, bound to the task
   whose turn it is, never read from env. The Codex client lives in the
   engine process that runs the pool, so this needs no server. The board's
   `riker-tools note` is left out: a general agent has no rule for it, and
   `riker_move note` reaches another task's agent. A Riker server takes
   the registry over: with the headless engine (`riker serve`, decided in
   RIKER-0483's Effect plan), `riker-tools` becomes a thin client that
   sends its request to the server, and the TUI, `riker-tools`, Codex's
   client-side tools and a Riker MCP server (section 4's decision) all go
   through that one registry. No agent process opens SQLite then, whatever
   sandbox its runtime puts it in. The
   general turn's instructions name the tools instead of the Bash
   commands when it runs on Codex, and no allow rule lets `riker-tools`
   through there. The real check passes, on a new thread and a resumed one
   (docs/proof run 11), each move's `asked_by` the agent's.
8. **Codex spend** (next): tokens per turn, estimated USD from `codex.prices`,
   the `usedPercent` hold, the Cost tab split.
9. **Process model B as a layer**: a Riker-owned app-server is a scoped
   resource, so it fits Effect directly: acquired in a layer with its
   finalizer, restarted on a `Schedule`, its turns tracked work the
   engine's `idle()` waits for. The brain is a core service built before
   plugins, so the runtime reaches the shared server through what the
   entry point builds with it, or core lets a plugin hand in a runtime;
   decide which then. With it, `turns.runtime_turn_id` and
   `recoverAtBoot`'s `survives` for Codex sessions, so a turn outlives a
   Riker restart.
10. **Riker's tools as MCP on the Riker server** (section 4, decided):
    once RIKER-0483's headless engine exists, serve the registry as MCP
    over local HTTP with a per-session token, make `riker-tools` its
    client, and measure the schema cost before moving Claude's agents
    off Bash.
11. **Decide Home on Codex** from the prototype's token figures.
12. **Investigate Codex coding agents and define `CodingHarness`**
    (section **Harnesses**): hooks in tmux vs. `codex --remote` on a
    Riker-owned server, then move Claude's coding agent out of core into
    `@riker/harness-claude` behind the same interface.
