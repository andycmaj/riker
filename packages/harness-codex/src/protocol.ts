// The part of Codex's app-server protocol Riker speaks, typed by hand from
// the bindings `codex app-server generate-ts --experimental` writes. Only
// client.ts and runtime.ts read these; nothing else in Riker sees a Codex
// type. CONTRACT names every method and field relied on here, and
// test/contract.test.ts checks it against the installed codex's own schema,
// so a protocol change fails a test rather than a turn.
//
// The wire is JSON-RPC 2.0 without the "jsonrpc" field, one message a line.

export const PINNED_VERSION = "0.177.0";

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: RpcError;
}

export const ClientMethod = {
  initialize: "initialize",
  threadStart: "thread/start",
  threadResume: "thread/resume",
  turnStart: "turn/start",
  turnInterrupt: "turn/interrupt",
} as const;

export const ClientNotice = {
  initialized: "initialized",
} as const;

export const Notice = {
  turnStarted: "turn/started",
  turnCompleted: "turn/completed",
  itemStarted: "item/started",
  itemCompleted: "item/completed",
  tokenUsage: "thread/tokenUsage/updated",
  error: "error",
} as const;

export const ServerMethod = {
  commandApproval: "item/commandExecution/requestApproval",
  fileChangeApproval: "item/fileChange/requestApproval",
  permissionsApproval: "item/permissions/requestApproval",
  userInput: "item/tool/requestUserInput",
  elicitation: "mcpServer/elicitation/request",
  toolCall: "item/tool/call",
} as const;

export interface InitializeParams {
  clientInfo: { name: string; title: string | null; version: string };
  capabilities: { experimentalApi: boolean; requestAttestation: boolean };
}

export type ApprovalPolicy = "untrusted" | "on-request" | "never";
export type SandboxMode =
  | "read-only"
  | "workspace-write"
  | "danger-full-access";

export type SandboxPolicy =
  | { type: "readOnly"; networkAccess: boolean }
  | {
      type: "workspaceWrite";
      writableRoots: string[];
      networkAccess: boolean;
      excludeTmpdirEnvVar: boolean;
      excludeSlashTmp: boolean;
    };

export interface DynamicToolSpec {
  type: "function";
  name: string;
  description: string;
  inputSchema: unknown;
}

export interface ThreadStartParams {
  cwd?: string;
  model?: string;
  approvalPolicy?: ApprovalPolicy;
  sandbox?: SandboxMode;
  developerInstructions?: string;
  dynamicTools?: DynamicToolSpec[];
}

export interface ThreadResumeParams {
  threadId: string;
  cwd?: string;
  model?: string;
  approvalPolicy?: ApprovalPolicy;
  sandbox?: SandboxMode;
  excludeTurns?: boolean;
}

export interface Thread {
  id: string;
}

export interface ThreadResponse {
  thread: Thread;
  model: string;
}

export interface UserInputText {
  type: "text";
  text: string;
  text_elements: [];
}

export interface TurnStartParams {
  threadId: string;
  input: UserInputText[];
  model?: string;
  effort?: string;
  approvalPolicy?: ApprovalPolicy;
  sandboxPolicy?: SandboxPolicy;
  outputSchema?: unknown;
}

export type TurnStatus = "completed" | "interrupted" | "failed" | "inProgress";

export interface TurnError {
  message: string;
  codexErrorInfo: unknown;
}

export interface Turn {
  id: string;
  status: TurnStatus;
  error: TurnError | null;
  items: ThreadItem[];
  // Codex's own measure, from the turn's start to its end.
  durationMs: number | null;
}

export interface TurnResponse {
  turn: Turn;
}

export interface TurnNotice {
  threadId: string;
  turn: Turn;
}

export type CommandAction =
  | { type: "read"; command: string; name: string; path: string }
  | { type: "listFiles"; command: string; path: string | null }
  | {
      type: "search";
      command: string;
      query: string | null;
      path: string | null;
    }
  | { type: "unknown"; command: string };

export interface FileUpdateChange {
  path: string;
  kind: { type: string };
}

// A thread item. Codex has many more kinds than Riker reads; the ones it
// reads are picked out with the guards below.
export interface ThreadItem {
  type: string;
  id: string;
  [field: string]: unknown;
}

export interface AgentMessageItem extends ThreadItem {
  type: "agentMessage";
  text: string;
  phase: "commentary" | "final_answer" | null;
}

export interface CommandItem extends ThreadItem {
  type: "commandExecution";
  command: string;
  status: string;
  exitCode: number | null;
  commandActions: CommandAction[];
}

export interface FileChangeItem extends ThreadItem {
  type: "fileChange";
  changes: FileUpdateChange[];
  status: string;
}

export interface McpToolItem extends ThreadItem {
  type: "mcpToolCall";
  server: string;
  tool: string;
  arguments: unknown;
  result: unknown;
}

export interface DynamicToolItem extends ThreadItem {
  type: "dynamicToolCall";
  tool: string;
  arguments: unknown;
  contentItems: unknown;
}

export interface WebSearchItem extends ThreadItem {
  type: "webSearch";
  query: string;
}

export function isAgentMessage(item: ThreadItem): item is AgentMessageItem {
  return item.type === "agentMessage";
}
export function isCommand(item: ThreadItem): item is CommandItem {
  return item.type === "commandExecution";
}
export function isFileChange(item: ThreadItem): item is FileChangeItem {
  return item.type === "fileChange";
}
export function isMcpTool(item: ThreadItem): item is McpToolItem {
  return item.type === "mcpToolCall";
}
export function isDynamicTool(item: ThreadItem): item is DynamicToolItem {
  return item.type === "dynamicToolCall";
}
export function isWebSearch(item: ThreadItem): item is WebSearchItem {
  return item.type === "webSearch";
}

export interface ItemNotice {
  threadId: string;
  turnId: string;
  item: ThreadItem;
}

export interface TokenUsageBreakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface TokenUsageNotice {
  threadId: string;
  turnId: string;
  tokenUsage: { total: TokenUsageBreakdown; last: TokenUsageBreakdown };
}

export interface ErrorNotice {
  threadId: string;
  turnId: string;
  willRetry: boolean;
  error: TurnError;
}

export interface CommandApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  command?: string | null;
  cwd?: string | null;
  commandActions?: CommandAction[] | null;
  reason?: string | null;
}

export interface FileChangeApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  reason?: string | null;
  grantRoot?: string | null;
}

// Riker answers accept or decline; never cancel, which ends the turn.
export type ApprovalDecision = "accept" | "decline";

export interface DynamicToolCallParams {
  threadId: string;
  turnId: string;
  callId: string;
  tool: string;
  arguments: unknown;
}

export interface DynamicToolCallResponse {
  contentItems: { type: "inputText"; text: string }[];
  success: boolean;
}

// What Riker relies on, by schema definition: methods by the union that
// lists them, fields by the type that holds them.
export const CONTRACT = {
  methods: {
    ClientRequest: Object.values(ClientMethod),
    ClientNotification: Object.values(ClientNotice),
    ServerNotification: Object.values(Notice),
    ServerRequest: Object.values(ServerMethod),
  },
  fields: {
    InitializeParams: ["clientInfo", "capabilities"],
    ThreadStartParams: [
      "cwd",
      "model",
      "approvalPolicy",
      "sandbox",
      "developerInstructions",
      "dynamicTools",
    ],
    ThreadResumeParams: [
      "threadId",
      "cwd",
      "model",
      "approvalPolicy",
      "sandbox",
      "excludeTurns",
    ],
    ThreadStartResponse: ["thread", "model"],
    Thread: ["id"],
    TurnStartParams: [
      "threadId",
      "input",
      "model",
      "effort",
      "approvalPolicy",
      "sandboxPolicy",
      "outputSchema",
    ],
    TurnInterruptParams: ["threadId", "turnId"],
    Turn: ["id", "status", "error", "items", "durationMs"],
    TurnCompletedNotification: ["threadId", "turn"],
    ItemStartedNotification: ["threadId", "turnId", "item"],
    ItemCompletedNotification: ["threadId", "turnId", "item"],
    ThreadTokenUsageUpdatedNotification: ["threadId", "turnId", "tokenUsage"],
    ThreadTokenUsage: ["total", "last"],
    TokenUsageBreakdown: [
      "totalTokens",
      "inputTokens",
      "cachedInputTokens",
      "cacheWriteInputTokens",
      "outputTokens",
      "reasoningOutputTokens",
    ],
    ErrorNotification: ["threadId", "turnId", "willRetry", "error"],
    TurnError: ["message", "codexErrorInfo"],
    CommandExecutionRequestApprovalParams: [
      "threadId",
      "turnId",
      "itemId",
      "command",
      "cwd",
      "commandActions",
      "reason",
    ],
    CommandExecutionRequestApprovalResponse: ["decision"],
    FileChangeRequestApprovalParams: ["threadId", "turnId", "itemId"],
    FileChangeRequestApprovalResponse: ["decision"],
    DynamicToolCallParams: [
      "threadId",
      "turnId",
      "callId",
      "tool",
      "arguments",
    ],
    DynamicToolCallResponse: ["contentItems", "success"],
    DynamicToolSpec: ["type", "name", "description", "inputSchema"],
  },
} as const;
