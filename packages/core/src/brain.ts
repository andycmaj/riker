// The brain: every headless model call is a Thought that think() runs on an
// AgentRuntime and records the spend of. Core knows no runtime: a harness
// package brings one (@riker/harness-claude's `claude -p`,
// @riker/harness-codex's app-server), and an entry point hands the brain to
// its seams (routeRuntimes for more than one). One shape for triage (no
// tools, a JSON schema), the assistant (same), and a general agent's turn
// (read-only tools, resumable session, steps streamed live).

import * as Data from "effect/Data";
import type { Store } from "./store";
import { logger } from "./log";
import type { Seams } from "./seams";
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
  // Tools Riker answers itself, for a runtime that has no riker-tools on its
  // shell (core/agent-tools.ts). Claude's calls take none.
  served?: readonly ServedTool[];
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

// One of Riker's tools bound to the task that calls it. `call` never
// rejects: a failure is an answer the model reads.
export interface ServedTool {
  name: string;
  description: string;
  // A JSON schema for the arguments.
  inputSchema: Readonly<Record<string, unknown>>;
  call(args: unknown): Promise<ToolAnswer>;
}

export interface ToolAnswer {
  ok: boolean;
  text: string;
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
