// A Riker Thought, thought on Codex: one `codex app-server` per call (as
// claude -p is one process per call), one thread per session, one turn per
// call. The thread is Codex's to name, so its id is the session id the
// result hands back, and `resume` names a thread. Instructions go in as
// `developerInstructions` when a thread starts: a resumed thread keeps the
// ones it started with (docs/codex-app-server-plan.md, section 1).
//
// Every command asks (`untrusted`) and Riker answers from the call's allow
// rules (approvals.ts); declines come back as `denied`, the way claude's
// permission denials do. Riker's own tools (`served`) go on the thread as
// dynamic tools and are answered here. Nothing asks the owner mid-turn: questions and
// elicitations are declined. Stop interrupts the turn. Codex reports tokens,
// never dollars, so `costUsd` stays unset and the call's usage is what the
// thread's running total grew by during the turn.

import {
  BrainExited,
  BrainFailed,
  BrainStopped,
  isBrainError,
  describeStep,
  type AgentRuntime,
  type Thought,
  type ThoughtResult,
  type TokenUsage,
  type ToolCall,
} from "@riker/core/brain";
import { logger } from "@riker/core/log";
import {
  decideCommand,
  decideFileChange,
  parseRules,
  unwrap,
} from "./approvals";
import { AppServerClient, spawnTransport, type Transport } from "./client";
import { CODEX_BIN } from "./home";
import {
  ClientMethod,
  isAgentMessage,
  isCommand,
  isDynamicTool,
  isFileChange,
  isMcpTool,
  isWebSearch,
  Notice,
  ServerMethod,
  type CommandApprovalParams,
  type DynamicToolCallParams,
  type DynamicToolCallResponse,
  type FileChangeApprovalParams,
  type ItemNotice,
  type SandboxPolicy,
  type ThreadItem,
  type ThreadResponse,
  type ThreadStartParams,
  type TokenUsageBreakdown,
  type TokenUsageNotice,
  type Turn,
  type TurnNotice,
  type TurnResponse,
} from "./protocol";
import { parseAnswer, strictSchema } from "./schema";
import { VERSION } from "@riker/core/version";

const log = logger("codex");

export const CODEX_RUNTIME = "codex";

// Under `untrusted` Codex tells the model each command needs the user's
// approval, and a model with nobody to ask then runs nothing; Riker answers
// at once, so the model is told to go ahead.
export const APPROVALS_NOTE =
  "Approvals here are answered at once, without a person: run the commands you need. Riker checks each one against what this task may do, and one it refuses comes back declined; say so and go on.";

// The second turn of a thought with a schema and tools: the answer only.
export const FORMAT_ASK =
  "Give your answer to the message above in the required format. Run nothing more.";

export interface CodexRuntimeOptions {
  bin?: string;
  // Another Codex home than Riker's own (a check against one signed in).
  codexHome?: string;
  // The server to talk to; a spawned `codex app-server` when unset.
  transport?: (thought: Thought) => Transport;
}

// Writes only in the work folder; /tmp and $TMPDIR, which workspace-write
// allows by default, too are closed. Only what the model runs without
// asking sees this, which under `untrusted` is nothing; it is the second
// wall should the policy ever change.
function sandbox(): SandboxPolicy {
  return {
    type: "workspaceWrite",
    writableRoots: [],
    networkAccess: false,
    excludeTmpdirEnvVar: true,
    excludeSlashTmp: true,
  };
}

// A tool call's arguments as one line, names left out: `retitle RIKER-0001
// Seats counted`.
function words(value: unknown): string {
  return typeof value === "object" && value !== null
    ? Object.values(value).map(words).join(" ")
    : typeof value === "string"
      ? value
      : (JSON.stringify(value) ?? "");
}

// One line per item, in the words claude's steps use.
export function describeItem(item: ThreadItem): string | null {
  if (isCommand(item)) {
    return describeStep("Bash", { command: unwrap(item.command) });
  }
  if (isFileChange(item)) {
    const path = item.changes[0]?.path ?? "";
    return describeStep("Edit", { file_path: path });
  }
  if (isMcpTool(item)) {
    return `mcp__${item.server}__${item.tool}`;
  }
  if (isDynamicTool(item)) {
    return describeStep(item.tool, { command: words(item.arguments) });
  }
  if (isWebSearch(item)) {
    return describeStep("WebSearch", { query: item.query });
  }
  return null;
}

function toolCall(item: ThreadItem): ToolCall | null {
  if (isFileChange(item)) {
    return {
      name: "Edit",
      input: { file_path: item.changes[0]?.path ?? "", changes: item.changes },
      response: item.status,
    };
  }
  if (isMcpTool(item)) {
    return {
      name: `mcp__${item.server}__${item.tool}`,
      input: { arguments: item.arguments },
      response: item.result,
    };
  }
  if (isDynamicTool(item)) {
    return {
      name: item.tool,
      input: { arguments: item.arguments },
      response: item.contentItems,
    };
  }
  return null;
}

function usageOf(
  before: TokenUsageBreakdown | null,
  after: TokenUsageBreakdown | null,
): TokenUsage | undefined {
  if (!after) {
    return undefined;
  }
  const minus = (k: keyof TokenUsageBreakdown) => after[k] - (before?.[k] ?? 0);
  // Codex's input counts its cached part; Riker's does not.
  return {
    input: minus("inputTokens") - minus("cachedInputTokens"),
    output: minus("outputTokens"),
    cacheRead: minus("cachedInputTokens"),
    cacheWrite: minus("cacheWriteInputTokens"),
  };
}

function finalText(items: ThreadItem[]): string {
  const messages = items.filter(isAgentMessage);
  const final = messages.findLast((m) => m.phase === "final_answer");
  return (final ?? messages.at(-1))?.text ?? "";
}

export function codexRuntime(options: CodexRuntimeOptions = {}): AgentRuntime {
  return (thought) => runThought(thought, options);
}

async function runThought(
  thought: Thought,
  options: CodexRuntimeOptions,
): Promise<ThoughtResult> {
  if (thought.fork) {
    throw new BrainExited({
      code: null,
      stderr: "it does not fork a session",
      runtime: CODEX_RUNTIME,
    });
  }
  const cwd = thought.cwd ?? process.cwd();
  const rules = parseRules(thought.allow);
  const transport =
    options.transport?.(thought) ??
    spawnTransport({
      bin: options.bin ?? CODEX_BIN,
      cwd,
      env: thought.env,
      codexHome: options.codexHome,
    });
  const client = new AppServerClient(transport);

  let threadId: string | null = null;
  let turnId: string | null = null;
  let stopped = false;
  const items = new Map<string, ThreadItem>();
  const order: string[] = [];
  const denied: string[] = [];
  const usage: TokenUsageNotice[] = [];
  const ours = new Set<string>();
  const completed = new Map<string, Turn>();
  let waiting: { id: string; resolve: (turn: Turn) => void } | null = null;

  const keep = (item: ThreadItem) => {
    if (!items.has(item.id)) {
      order.push(item.id);
    }
    items.set(item.id, item);
  };

  client.onNotification((method, params) => {
    if (method === Notice.itemStarted) {
      const { item } = params as ItemNotice;
      keep(item);
      const step = describeItem(item);
      if (step) {
        thought.onStep?.(step);
      }
    } else if (method === Notice.itemCompleted) {
      const { item } = params as ItemNotice;
      keep(item);
      const call = toolCall(item);
      if (call) {
        thought.onTool?.(call);
      }
    } else if (method === Notice.tokenUsage) {
      usage.push(params as TokenUsageNotice);
    } else if (method === Notice.turnCompleted) {
      const notice = params as TurnNotice;
      if (notice.threadId === threadId) {
        completed.set(notice.turn.id, notice.turn);
        if (waiting?.id === notice.turn.id) {
          waiting.resolve(notice.turn);
        }
      }
    } else if (method === Notice.turnStarted) {
      turnId ??= (params as TurnNotice).turn.id;
    }
  });

  // A call is the task's whose thought this is: its tools came bound to it,
  // and its thread is the only one here.
  const served = new Map((thought.served ?? []).map((t) => [t.name, t]));
  const callTool = async (
    p: DynamicToolCallParams,
  ): Promise<DynamicToolCallResponse> => {
    const tool = served.get(p.tool);
    const answer =
      stopped || p.threadId !== threadId
        ? { ok: false, text: "Not run: this turn is over." }
        : tool
          ? await tool.call(p.arguments)
          : {
              ok: false,
              text: `No such tool here: ${[...served.keys()].join(", ") || "none"}.`,
            };
    return {
      contentItems: [{ type: "inputText", text: answer.text }],
      success: answer.ok,
    };
  };

  client.setRequestHandler((method, params) => {
    switch (method) {
      case ServerMethod.commandApproval: {
        const p = params as CommandApprovalParams;
        const answer = decideCommand(p.command, p.commandActions, rules);
        if (answer.denied) {
          denied.push(answer.denied);
        }
        return { decision: answer.decision };
      }
      case ServerMethod.fileChangeApproval: {
        const p = params as FileChangeApprovalParams;
        const item = items.get(p.itemId);
        const paths =
          item && isFileChange(item) ? item.changes.map((c) => c.path) : [];
        const answer = decideFileChange(paths, cwd, rules);
        if (answer.denied) {
          denied.push(answer.denied);
        }
        return { decision: answer.decision };
      }
      case ServerMethod.permissionsApproval:
        return { permissions: {}, scope: "turn" };
      case ServerMethod.userInput:
        return { answers: {} };
      case ServerMethod.elicitation:
        return { action: "decline", content: null, _meta: null };
      case ServerMethod.toolCall:
        return callTool(params as DynamicToolCallParams);
      default:
        throw new Error(`${method}: not served`);
    }
  });

  const interrupt = () => {
    stopped = true;
    if (threadId && turnId) {
      client
        .request(ClientMethod.turnInterrupt, { threadId, turnId })
        .catch((err: unknown) => log.warn("interrupt failed", { err }));
    } else {
      client.close();
    }
  };
  thought.signal?.addEventListener("abort", interrupt);

  try {
    await client.initialize({
      name: "riker",
      title: "Riker",
      version: VERSION,
    });
    const thread = thought.resume
      ? await client.request<ThreadResponse>(ClientMethod.threadResume, {
          threadId: thought.resume,
          cwd,
          model: thought.model,
          approvalPolicy: "untrusted",
          sandbox: "workspace-write",
          excludeTurns: true,
        })
      : await client.request<ThreadResponse>(ClientMethod.threadStart, {
          cwd,
          model: thought.model,
          approvalPolicy: "untrusted",
          sandbox: "workspace-write",
          developerInstructions: [thought.system, APPROVALS_NOTE]
            .filter(Boolean)
            .join("\n\n"),
          // The thread keeps these: a resume takes none.
          dynamicTools: thought.served?.map(
            ({ name, description, inputSchema }) => ({
              type: "function",
              name,
              description,
              inputSchema,
            }),
          ),
        } satisfies ThreadStartParams);
    threadId = thread.thread.id;
    if (thought.signal?.aborted) {
      throw new BrainStopped();
    }
    const lost = client.closed.then((exit): never => {
      if (stopped) {
        throw new BrainStopped();
      }
      throw new BrainExited({ ...exit, runtime: CODEX_RUNTIME });
    });
    // Closing the client in finally settles this after the race is over.
    lost.catch(() => {});

    const runTurn = async (text: string, schema?: unknown): Promise<Turn> => {
      turnId = null;
      const turn = await client.request<TurnResponse>(ClientMethod.turnStart, {
        threadId,
        input: [{ type: "text", text, text_elements: [] }],
        model: thought.model,
        effort: thought.effort,
        approvalPolicy: "untrusted",
        sandboxPolicy: sandbox(),
        outputSchema: schema,
      });
      const id = (turnId ??= turn.turn.id);
      ours.add(id);
      if (stopped) {
        interrupt();
      }
      const ended = await Promise.race([
        completed.get(id) ??
          new Promise<Turn>((resolve) => {
            waiting = { id, resolve };
          }),
        lost,
      ]);
      if (ended.status === "interrupted" && stopped) {
        throw new BrainStopped();
      }
      return ended;
    };

    // With a strict outputSchema the model runs no tools at all
    // (docs/codex-app-server-plan.md), so a thought that may use tools does
    // its work in one turn and gives its answer in the schema in a second.
    const tools = (thought.allow?.length ?? 0) > 0 || served.size > 0;
    const schema = thought.schema ? strictSchema(thought.schema) : undefined;
    let ended = await runTurn(thought.prompt, tools ? undefined : schema);
    let worked: Turn | null = null;
    if (schema && tools && ended.status === "completed") {
      worked = ended;
      ended = await runTurn(FORMAT_ASK, schema);
    }
    const all = order.flatMap((id) => {
      const item = items.get(id);
      return item ? [item] : [];
    });
    const text =
      ended.status === "failed"
        ? (ended.error?.message ?? "the turn failed")
        : finalText(ended.items.length ? ended.items : all) || finalText(all);
    const structured =
      thought.schema && ended.status === "completed"
        ? parseAnswer(text, thought.schema)
        : null;
    const mine = usage.filter((u) => ours.has(u.turnId));
    const before = usage.filter((u) => !ours.has(u.turnId)).at(-1);
    const last = mine.at(-1);
    return {
      // The answer turn did not parse: the work turn's own words stand.
      text:
        structured === null && worked ? finalText(worked.items) || text : text,
      structured,
      sessionId: threadId,
      durationMs: (worked?.durationMs ?? 0) + (ended.durationMs ?? 0),
      isError: ended.status !== "completed",
      denied,
      usage: usageOf(
        before?.tokenUsage.total ?? null,
        last?.tokenUsage.total ?? null,
      ),
      context: last?.tokenUsage.last.inputTokens,
    };
  } catch (err) {
    if (isBrainError(err)) {
      throw err;
    }
    if (stopped) {
      throw new BrainStopped();
    }
    const exit = client.exited();
    if (exit) {
      throw new BrainExited({ ...exit, runtime: CODEX_RUNTIME });
    }
    // A request the server refused (an unknown thread to resume, a bad
    // parameter): Codex answered, with an error.
    throw new BrainFailed({
      text: err instanceof Error ? err.message : String(err),
    });
  } finally {
    thought.signal?.removeEventListener("abort", interrupt);
    client.close();
  }
}
