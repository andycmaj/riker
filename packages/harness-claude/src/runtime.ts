// Claude's runtime: a Thought thought on headless `claude -p`, one process
// per call, its stream-json read as it comes (steps, tool results, the
// answer, the cost). The one door to that process.
//
// User settings are skipped (`--setting-sources ""`): their hooks and output
// styles would leak into what triage and drafts read back. Auth still comes
// from the logged-in CLI.

import {
  BrainExited,
  BrainStopped,
  describeStep,
  type Thought,
  type ThoughtResult,
  type ThoughtTimings,
  type TokenUsage,
  type ToolCall,
} from "@riker/core/brain";
import { logger } from "@riker/core/log";
import { timing } from "@riker/core/perf";
import { claudeEnv } from "@riker/core/self";
import type { Store } from "@riker/core/store";
import { learnMcpTools, unusedMcpTools } from "./mcp-tools";

const log = logger("brain");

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
  // When the init line and the first reply came (performance.now()), and
  // how many replies there were.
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
    acc.initAt ??= performance.now();
    if (Array.isArray(event.tools)) {
      acc.tools = event.tools;
    }
  }
  if (event.type === "assistant" && !event.parent_tool_use_id) {
    acc.firstReplyAt ??= performance.now();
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
// (mcp-tools.ts). None when it loads no connectors.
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
  // performance.now() stops while the Mac sleeps and Date.now() does not:
  // a call in flight across a night's sleep reads as hours of model time.
  const started = performance.now();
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
  timing(`brain.call.${tag}`, performance.now() - started);
  log.debug("call timings", {
    ...timings,
    totalMs: performance.now() - started,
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
    durationMs: acc.result.duration_ms ?? performance.now() - started,
    isError: acc.result.is_error === true,
    denied,
    costUsd: acc.result.total_cost_usd,
    usage: tokenUsage(acc.result),
    context: acc.context,
    timings,
  };
}
