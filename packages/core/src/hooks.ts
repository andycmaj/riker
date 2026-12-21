// State for a coding agent running interactively in an embedded terminal.
// Claude Code fires hooks (configured per session with --settings) that run
// `riker-tools hook <event>`; each one lands here and moves the session and its
// task through the agent states. A turn runs from the prompt to Stop: idle
// after it, unless it ended on a question (waiting on you).

import { readFileSync, statSync } from "node:fs";
import { describeStep } from "./brain";
import {
  checkBackground,
  realBackgroundSource,
  type BackgroundSource,
} from "./background";
import type { TurnAnswer } from "./agents";
import { Drafts } from "./outbound";
import {
  conversationSwitched,
  EndReason,
  sessionActivity,
  sessionEnded,
  turnEnded,
  workFinished,
  type AgentRef,
} from "./lifecycle";
import type { RikerConfig } from "./config";
import {
  digestFromDone,
  storySwitch,
  transcriptSize,
  type DigestArgs,
} from "./digests";
import { readSlice } from "./digest-watcher";
import { YOURS_TO_CLOSE } from "./next-step";
import { storyFromDigest } from "./story";
import { EdgeKind } from "./edges";
import {
  foundDocuments,
  MADE_TOOLS,
  madeLink,
  madePrs,
  type FoundOptions,
  type MadeLink,
  type MadeOptions,
} from "./made";
import { now } from "./db";
import { linkPr } from "./feedback";
import { paths } from "./paths";
import { type Store, taskRef } from "./store";
import { AgentState, SessionKind, TurnRole } from "./types";

export interface HookPayload {
  session_id?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  message?: string;
  // SessionEnd says why it ended, SessionStart how it began.
  reason?: string;
  source?: string;
  // UserPromptSubmit carries what was typed; every event carries the cwd.
  prompt?: string;
  cwd?: string;
  // PostToolUse carries what the tool gave back.
  tool_response?: unknown;
  // Notification says what kind it is (permission_prompt, idle_prompt).
  notification_type?: string;
  // Stop carries the transcript, and newer claudes its last message too.
  transcript_path?: string;
  last_assistant_message?: string;
}

export type HookEnv = AgentRef;

// The session a pane's hooks and tools act on. A riker-launched pane keeps
// the id it started with in env, but /clear and /resume move claude to
// another session id in the same pane: the id claude names when Riker knows
// it for this task (a late SessionEnd from a killed pane names its own),
// else the task's live session, else the one in env.
export function paneSession(
  store: Store,
  taskId: number,
  launchId: string,
  claudeId?: string,
): string {
  if (claudeId && store.getSession(claudeId)?.task_id === taskId) {
    return claudeId;
  }
  return liveSession(store, taskId) ?? launchId;
}

function liveSession(store: Store, taskId: number): string | null {
  const latest = store.latestSession(taskId);
  return latest?.kind === SessionKind.tmux && !latest.ended_at
    ? latest.id
    : null;
}

// SessionEnd's reasons when claude keeps running and moves the pane to
// another conversation; the SessionStart that follows names it.
const SWITCHES = new Set(["clear", "resume"]);

export function handleHook(
  store: Store,
  event: string,
  payload: HookPayload,
  env: HookEnv,
  background: () => BackgroundSource = realBackgroundSource,
): void {
  switch (event) {
    case "prompt":
      sessionActivity(store, env, AgentState.working, null);
      return;
    case "tool": {
      const step = describeStep(
        payload.tool_name ?? "tool",
        payload.tool_input,
      );
      if (payload.tool_name === "AskUserQuestion") {
        sessionActivity(
          store,
          env,
          AgentState.waiting,
          "asked you something",
          step,
        );
      } else {
        sessionActivity(store, env, AgentState.working, null, step);
      }
      return;
    }
    case "notification": {
      // Claude's "waiting for your input" after a quiet minute: the turn
      // ended already, and Stop said whether it asked anything.
      if (isIdleNotice(payload)) {
        return;
      }
      const text = payload.message ?? "needs you";
      const approval = /permission|approve|allow/i.test(text);
      sessionActivity(
        store,
        env,
        AgentState.waiting,
        approval ? `needs your approval: ${text}` : text,
      );
      return;
    }
    case "stop":
      keepTranscript(store, env, payload);
      countCommits(store, env);
      linkFoundDocuments(store, env);
      turnEnded(store, env, endedAsking(lastMessage(payload)));
      // A turn that left a build or a watcher running will wake on its own:
      // say so now, not at the next reconcile.
      try {
        checkBackground(store, background(), [env.sessionId]);
      } catch {
        // the reconcile clock checks again
      }
      return;
    case "start": {
      // Only a running claude starts a session, so it moves from the one
      // live in its pane, which /resume may name as the session to go to.
      const to = payload.session_id;
      const from = liveSession(store, env.taskId) ?? env.sessionId;
      if (!to || to === from) {
        return;
      }
      if (
        conversationSwitched(store, { taskId: env.taskId, sessionId: from }, to)
      ) {
        keepTranscript(store, { ...env, sessionId: to }, payload);
      }
      return;
    }
    case "end":
      keepTranscript(store, env, payload);
      linkFoundDocuments(store, env);
      if (SWITCHES.has(payload.reason ?? "")) {
        return;
      }
      sessionEnded(store, env, endReason(payload.reason));
      return;
    case "made":
      linkArtifact(store, payload, env);
      return;
  }
}

// Where claude keeps the session's transcript, for the watcher that writes
// up a session which ended without `done` (core/digest-watcher.ts).
function keepTranscript(
  store: Store,
  env: HookEnv,
  payload: HookPayload,
): void {
  const path = payload.transcript_path;
  if (!path) {
    return;
  }
  if (store.getSession(env.sessionId)?.transcript_path === path) {
    return;
  }
  store.updateSession(env.sessionId, { transcript_path: path });
}

// `commits_read_to` when done came before any Stop said where the
// transcript is: the next Stop counts from the transcript's end.
const READ_FROM_END = -1;

// The commits its transcript shows since the last write-up, counted from
// where the last Stop read to. A write-up past that point (the watcher's,
// on a session resumed after it) starts the count again.
function countCommits(store: Store, env: HookEnv): void {
  const session = store.getSession(env.sessionId);
  const path = session?.transcript_path;
  if (!session || !path) {
    return;
  }
  if (session.commits_read_to === READ_FROM_END) {
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return;
    }
    store.updateSession(session.id, { commits_read_to: size });
    return;
  }
  const written = Math.max(
    0,
    ...store.digestsForSession(session.id).map((d) => d.covers_to ?? 0),
  );
  const readTo = session.commits_read_to ?? 0;
  const from = Math.max(readTo, written);
  const slice = readSlice(path, from);
  if (!slice) {
    return;
  }
  const before = written > readTo ? 0 : session.unwritten_commits;
  store.updateSession(session.id, {
    unwritten_commits: before + slice.commits,
    commits_read_to: slice.end,
  });
}

function isIdleNotice(payload: HookPayload): boolean {
  if (payload.notification_type) {
    return payload.notification_type === "idle_prompt";
  }
  return /waiting for your input/i.test(payload.message ?? "");
}

// SessionEnd's reason when claude ends: "logout", "prompt_input_exit",
// "other" (its pane was killed).
function endReason(reason: string | undefined): string {
  return reason === "other" || !reason ? EndReason.window : EndReason.exited;
}

// The question a turn ended on, if it ended on one: its last line, when
// that line asks. A turn that ends with a statement left nothing to answer.
export function endedAsking(message: string | null): string | null {
  if (!message) {
    return null;
  }
  const lines = message
    .split("\n")
    .map((l) => l.replace(/[*_`\s]+$/g, "").trim())
    .filter(Boolean);
  const last = lines.at(-1) ?? "";
  if (!last.endsWith("?")) {
    return null;
  }
  return last.length > 200 ? `${last.slice(0, 199)}…` : last;
}

// The turn's last words: from the payload when claude sends them, else the
// last assistant text in its transcript.
function lastMessage(payload: HookPayload): string | null {
  if (typeof payload.last_assistant_message === "string") {
    return payload.last_assistant_message;
  }
  if (!payload.transcript_path) {
    return null;
  }
  try {
    return lastAssistantText(readFileSync(payload.transcript_path, "utf8"));
  } catch {
    return null;
  }
}

export function lastAssistantText(jsonl: string): string | null {
  const lines = jsonl.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"assistant"')) {
      continue;
    }
    let entry: { type?: string; message?: { content?: unknown } };
    try {
      entry = JSON.parse(lines[i]) as typeof entry;
    } catch {
      continue;
    }
    if (entry.type !== "assistant") {
      continue;
    }
    const content = entry.message?.content;
    if (typeof content === "string") {
      return content;
    }
    if (!Array.isArray(content)) {
      continue;
    }
    const text = content
      .filter(
        (c): c is { type: "text"; text: string } =>
          typeof c === "object" &&
          c !== null &&
          (c as { type?: unknown }).type === "text" &&
          typeof (c as { text?: unknown }).text === "string",
      )
      .map((c) => c.text)
      .join("\n");
    if (text.trim()) {
      return text;
    }
  }
  return null;
}

// The calls that may make something the owner should reach from the task
// fire "made": files written (core/made.ts says which are documents), Claude
// artifacts and docs, and connector pages, canvases and drafts.
export const ARTIFACT_TOOLS = MADE_TOOLS;

// The artifact or document a call made, and what to call it.
export function artifactLink(
  payload: HookPayload,
  opts?: MadeOptions,
): MadeLink | null {
  return madeLink(payload, opts);
}

function linkArtifact(store: Store, payload: HookPayload, env: HookEnv): void {
  linkMadeArtifact(store, env.taskId, payload);
}

// Also called by a headless turn for each tool result (agents.ts), which has
// no PostToolUse hook, so it checks the tool itself; it passes files: false,
// since its turn keeps the files it left (What it made). A rewrite of the
// same file or a republish links nothing new and keeps whatever title the
// link already has: the agent or the owner may have named it better.
export function linkMadeArtifact(
  store: Store,
  taskId: number,
  payload: HookPayload,
  opts?: MadeOptions,
): boolean {
  const prs = madePrs(payload);
  if (prs.length) {
    // One another open task holds stays with it, as `riker-tools pr` says.
    const linked = prs.map((url) => {
      const got = linkPr(store, taskId, url, "agent");
      return !!got && "key" in got;
    });
    return linked.includes(true);
  }
  const made = madeLink(payload, opts);
  return made ? linkMade(store, taskId, made) : false;
}

function linkMade(store: Store, taskId: number, made: MadeLink): boolean {
  if (store.taskLink(taskId, made.url)) {
    return false;
  }
  store.addEdge(
    taskId,
    EdgeKind.refs,
    made.url,
    `agent ${taskRef(taskId)}`,
    made.title,
  );
  return true;
}

// Files the agent made without a Write (a screenshot, a test's log), found
// in its task's work dirs since the session's last scan. The cursor moves
// past what it linked, so a link the owner took off stays off.
export function linkFoundDocuments(
  store: Store,
  env: HookEnv,
  opts?: FoundOptions,
  scannedAt: Date = new Date(now()),
): number {
  const session = store.getSession(env.sessionId);
  const task = store.getTask(env.taskId);
  if (!session || !task) {
    return 0;
  }
  const roots = [task.worktree, paths.work(task.id)].filter(
    (r): r is string => !!r,
  );
  const since = Date.parse(session.made_scanned_at ?? session.started_at);
  let linked = 0;
  try {
    for (const made of foundDocuments(roots, since, opts)) {
      if (linkMade(store, env.taskId, made)) {
        linked++;
      }
    }
  } catch {
    // a hook never fails the agent's turn; the next Stop looks again
    return linked;
  }
  store.updateSession(session.id, {
    made_scanned_at: scannedAt.toISOString(),
  });
  return linked;
}

export interface DoneArgs {
  summary: string;
  reply?: string;
  close?: "issue" | "merge" | "approve";
  // What the session did, learned and left, for its digest
  // (core/digests.ts); kept only when the journal or the story is on, or
  // the task is a plan's step.
  digest?: Omit<DigestArgs, "summary">;
}

// The agent says it is finished. The session is written up; the task waits
// for you with its close-out when a reply is owed, otherwise it is done (and
// stays on the rail until you have read it).
export function handleDone(
  store: Store,
  env: HookEnv,
  args: DoneArgs,
  drafts: Drafts = new Drafts(),
  config?: RikerConfig,
): string {
  const task = store.getTask(env.taskId);
  if (!task) {
    return `no task ${env.taskId}`;
  }
  const session = store.getSession(env.sessionId);
  const kind: NonNullable<TurnAnswer["action"]>["kind"] =
    args.close === "issue"
      ? "close_issue"
      : args.close === "merge"
        ? "merge_pr"
        : args.close === "approve"
          ? "approve_pr"
          : "reply";
  const action = args.reply
    ? drafts.for(store, task, { kind, text: args.reply })
    : null;
  const ownerSession = session?.started_by === "owner";
  const closes =
    !action && !ownerSession && !lastIncomingNeedsReply(store, task.id);

  store.batch(() => {
    const turn = store.addTurn({
      taskId: task.id,
      role: TurnRole.agent,
      author: "coding agent",
      body: args.summary,
      sessionId: env.sessionId,
    });
    store.updateTurn(turn.id, {
      about: task.title,
      did: args.summary,
      next: action
        ? "The reply is set up below; send it when you are happy."
        : closes
          ? "Nothing left to do here."
          : ownerSession
            ? `${YOURS_TO_CLOSE} (you started this session).`
            : `${YOURS_TO_CLOSE} (a reply may be owed).`,
    });
    if (action) {
      store.setTurnAction(turn.id, action);
    }
    // Before workFinished: its `finished` event finds the digest there.
    const digest = config
      ? digestFromDone(store, config, task, session, {
          ...args.digest,
          summary: args.summary,
        })
      : null;
    if (digest && config && storySwitch(store, config, task).on) {
      storyFromDigest(store, digest);
    }
    if (session) {
      store.updateSession(session.id, {
        unwritten_commits: 0,
        commits_read_to: transcriptSize(session) ?? READ_FROM_END,
      });
    }
    workFinished(store, env, {
      summary: args.summary,
      closes,
    });
  });
  return action
    ? `${taskRef(task.id)}: finished; reply waits for the owner's Send`
    : `${taskRef(task.id)}: finished`;
}

function lastIncomingNeedsReply(store: Store, taskId: number): boolean {
  return store
    .messagesForTask(taskId)
    .some((m) => !m.from_me && m.channel !== "owner");
}
