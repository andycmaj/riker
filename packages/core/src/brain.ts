// The brain: every headless model call is a Thought that think() runs on an
// AgentRuntime and records the spend of. The runtime is `claude -p`
// (claudeRuntime). One shape for triage (no tools, a JSON schema), the
// assistant (same), and a general agent's turn (read-only tools, resumable
// session, steps streamed live).
//
// User settings are skipped (`--setting-sources ""`): their hooks and output
// styles would leak into what triage and drafts read back. Auth still comes
// from the logged-in CLI.

import { Data } from "effect";
import type { Store } from "./store";
import { logger } from "./log";
import { learnMcpTools, unusedMcpTools } from "./mcp-tools";
import { timing } from "./perf";
import type { Seams } from "./seams";
import { claudeEnv } from "./self";
import {
  priorSessionCost,
  recordSpend,
  turnCost,
  type SpendTag,
} from "./spend";

const log = logger("brain");

// Enough of a JSON schema to type the ones Riker writes; claude checks the rest.
export interface JsonSchema {
  readonly type?: string;
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly required?: readonly string[];
}

export interface Thought {
  // Which runtime thinks it: unset is claude. Another name runs on what
  // routeRuntimes was given for it. A session resumes only on the runtime
  // that made it.
  runtime?: string;
  prompt: string;
  // Appended to Claude Code's own system prompt.
  system?: string;
  // A JSON schema for the answer (an `as const` object literal is fine).
  schema?: JsonSchema;
  model?: string;
  // claude's --effort (low, medium, high, xhigh, max); unset is its default.
  // Thinking settings are part of the cached prefix: keep it the same for a
  // session's turns.
  effort?: string;
  cwd?: string;
  // Start a persisted session under this id, or resume one.
  sessionId?: string;
  resume?: string;
  // With resume: run on a copy of that session, leaving it as it was.
  fork?: boolean;
  // Built-in tools the call may use; omitted means none.
  tools?: string[];
  // Permission rules for those tools; anything else is denied, not asked.
  allow?: string[];
  // Tools denied outright, even if a rule elsewhere would allow them.
  disallow?: string[];
  // Claude Code plugins to load for this call (core/capabilities.ts).
  pluginDirs?: string[];
  // "user" loads the user's settings, which is the only way claude.ai
  // connectors (MCP servers) load. Default skips them.
  settingSources?: "" | "user";
  // Added to the child's environment (riker-tools reads who is asking here).
  env?: Record<string, string>;
  onStep?: (step: string) => void;
  // Each finished tool call with what it gave back (a headless call has no
  // PostToolUse hook; agents.ts links the docs it made from here).
  onTool?: (call: ToolCall) => void;
  signal?: AbortSignal;
  // Who the call is for, so its cost lands on the right row (core/spend.ts).
  // Untagged calls are recorded as "other".
  spend?: SpendTag;
}

export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
  response: unknown;
}

export interface ThoughtResult {
  text: string;
  structured: unknown;
  sessionId: string | null;
  durationMs: number;
  isError: boolean;
  // Calls dontAsk turned away (deniedCalls).
  denied?: string[];
  // What the call cost, as claude reported it. Absent when it said nothing.
  costUsd?: number;
  usage?: TokenUsage;
  // Tokens the last request carried (input, cache read and cache write):
  // the session's context as the call left it.
  context?: number;
  // Where the time went, from the spawn (claudeRuntime only).
  timings?: ThoughtTimings;
}

export interface ThoughtTimings {
  // Until claude's init line: process start, plugins, connectors connected.
  initMs?: number;
  // Until the first model reply (the first request's whole round trip,
  // cache write included).
  firstReplyMs?: number;
  // Model replies at top level: one per request.
  requests: number;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// The result event's usage block, in Riker's names.
export function tokenUsage(
  event: Pick<StreamEvent, "usage">,
): TokenUsage | undefined {
  const u = event.usage;
  if (!u) {
    return undefined;
  }
  return {
    input: u.input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0,
    cacheWrite: u.cache_creation_input_tokens ?? 0,
  };
}

// The store is the caller's: the real brain keeps which connector tools a
// session listed there.
export type AgentRuntime = (
  call: Thought,
  store: Store,
) => Promise<ThoughtResult>;

export const CLAUDE_RUNTIME = "claude";

function onClaude(call: Thought): boolean {
  return !call.runtime || call.runtime === CLAUDE_RUNTIME;
}

// One brain over several runtimes: a thought that names one runs there,
// any other on claude's. Core knows none but claude; an entry point hands
// the others in (@riker/harness-codex) and puts the result in its seams.
export function routeRuntimes(
  claude: AgentRuntime,
  others: Readonly<Record<string, AgentRuntime>>,
): AgentRuntime {
  const routed: AgentRuntime = (call, store) => {
    if (onClaude(call)) {
      return claude(call, store);
    }
    const runtime = call.runtime ? others[call.runtime] : undefined;
    return runtime
      ? runtime(call, store)
      : Promise.reject(
          new BrainExited({
            code: null,
            stderr: "no such runtime here",
            runtime: call.runtime,
          }),
        );
  };
  served.set(routed, [CLAUDE_RUNTIME, ...Object.keys(others)]);
  return routed;
}

const served = new WeakMap<AgentRuntime, readonly string[]>();

// The runtimes a brain thinks on: what routeRuntimes was given, else
// claude's alone.
export function runtimesOf(brain: AgentRuntime): readonly string[] {
  return served.get(brain) ?? [CLAUDE_RUNTIME];
}

// Every model call is traced here, whichever brain answers it: the one in
// the seams the caller was handed (core/seams.ts).
export async function think(
  store: Store,
  seams: Pick<Seams, "brain">,
  call: Thought,
): Promise<ThoughtResult> {
  const fields = {
    model: call.model ?? null,
    resume: call.resume ?? call.sessionId ?? null,
    tools: call.tools?.length ?? 0,
    schema: !!call.schema,
    prompt: call.prompt.length,
  };
  log.trace("call", { ...fields, prompt: call.prompt.slice(0, 500) });
  const done = log.time("call done", fields);
  // Only claude reports a resumed session's whole total; another runtime
  // reports the call's own part.
  const before =
    call.resume && onClaude(call) ? priorSessionCost(store, call.resume) : null;
  if (call.resume && onClaude(call) && before === null && call.spend) {
    log.warn(
      "resumed session's cost so far unknown: its whole total is recorded",
      {
        session: call.resume,
      },
    );
  }
  try {
    const result = await seams.brain(call, store);
    done({
      ok: !result.isError,
      durationMs: result.durationMs,
      sessionId: result.sessionId,
      costUsd: result.costUsd ?? null,
      ...(result.isError ? { text: result.text.slice(0, 500) } : {}),
    });
    recordSpend(
      store,
      call.spend,
      call.model,
      { ...result, costUsd: turnCost(result.costUsd, before) },
      new Date(),
      kept(call, result),
    );
    return result;
  } catch (err) {
    done({ ok: false, err });
    throw err;
  }
}

// The session a call leaves to resume, with claude's total for it, so the
// next turn records only its own part. A fork or a one-shot keeps none.
function kept(
  call: Thought,
  result: ThoughtResult,
): { id: string; total: number } | undefined {
  if (call.fork || result.costUsd === undefined) {
    return undefined;
  }
  const id = call.resume ?? call.sessionId;
  return id ? { id, total: result.costUsd } : undefined;
}

// How a model call fails. Stopped: its signal aborted. Exited: the
// runtime (claude unless it says) could not start (code null) or ended with no result line, stderr's last
// lines its reason. Failed: claude answered, marked as an error (a caller
// that needs a good answer throws it; think() itself returns it).
export class BrainStopped extends Data.TaggedError("BrainStopped") {
  override get message(): string {
    return "stopped";
  }
}

export class BrainExited extends Data.TaggedError("BrainExited")<{
  readonly code: number | null;
  readonly stderr: string;
  readonly cause?: unknown;
  // What exited, when it was not claude.
  readonly runtime?: string;
}> {
  override get message(): string {
    const said = this.stderr.split("\n").slice(-3).join(" ") || "no result";
    const who = this.runtime ?? CLAUDE_RUNTIME;
    return this.code === null
      ? `${who} could not start: ${said}`
      : `${who} exited ${this.code}: ${said}`;
  }
}

export class BrainFailed extends Data.TaggedError("BrainFailed")<{
  readonly text: string;
}> {
  override get message(): string {
    return this.text || "claude failed";
  }
}

export type BrainError = BrainStopped | BrainExited | BrainFailed;

const BRAIN_TAGS: ReadonlySet<string> = new Set([
  "BrainStopped",
  "BrainExited",
  "BrainFailed",
]);

export function isBrainError(err: unknown): err is BrainError {
  return (
    err instanceof Error &&
    "_tag" in err &&
    typeof err._tag === "string" &&
    BRAIN_TAGS.has(err._tag)
  );
}

export function wantsMcp(call: Thought): boolean {
  return call.allow?.some((rule) => rule.startsWith("mcp__")) ?? false;
}

// Under -p, claude.ai connectors connect in the background and the first
// request goes out before they're up, so a granted connector tool simply isn't
// there. When the call is allowed any MCP tool, make claude wait for them.
export function brainEnv(call: Thought): Record<string, string> {
  return wantsMcp(call)
    ? { MCP_CONNECTION_NONBLOCKING: "false", ...call.env }
    : { ...call.env };
}

export function claudeArgs(call: Thought): string[] {
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--setting-sources",
    call.settingSources ?? "",
  ];
  if (call.model) {
    args.push("--model", call.model);
  }
  if (call.effort) {
    args.push("--effort", call.effort);
  }
  if (call.system) {
    args.push("--append-system-prompt", call.system);
  }
  if (call.schema) {
    args.push("--json-schema", JSON.stringify(call.schema));
  }
  if (call.resume && call.fork) {
    args.push(
      "--resume",
      call.resume,
      "--fork-session",
      "--no-session-persistence",
    );
  } else if (call.resume) {
    args.push("--resume", call.resume);
  } else if (call.sessionId) {
    args.push("--session-id", call.sessionId);
  } else {
    args.push("--no-session-persistence");
  }
  // A plugin brings its hooks along; they'd reopen what skipping user
  // settings closed, so they're off.
  if (call.pluginDirs?.length) {
    for (const dir of call.pluginDirs) {
      args.push("--plugin-dir", dir);
    }
    args.push("--settings", JSON.stringify({ disableAllHooks: true }));
  }
  args.push("--tools", (call.tools ?? []).join(","));
  if (call.allow?.length) {
    args.push("--permission-mode", "dontAsk");
    args.push("--allowedTools", ...call.allow);
  }
  if (call.disallow?.length) {
    args.push("--disallowedTools", ...call.disallow);
  }
  // claude.ai connectors load even with --setting-sources "". A call with no
  // mcp__ rule can't run one, yet a resumed session that loads them late
  // appends their 35 schemas (removal, then addition) each turn and misses
  // the prompt cache: the whole context re-written. Load none.
  if (!wantsMcp(call)) {
    args.push("--strict-mcp-config");
  }
  return args;
}

interface StreamContent {
  type: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  text?: string;
  tool_use_id?: string;
  content?: unknown;
}

export interface StreamEvent {
  type: string;
  subtype?: string;
  session_id?: string;
  // On the system/init event: every tool the model is given.
  tools?: string[];
  // An assistant event carries its own request's usage.
  message?: { id?: string; content?: StreamContent[]; usage?: StreamUsage };
  result?: string;
  structured_output?: unknown;
  duration_ms?: number;
  is_error?: boolean;
  parent_tool_use_id?: string | null;
  permission_denials?: {
    tool_name?: string;
    tool_input?: Record<string, unknown>;
  }[];
  // On the result event: the whole process's cost so far, and this turn's
  // tokens (a persistent session's total grows turn by turn).
  total_cost_usd?: number;
  usage?: StreamUsage;
}

interface StreamUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

function contextTokens(u: StreamUsage): number {
  return (
    (u.input_tokens ?? 0) +
    (u.cache_read_input_tokens ?? 0) +
    (u.cache_creation_input_tokens ?? 0)
  );
}

// A connector call's input can hold a whole document: the tool's name says
// what to grant, so only the start of it is kept on the turn and in the log.
const DENIED_INPUT_CHARS = 160;

// What dontAsk turned away, in full: the model's own account of a denial
// rarely says which command or rule missed.
export function deniedCalls(event: StreamEvent): string[] {
  return (event.permission_denials ?? []).map((d) => {
    const command = d.tool_input?.command;
    if (typeof command === "string") {
      return `${d.tool_name ?? "tool"} ${command}`;
    }
    const input = JSON.stringify(d.tool_input ?? {});
    const short =
      input.length > DENIED_INPUT_CHARS
        ? `${input.slice(0, DENIED_INPUT_CHARS)}…`
        : input;
    return `${d.tool_name ?? "tool"} ${short}`;
  });
}

// One line per tool call: "Read src/app.ts", "WebSearch payroll same-day".
export function describeStep(
  name: string,
  input: Record<string, unknown> = {},
): string {
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = input[key];
      if (typeof value === "string" && value) {
        return value;
      }
    }
    return "";
  };
  const detail = pick(
    "file_path",
    "path",
    "pattern",
    "query",
    "url",
    "command",
    "description",
    "prompt",
  );
  const short = detail.replace(/\s+/g, " ").slice(0, 80);
  return short ? `${name} ${short}` : name;
}

export interface StreamAcc {
  text: string;
  result: StreamEvent | null;
  sessionId: string | null;
  // The last top-level request's context, in tokens.
  context?: number;
  // Tool calls waiting for their result, by tool_use id.
  pending?: Map<string, { name: string; input: Record<string, unknown> }>;
  // The tools the init line listed.
  tools?: string[];
  // When the init line and the first reply came (Date.now()), and how many
  // replies there were.
  initAt?: number;
  firstReplyAt?: number;
  requests?: number;
  lastReply?: string;
}

export function parseStreamLine(
  line: string,
  onStep: ((step: string) => void) | undefined,
  acc: StreamAcc,
  onTool?: (call: ToolCall) => void,
): void {
  if (!line.trim()) {
    return;
  }
  let event: StreamEvent;
  try {
    event = JSON.parse(line) as StreamEvent;
  } catch {
    return;
  }
  if (event.session_id) {
    acc.sessionId = event.session_id;
  }
  if (event.type === "system" && event.subtype === "init") {
    acc.initAt ??= Date.now();
    if (Array.isArray(event.tools)) {
      acc.tools = event.tools;
    }
  }
  if (event.type === "assistant" && !event.parent_tool_use_id) {
    acc.firstReplyAt ??= Date.now();
    // One event per content block; a request's blocks share its id.
    if (event.message?.id === undefined || event.message.id !== acc.lastReply) {
      acc.requests = (acc.requests ?? 0) + 1;
      acc.lastReply = event.message?.id;
    }
    if (event.message?.usage) {
      acc.context = contextTokens(event.message.usage);
    }
    for (const part of event.message?.content ?? []) {
      if (part.type === "tool_use" && part.name !== "StructuredOutput") {
        onStep?.(describeStep(part.name ?? "tool", part.input));
        if (onTool && part.id) {
          (acc.pending ??= new Map()).set(part.id, {
            name: part.name ?? "tool",
            input: part.input ?? {},
          });
        }
      } else if (part.type === "text" && part.text) {
        acc.text = part.text;
      }
    }
  }
  if (event.type === "user" && onTool && acc.pending?.size) {
    const content = event.message?.content;
    for (const part of Array.isArray(content) ? content : []) {
      if (part.type !== "tool_result" || !part.tool_use_id) {
        continue;
      }
      const call = acc.pending.get(part.tool_use_id);
      if (!call) {
        continue;
      }
      acc.pending.delete(part.tool_use_id);
      onTool({ ...call, response: part.content });
    }
  }
  if (event.type === "result") {
    acc.result = event;
  }
}

// The connector tools this call denies so the model is not shown them
// (core/mcp-tools.ts). None when it loads no connectors.
function hiddenMcpTools(store: Store, call: Thought): string[] {
  if (!wantsMcp(call)) {
    return [];
  }
  try {
    return unusedMcpTools(store, call.allow);
  } catch (err) {
    log.warn("connector tool names unread, all shown", { err });
    return [];
  }
}

export async function claudeRuntime(
  call: Thought,
  store: Store,
): Promise<ThoughtResult> {
  const started = Date.now();
  const hidden = hiddenMcpTools(store, call);
  const args = claudeArgs(
    hidden.length
      ? { ...call, disallow: [...(call.disallow ?? []), ...hidden] }
      : call,
  );
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  try {
    proc = Bun.spawn(["claude", ...args], {
      cwd: call.cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: claudeEnv(brainEnv(call)),
    });
  } catch (cause) {
    throw new BrainExited({
      code: null,
      stderr: cause instanceof Error ? cause.message : String(cause),
      cause,
    });
  }
  const abort = () => proc.kill();
  call.signal?.addEventListener("abort", abort);
  await proc.stdin.write(call.prompt);
  await proc.stdin.end();

  const acc: StreamAcc = { text: "", result: null, sessionId: null };
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of proc.stdout) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      parseStreamLine(buffer.slice(0, nl), call.onStep, acc, call.onTool);
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
    }
  }
  parseStreamLine(buffer, call.onStep, acc, call.onTool);
  const code = await proc.exited;
  call.signal?.removeEventListener("abort", abort);

  if (!acc.result) {
    if (call.signal?.aborted) {
      throw new BrainStopped();
    }
    const stderr = (await new Response(proc.stderr).text()).trim();
    throw new BrainExited({ code, stderr });
  }
  if (wantsMcp(call) && acc.tools) {
    try {
      learnMcpTools(store, acc.tools);
    } catch (err) {
      log.warn("connector tool names not kept", { err });
    }
  }
  const timings: ThoughtTimings = {
    initMs: acc.initAt === undefined ? undefined : acc.initAt - started,
    firstReplyMs:
      acc.firstReplyAt === undefined || acc.initAt === undefined
        ? undefined
        : acc.firstReplyAt - acc.initAt,
    requests: acc.requests ?? 0,
  };
  const tag = call.spend?.role ?? "other";
  if (timings.initMs !== undefined) {
    timing(`brain.init.${tag}`, timings.initMs);
  }
  if (timings.firstReplyMs !== undefined) {
    timing(`brain.first-reply.${tag}`, timings.firstReplyMs);
  }
  timing(`brain.call.${tag}`, Date.now() - started);
  log.debug("call timings", {
    ...timings,
    totalMs: Date.now() - started,
    tools: acc.tools?.length,
    hidden: hidden.length,
    context: acc.context,
  });
  const denied = deniedCalls(acc.result);
  if (denied.length) {
    log.warn("permission denied", { denied, allow: call.allow ?? [] });
  }
  return {
    text: acc.result.result ?? acc.text,
    structured: acc.result.structured_output ?? null,
    sessionId: acc.sessionId,
    durationMs: acc.result.duration_ms ?? Date.now() - started,
    isError: acc.result.is_error === true,
    denied,
    costUsd: acc.result.total_cost_usd,
    usage: tokenUsage(acc.result),
    context: acc.context,
    timings,
  };
}
