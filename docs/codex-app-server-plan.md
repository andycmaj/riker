# Codex app-server as a second runtime: plan

What it would take to run a general task's headless turns on Codex
app-server instead of `claude -p`, and what to prototype first. Riker keeps
task ownership, scheduling, lifecycle and UI; Codex only answers turns. The
Claude runtime stays as it is.

Evidence levels used below:

- **verified**: seen in a live probe against `codex-cli 0.172.0` on this
  machine (docs/proof/codex-app-server-probe.md has the script and the
  log lines).
- **schema**: read in the protocol bindings that version generates
  (`codex app-server generate-ts --out DIR`, and `--experimental` for the
  experimental fields).
- **docs**: the public app-server page (developers.openai.com/codex/app-server,
  now served from learn.chatgpt.com/docs/app-server) or the repo's
  `codex-rs/app-server/README.md` at tag `rust-v0.172.0`.
- **unverified**: inferred, not seen. Each one is a prototype check.

## How Claude is wired today

- One seam for model calls: `Brain = (call: BrainCall) => Promise<BrainResult>`
  (`packages/core/src/brain.ts:126`), swapped with `setBrain` (`:130`), run
  through `think()` (`:135`), which also records spend. `claudeBrain`
  (`:462`) spawns `claude -p --output-format stream-json`, one process per
  call, and parses the stream (`parseStreamLine`).
- A general task's turn is `AgentPool.run` (`packages/core/src/agents.ts:526`):
  picks the session to resume (`chatResume`, `:338`; `leaveSession`, `:350`),
  writes the session and the running turn (`sessionStarted`, `addTurn`),
  builds the call (`generalCall`, `:234`: `TURN_SCHEMA`, `turnSystem`,
  `GENERAL_TOOLS`, `generalAllow`, plugin dirs, `RIKER_TASK_ID`), then calls
  `think()` (`:651`) with `onStep` (live steps), `onTool` (link made
  artifacts) and an `AbortSignal` (Stop). The answer is `TURN_SCHEMA`'s
  structured output.
- Riker makes the session id (`randomUUID()`, passed as `--session-id`) and
  `sessions.id` is that id (`packages/core/src/db.ts:105`).
- Stop is `pool.stop` (`agents.ts`) aborting the signal, which kills the
  process. A turn cut off by a Riker restart is ended by `recoverAtBoot`
  (`packages/core/src/lifecycle.ts:407`) and reads "stopped", with Continue.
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

## 1. Threads and Riker sessions

**Mapping: one Codex thread is one Riker chat session; one Codex turn is one
Riker agent turn.**

- Codex makes the thread id (UUIDv7) on `thread/start`; the client cannot
  choose it (schema: `ThreadStartParams` has no id). Riker today makes its
  session id first. The adapter starts the thread, then calls
  `sessionStarted` with `id = thread.id`. UUIDv7 fits `sessions.id TEXT`.
- `sessions` needs a `runtime` column (`claude` | `codex`), so `chatResume`
  resumes a session only on the runtime that made it, and `priorSessionCost`
  / `sessionLogCost` (which read Claude's JSONL) skip Codex sessions.
- A turn row keeps the Codex turn id (`turn/start` returns it at once,
  verified), needed for `turn/interrupt` and for recovery. New column, e.g.
  `turns.runtime_turn_id`.
- Instructions: `baseInstructions` replaces Codex's system prompt;
  `developerInstructions` adds to it (schema). `turnSystem(config)` goes in
  `developerInstructions` on `thread/start`, and again on `thread/resume`
  since resume accepts it (schema). Whether a changed value on resume
  replaces the first one is **unverified**.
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
  `TURN_SCHEMA` for Claude; transform it in the adapter.
- The final answer is the last `agentMessage` item with
  `phase: "final_answer"`; earlier ones are `phase: "commentary"` (verified).
- `leaveSession`'s 55-minute idle rule is tuned to Anthropic's one-hour
  cache. OpenAI's cache lifetime is **unverified**; keep the rule for the
  prototype and measure `cachedInputTokens`.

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
  memories), and the owner signs in there once (`riker install codex`, a new
  entry in `core/install.ts`). Whether `auth.json` can be shared instead of
  a second sign-in is **unverified**; do not copy credentials around.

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
The adapter then throws `BrainError("stopped")`, the same as Claude, so
`AgentPool.run`'s catch path is unchanged. Whether the killed command's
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
| `Read`, `Grep`, `Glob` | built-in shell reads under the sandbox | verified for read-only commands (`sleep` ran under `read-only`) |
| `Write(./**)`, `Edit(./**)` | `workspace-write`, `writableRoots` = the task's work folder (`paths.work(taskId)`) | schema; unverified that writes outside are refused rather than escalated under `never` |
| `Bash(ls:*)`, `Bash(cat:*)`, capability commands | `approvalPolicy: "untrusted"`: commands outside Codex's trusted set come to Riker as `item/commandExecution/requestApproval` with `command` and `commandActions`; Riker answers `accept` when a role rule matches, else `decline` | verified: a declined `touch` ends `declined` and the model says so. Unverified: which commands skip approval as trusted, and whether an accepted command runs inside or outside the sandbox |
| `denied:` / `grant:` steps | each declined request becomes a `denied` entry; `grantSteps` reads it unchanged | adapter work |
| gh reads (`GH_READS`), `riker-tools gh-get` | need network; `read-only` has `networkAccess: false` | unverified which works: network on, or a client-side tool |
| `riker-tools` moves | write `~/.riker/riker.db`, outside the work folder, so the sandbox blocks them | unverified; see below |
| `WebSearch`, `WebFetch` | Codex's own web search item (`webSearch`) | schema; config key unverified |
| claude.ai connectors (`slack.read`, `notion.*`, `docs.*`) | none. Codex has its own MCP servers (`config.toml` `mcp_servers`, maybe per thread through `ThreadStartParams.config`) and ChatGPT apps | not portable; a task whose role grants a connector stays on Claude |
| Claude Code plugins (`--plugin-dir`) | none; Codex has its own plugins and skills | not portable |

`riker-tools` and `gh-get` are best given to Codex as **client-side tools**:
`dynamicTools` on `thread/start` (experimental, needs `experimentalApi:
true`), served by Riker on `item/tool/call` (schema, docs). Riker then runs
the move or the GET in its own process, with the caller already known (no
`RIKER_TASK_ID` env, no sandbox hole for the database), and its answer is
the tool result. The alternative, adding `RIKER_HOME` to `writableRoots`,
gives the model write access to Riker's whole home and is not acceptable.
Dynamic tools persist in the thread and come back on resume (docs).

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

- Config: `runtime.general: "claude" | "codex"` (default `claude`), and a
  `codex` section (`bin`, `model`, `effort`, `prices`, `usedPercentHold`).
  A task-level override (`tasks.runtime`) waits until the prototype passes.
- A `codexBrain(call: BrainCall): Promise<BrainResult>` beside
  `claudeBrain`, process model A. `think()` dispatches on a new
  `BrainCall.runtime`; `claudeBrain`, `claudeArgs` and the stream parser do
  not change. Only `AgentPool.run` for a general task sets `runtime`.
- In the adapter: strict-schema rewrite of `TURN_SCHEMA`; session id from
  `thread/start`; Codex turn id kept on the turn row; `onStep`/`onTool` from
  items; interrupt on abort; approvals answered from `generalAllow(config)`
  (command rules only); `riker-tools` lookups and `AGENT_MOVES` and
  `gh-get` as dynamic tools; requests for user input declined; per-turn
  tokens and estimated USD returned in `BrainResult` so `think()` records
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
  `experimentalApi`, and versions drift. Check `codex --version` at start,
  generate the bindings for that version in a test, and fail the Codex
  runtime closed (back to Claude) on an unknown version.
- Approval semantics are the least verified part (trusted commands, whether
  an accepted command escapes the sandbox). A wrong guess here either
  over-grants or makes the agent useless.
- Spend: a cap on estimated dollars is only as good as the price table.
- The owner's Codex config, hooks and history leak in unless Riker has its
  own `CODEX_HOME`.

## Follow-up tasks, in order

1. **Prove the approval and sandbox mapping** (probe, no Riker code): which
   commands skip approval under `untrusted`; whether an accepted command
   runs in the sandbox; writes outside `writableRoots` under `never`; `gh`
   with and without `networkAccess`; dynamic tools with `experimentalApi`;
   a declined `requestUserInput`.
2. **Riker's own `CODEX_HOME`**: a `riker install codex` entry that writes
   its `config.toml` (no hooks, apps or memories) and walks the owner
   through one sign-in; settle whether `auth.json` can be shared.
3. **Fake app-server fixture** in `@riker/fixtures` speaking the JSONL
   protocol, scripted per test.
4. **`codexBrain` adapter**, process model A, with `BrainCall.runtime`,
   `sessions.runtime`, `turns.runtime_turn_id`, the strict-schema rewrite,
   items to steps, interrupt, approvals from role rules.
5. **Dynamic tools for `riker-tools` lookups, `AGENT_MOVES` and `gh-get`**,
   run in Riker's process.
6. **Codex spend**: tokens per turn, estimated USD from `codex.prices`,
   the `usedPercent` hold, the Cost tab split.
7. **Wire `runtime.general: codex`** into `AgentPool.run`, refuse tasks
   whose grants need connectors or plugins, and run the real check on one
   general task.
8. **Process model B**: a Riker-owned app-server and `recoverAtBoot`'s
   `survives` for Codex sessions, so a turn outlives a Riker restart.
9. **Decide Home on Codex** from the prototype's token figures.
10. **Investigate Codex coding agents** (hooks in tmux vs. `codex --remote`
    on a Riker-owned server).
