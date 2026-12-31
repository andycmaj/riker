// The owner talking to the Assistant from Slack: one conversation only they
// are in (their self-DM, or a private channel with nobody else) is read on a
// clock. Each new line of theirs goes to Home as if typed there, and the
// Assistant's answer is posted back in that message's thread.
//
// The conversation is the trust boundary: Riker refuses one with anyone else
// in it, and inside it hears only the owner's own plain messages, never a
// bot's, an app's, a join notice or its own answers. What it hears is the
// owner talking to the Assistant, with the Assistant's limits, nothing more.

import { readFileSync } from "node:fs";
import * as Data from "effect/Data";
import { CMD, LEGACY, refNumber, SELF } from "@riker/core/brand";
import type { ConfigSource } from "@riker/core/config";
import { remoteConfig } from "./config";
import {
  answerKind,
  bindToThread,
  CONFIRM_MINUTES,
  pendingConfirms,
  SLACK_AUTHOR,
  takeForThread,
  type Pending,
} from "./confirm";
import { inTmux } from "@riker/core/driver";
import { EdgeKind } from "@riker/core/edges";
import { lastAssistantText } from "@riker/core/hooks";
import { errorMessage, type Logger } from "@riker/core/log";
import { prsByTask } from "@riker/core/pr";
import { type Store, taskRef } from "@riker/core/store";
import {
  AgentState,
  Kind,
  PrChecks,
  PrState,
  TaskStatus,
  TurnRole,
  TurnStatus,
  type TaskRow,
  type TurnRow,
} from "@riker/core/types";

export interface RemoteMessage {
  ts: string;
  // The parent's ts when this is a thread reply.
  threadTs?: string;
  // The author's user id; empty when the reader could not say.
  user: string;
  // A bot or an app wrote it.
  bot: boolean;
  // Slack's subtype: a join, an edit, a file share. Plain messages have none.
  subtype?: string;
  text: string;
}

export interface RemoteRead {
  // The conversation read: the configured one, or the self-DM found.
  channel: string;
  // The owner's user id.
  me: string;
  // Who is in the conversation (a self-DM has only the owner).
  members: string[];
  messages: RemoteMessage[];
}

export interface RemoteQuery {
  channel?: string;
  // Unix seconds: only messages newer than this.
  since: string;
  // Thread parents whose new replies are wanted.
  threads: string[];
}

// How Riker reads and posts that one conversation: the Web API with a token,
// or Claude with a Slack MCP.
export interface RemoteLink {
  readonly kind: "token" | "claude-mcp";
  read(query: RemoteQuery): Promise<RemoteRead>;
  // In a thread, or top-level without threadTs; broadcast also shows a
  // thread reply in the conversation, where the link can. Returns the
  // posted message's ts when the link knows it.
  post(
    channel: string,
    threadTs: string | undefined,
    text: string,
    broadcast?: boolean,
  ): Promise<string | null>;
  stop(): void;
}

// Every answer starts with this, so a reader that sees the owner's own name
// on Riker's posts (both links post as the owner) can tell them apart.
export const REPLY_MARK = `[${CMD}]`;
// What aug marked its posts with before the rename: still not the owner's.
const LEGACY_MARK = `[${LEGACY.cmd}]`;

// Slack answers stay short: past this the rest is in Riker.
const REPLY_CHARS = 3500;

// A thread stays live for replies this long after its last line.
const THREAD_HOURS = 24;
const MAX_THREADS = 10;

// An owner line with no answer after this is given up on, with a note.
const ANSWER_MINUTES = 60;

const STATE_KEY = "slack.remote";

interface Waiting {
  // The owner's turn in the task it was said to.
  turnId: number;
  channel: string;
  threadTs: string;
  at: string;
  // The task the line went to; Home when unset.
  taskId?: number;
}

// A post that must go out: a confirmation's result, a notification.
interface Outgoing {
  threadTs?: string;
  text: string;
  // The task a post is about: replies in its thread go to that task.
  about?: string;
  // A notification's task: it goes in that task's thread once it has one.
  task?: number;
}

// What the last look saw of a task: its agent state, the feedback waiting
// on its PR ("" for none) and its PRs whose checks fail. A look from before
// PRs were watched has no f, and says nothing about them this once.
interface Seen {
  a: string;
  f?: string;
  c?: string[];
}

interface RemoteState {
  // The conversation last read, so the triage poller can leave it alone.
  channel?: string;
  since?: string;
  // thread ts -> when it last had a line (ISO)
  threads: Record<string, string>;
  waiting: Waiting[];
  // ts of what Riker posted, newest last.
  posted: string[];
  outbox: Outgoing[];
  // task id -> what the last look saw; unset until the first look.
  seen?: Record<string, Seen>;
  // thread ts -> the task ref a notification was about.
  about: Record<string, string>;
  // task id -> the ts of its thread, where its notifications go.
  taskThreads: Record<string, string>;
}

function loadState(store: Store, log?: Logger): RemoteState {
  try {
    const raw = store.kvGet(STATE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<RemoteState>;
      return {
        channel: parsed.channel,
        since: parsed.since,
        threads: parsed.threads ?? {},
        waiting: parsed.waiting ?? [],
        posted: parsed.posted ?? [],
        outbox: parsed.outbox ?? [],
        seen: parsed.seen && seenOf(parsed.seen),
        about: parsed.about ?? {},
        taskThreads: parsed.taskThreads ?? {},
      };
    }
  } catch (err) {
    log?.warn("state unreadable, starting fresh", { err: errorMessage(err) });
  }
  return {
    threads: {},
    waiting: [],
    posted: [],
    outbox: [],
    about: {},
    taskThreads: {},
  };
}

// A look kept before PRs were watched holds each task's agent state alone.
function seenOf(raw: Record<string, string | Seen>): Record<string, Seen> {
  return Object.fromEntries(
    Object.entries(raw).map(([id, v]) => [
      id,
      typeof v === "string" ? { a: v } : v,
    ]),
  );
}

function saveState(store: Store, state: RemoteState): void {
  store.kvSet(STATE_KEY, JSON.stringify(state));
}

// The conversation the triage poller must skip: Riker's own talk with the owner.
export function remoteChannel(
  store: Store,
  config: ConfigSource,
): string | undefined {
  const c = remoteConfig.of(config.get());
  if (!c.enabled) {
    return undefined;
  }
  return c.channel ?? loadState(store).channel;
}

const nowMs = () => Date.now();
const nowIso = () => new Date(nowMs()).toISOString();
const nowSeconds = () => (nowMs() / 1000).toFixed(6);
const newer = (a: string, b: string) => Number(a) > Number(b);

// The remote refuses a conversation that is not the owner's alone: someone
// else could type a move into it.
export class RemoteNotPrivate extends Data.TaggedError("RemoteNotPrivate")<{
  readonly detail: string;
}> {
  override get message(): string {
    return this.detail;
  }
}

// Why the conversation is not the owner's alone, or null when it is.
export function notPrivate(read: RemoteRead): string | null {
  if (!read.me) {
    return "could not tell who you are";
  }
  const others = read.members.filter((m) => m && m !== read.me);
  if (others.length) {
    return `${read.channel} has ${others.length} other member${others.length === 1 ? "" : "s"}: use your self-DM or a private channel with only you in it`;
  }
  return null;
}

// Mark-stripped: leading emoji shortcodes, Markdown and spaces.
function startsWithMark(text: string): boolean {
  const bare = text.replace(/^(\s|[*_~`>]|:[a-z0-9_+-]+:)+/i, "");
  return bare.startsWith(REPLY_MARK) || bare.startsWith(LEGACY_MARK);
}

// Why Riker does not hear this message, or null when it is the owner's.
export function skipReason(
  msg: RemoteMessage,
  me: string,
  posted: Set<string>,
): string | null {
  if (posted.has(msg.ts)) {
    return "riker posted it";
  }
  if (msg.bot) {
    return "a bot or app wrote it";
  }
  if (msg.subtype && msg.subtype !== "thread_broadcast") {
    return `subtype ${msg.subtype}`;
  }
  if (msg.user !== me) {
    return "not the owner";
  }
  if (!msg.text.trim()) {
    return "empty";
  }
  if (startsWithMark(msg.text)) {
    return "Riker's answer";
  }
  return null;
}

// The answer as Slack shows it: its mrkdwn has *bold* and no headings.
export function toSlack(text: string): string {
  const body = text
    .trim()
    .replace(/\*\*(.+?)\*\*/g, "*$1*")
    .replace(/^#{1,6}\s+(.+)$/gm, "*$1*");
  const clipped =
    body.length > REPLY_CHARS
      ? `${body.slice(0, REPLY_CHARS).trimEnd()}\n… (the rest is in Riker's Home)`
      : body;
  return `${REPLY_MARK} ${clipped || "(no answer)"}`;
}

export interface RemoteDeps {
  link: RemoteLink;
  config: ConfigSource;
  store: Store;
  // The plugin's logger, from its layer; none logs nothing.
  log?: Logger;
  // The desk's say: the line goes to Home as the owner's.
  say: (taskId: number, text: string, author: string) => Promise<boolean>;
  // Runs a chat task's agent for a line no turn read: one the pool's
  // follow-up turn lost, since that lives in memory and a restart drops it.
  wake: (taskId: number) => void;
  // Makes a move the owner said yes to in Slack.
  runMove: (
    verb: string,
    args: Record<string, string>,
  ) => Promise<{ ok: boolean; result: string }>;
}

export interface TickResult {
  heard: number;
  answered: number;
  channel: string;
}

// The line under an answer that asked for a held move.
export function askYes(holds: Pending[]): string {
  const what = holds.map((h) => h.says);
  return what.length === 1
    ? `Reply *yes* in this thread to ${what[0]}. It lapses in ${CONFIRM_MINUTES} minutes.`
    : `Reply *yes* in this thread to all of these (lapses in ${CONFIRM_MINUTES} minutes):\n${what.map((w) => `• ${w}`).join("\n")}`;
}

// Notifications the owner turned on: a task's agent finished, or waits on
// them; a review waits on its PR, or its PR's checks fail.
export type NotifyWhen = "finished" | "waiting" | "feedback" | "checks";

// The notification for a task whose agent just moved to `state`, or null
// when this change is not one the owner asked to hear about. Finished means
// a coding agent's work, or work an agent closed: a chat task is ready after
// every turn, which is no news when the owner is the one talking to it.
export function notification(
  task: TaskRow,
  state: string,
  when: readonly NotifyWhen[],
): string | null {
  const ref = taskRef(task.id);
  const agentClosed =
    task.status === TaskStatus.done && task.closed_by === "agent";
  if (task.status !== TaskStatus.open && !agentClosed) {
    return null;
  }
  if (state === AgentState.waiting && when.includes("waiting")) {
    const says = (task.agent_says ?? "").trim().slice(0, 500);
    return `${REPLY_MARK} ${ref} is waiting for you: ${task.title}${says ? `\n> ${says.replace(/\n/g, "\n> ")}` : ""}`;
  }
  if (
    state === AgentState.ready &&
    when.includes("finished") &&
    (task.kind === Kind.coding || agentClosed)
  ) {
    return `${REPLY_MARK} ${ref} finished${agentClosed ? " and closed itself" : ""}: ${task.title}`;
  }
  return null;
}

// Each task's PR news as a look sees it: the feedback waiting on the PRs it
// works on, and those still open whose checks fail.
export interface PrSignals {
  feedback: Map<number, string>;
  failing: Map<number, string[]>;
}

export function prSignals(store: Store): PrSignals {
  const failing = new Map<number, string[]>();
  for (const e of store.taskPrEdges()) {
    const s = e.status;
    if (
      e.kind !== EdgeKind.worksOn ||
      !s ||
      (s.state !== PrState.open && s.state !== PrState.draft) ||
      s.checks !== PrChecks.fail
    ) {
      continue;
    }
    const label = `${s.repo.split("/").pop()}#${s.number}`;
    const seen = failing.get(e.task_id) ?? [];
    if (!seen.includes(label)) {
      failing.set(e.task_id, [...seen, label]);
    }
  }
  return { feedback: prsByTask(store).feedback, failing };
}

// The notifications for what changed on an open task's PRs since the last
// look: new feedback, or a PR whose checks began to fail.
export function prNotifications(
  task: TaskRow,
  before: Seen,
  now: Seen,
  when: readonly NotifyWhen[],
): string[] {
  if (task.status !== TaskStatus.open || before.f === undefined) {
    return [];
  }
  const ref = taskRef(task.id);
  const out: string[] = [];
  if (when.includes("feedback") && now.f && now.f !== before.f) {
    out.push(
      `${REPLY_MARK} ${ref} has feedback on its PR (${now.f}): ${task.title}`,
    );
  }
  const newly = (now.c ?? []).filter((pr) => !(before.c ?? []).includes(pr));
  if (when.includes("checks") && newly.length) {
    out.push(
      `${REPLY_MARK} ${ref} checks failing on ${newly.join(", ")}: ${task.title}`,
    );
  }
  return out;
}

export class Remote {
  private busy = false;

  constructor(private deps: RemoteDeps) {}

  get kind(): RemoteLink["kind"] {
    return this.deps.link.kind;
  }

  // One look: hear what is new, post what is owed (confirmation results,
  // answers, notifications). Throws when Slack cannot be reached or the
  // conversation is not the owner's alone; nothing is lost, the next tick
  // tries again.
  async tick(): Promise<TickResult | null> {
    if (this.busy) {
      return null;
    }
    this.busy = true;
    try {
      const state = loadState(this.deps.store, this.deps.log);
      // The first look starts now: an old "yes" never runs anything.
      if (!state.since) {
        state.since = nowSeconds();
        saveState(this.deps.store, state);
      }
      const read = await this.deps.link.read({
        channel:
          remoteConfig.of(this.deps.config.get()).channel ?? state.channel,
        since: state.since,
        threads: this.liveThreads(state),
      });
      const refused = notPrivate(read);
      if (refused) {
        throw new RemoteNotPrivate({ detail: refused });
      }
      state.channel = read.channel;
      const heard = await this.hear(state, read);
      saveState(this.deps.store, state);
      this.notice(state);
      saveState(this.deps.store, state);
      await this.flush(state);
      const answered = await this.answer(state);
      return { heard, answered, channel: read.channel };
    } finally {
      this.busy = false;
    }
  }

  private liveThreads(state: RemoteState): string[] {
    const cutoff = nowMs() - THREAD_HOURS * 3600_000;
    for (const [ts, at] of Object.entries(state.threads)) {
      if (Date.parse(at) < cutoff) {
        delete state.threads[ts];
        delete state.about[ts];
      }
    }
    // A task keeps its thread while it is open: its next notification
    // brings the thread back to life.
    for (const [id, ts] of Object.entries(state.taskThreads)) {
      const task = this.deps.store.getTask(Number(id));
      if (!state.threads[ts] && task?.status !== TaskStatus.open) {
        delete state.taskThreads[id];
      }
    }
    return Object.entries(state.threads)
      .sort((a, b) => b[1].localeCompare(a[1]))
      .slice(0, MAX_THREADS)
      .map(([ts]) => ts);
  }

  private async hear(state: RemoteState, read: RemoteRead): Promise<number> {
    const posted = new Set(state.posted);
    const seen = new Set<string>();
    const fresh = read.messages
      .filter((m) => newer(m.ts, state.since ?? "0"))
      .sort((a, b) => Number(a.ts) - Number(b.ts));
    const home = this.deps.store.homeTask();
    let heard = 0;
    for (const msg of fresh) {
      if (seen.has(msg.ts)) {
        continue;
      }
      seen.add(msg.ts);
      const skip = skipReason(msg, read.me, posted);
      // Only the ts and why: message text never reaches the log.
      if (skip) {
        this.deps.log?.debug("skipped", { ts: msg.ts, why: skip });
        continue;
      }
      const threadTs =
        msg.threadTs && msg.threadTs !== msg.ts ? msg.threadTs : msg.ts;
      const text = msg.text.trim();
      state.threads[threadTs] = nowIso();
      if (await this.confirm(state, msg, threadTs, text)) {
        heard++;
        continue;
      }
      const about = state.about[threadTs];
      const task = about ? this.talkingTask(about) : null;
      if (task) {
        await this.tellTask(state, task, read.channel, threadTs, text);
        heard++;
        this.deps.log?.info("heard", {
          ts: msg.ts,
          thread: threadTs,
          task: task.id,
        });
        continue;
      }
      await this.deps.say(
        home.id,
        about && !text.includes(about) ? `(About ${about}) ${text}` : text,
        SLACK_AUTHOR,
      );
      const turn = this.deps.store
        .turnsForTask(home.id)
        .findLast((t) => t.role === TurnRole.you && t.author === SLACK_AUTHOR);
      if (turn) {
        state.waiting.push({
          turnId: turn.id,
          channel: read.channel,
          threadTs,
          at: nowIso(),
        });
      }
      heard++;
      this.deps.log?.info("heard", {
        ts: msg.ts,
        thread: threadTs,
        turn: turn?.id,
      });
    }
    for (const msg of fresh) {
      if (newer(msg.ts, state.since ?? "0")) {
        state.since = msg.ts;
      }
    }
    return heard;
  }

  // The task a thread is about, when a line there goes to its own agent:
  // one still open that has one. Any other goes to Home, naming it.
  private talkingTask(ref: string): TaskRow | null {
    const id = refNumber(ref);
    const task = id === null ? null : this.deps.store.getTask(id);
    if (
      !task ||
      task.status !== TaskStatus.open ||
      task.kind === Kind.system ||
      task.kind === Kind.home
    ) {
      return null;
    }
    return task;
  }

  // The owner's line in a task's thread, said to its agent as theirs. A
  // coding agent with no window keeps it for its next start.
  private async tellTask(
    state: RemoteState,
    task: TaskRow,
    channel: string,
    threadTs: string,
    text: string,
  ): Promise<void> {
    // Before the line goes: the agent's answer is what it says after.
    const at = nowIso();
    const told = await this.deps.say(task.id, text, SLACK_AUTHOR);
    const ref = taskRef(task.id);
    if (!told) {
      state.outbox.push({
        threadTs,
        text: `${REPLY_MARK} ${ref}'s agent is not running: your line waits in its chat until it starts.`,
      });
      return;
    }
    const turn = this.deps.store
      .turnsForTask(task.id)
      .findLast((t) => t.role === TurnRole.you && t.author === SLACK_AUTHOR);
    if (turn) {
      state.waiting.push({
        turnId: turn.id,
        channel,
        threadTs,
        at,
        taskId: task.id,
      });
    }
  }

  // An owner line that answers held moves. Yes runs them, no drops them;
  // both are the whole line, and the Assistant never hears it. Anything
  // else drops them too, and goes on to the Assistant. A top-level yes
  // counts when exactly one hold waits, since a phone makes threads easy
  // to miss. True when the line was only an answer.
  private async confirm(
    state: RemoteState,
    msg: RemoteMessage,
    threadTs: string,
    text: string,
  ): Promise<boolean> {
    const kind = answerKind(text);
    let holds = takeForThread(this.deps.store, threadTs);
    if (!holds.length && kind !== "other" && threadTs === msg.ts) {
      const bound = pendingConfirms(this.deps.store).filter((p) => p.threadTs);
      if (bound.length === 1 && bound[0]?.threadTs) {
        holds = takeForThread(this.deps.store, bound[0].threadTs);
      }
    }
    if (!holds.length) {
      return false;
    }
    const home = this.deps.store.homeTask();
    const replyIn = holds[0]?.threadTs ?? threadTs;
    if (kind === "yes") {
      const lines: string[] = [];
      for (const h of holds) {
        const outcome = await this.deps.runMove(h.verb, h.args);
        lines.push(
          outcome.ok
            ? outcome.result
            : `could not ${h.says}: ${outcome.result}`,
        );
        this.deps.store.addTurn({
          taskId: home.id,
          role: TurnRole.trigger,
          author: SELF,
          body: `In Slack the owner said yes to ${h.says}: ${outcome.result}`,
        });
      }
      state.outbox.push({
        threadTs: replyIn,
        text: `${REPLY_MARK} ${lines.join("\n")}`,
      });
      this.deps.log?.info("confirmed", {
        moves: holds.map((h) => h.verb).join(","),
      });
      return true;
    }
    const says = holds.map((h) => h.says).join("; ");
    this.deps.store.addTurn({
      taskId: home.id,
      role: TurnRole.trigger,
      author: SELF,
      body: `In Slack the owner did not say yes, so nothing was done: ${says}`,
    });
    if (kind === "no") {
      state.outbox.push({
        threadTs: replyIn,
        text: `${REPLY_MARK} Left as is: ${says}.`,
      });
      return true;
    }
    return false;
  }

  // What changed on each task since the last look and is news the owner
  // asked for, each posted in its task's thread. The first look only takes
  // stock.
  private notice(state: RemoteState): void {
    const when = remoteConfig.of(this.deps.config.get()).notify;
    if (!when.length) {
      state.seen = undefined;
      return;
    }
    const tasks = this.deps.store.listTasks();
    const prs =
      when.includes("feedback") || when.includes("checks")
        ? prSignals(this.deps.store)
        : null;
    const before = state.seen;
    const now: Record<string, Seen> = Object.fromEntries(
      tasks.map((t) => [
        String(t.id),
        prs
          ? {
              a: t.agent_state,
              f: prs.feedback.get(t.id) ?? "",
              c: prs.failing.get(t.id) ?? [],
            }
          : { a: t.agent_state },
      ]),
    );
    state.seen = now;
    if (!before) {
      return;
    }
    // A task the owner is talking to from its thread: its answer there says
    // what its agent did.
    const talking = new Set(state.waiting.map((w) => w.taskId));
    for (const task of tasks) {
      const was = before[String(task.id)];
      const is = now[String(task.id)];
      const texts: string[] = [];
      if (was?.a !== task.agent_state && !talking.has(task.id)) {
        const text = notification(task, task.agent_state, when);
        if (text) {
          texts.push(text);
        }
      }
      if (is) {
        texts.push(
          ...prNotifications(task, was ?? { a: "", f: "", c: [] }, is, when),
        );
      }
      for (const text of texts) {
        state.outbox.push({ text, about: taskRef(task.id), task: task.id });
      }
    }
  }

  private async flush(state: RemoteState): Promise<void> {
    if (!state.channel) {
      return;
    }
    while (state.outbox.length) {
      const next = state.outbox[0];
      if (!next) {
        break;
      }
      const own =
        next.task === undefined
          ? undefined
          : state.taskThreads[String(next.task)];
      const threadTs = next.threadTs ?? own;
      // A failed post throws with it still first: the next tick posts it.
      const ts = await this.deps.link.post(
        state.channel,
        threadTs,
        next.text,
        !next.threadTs && own !== undefined,
      );
      if (ts) {
        state.posted = [...state.posted, ts].slice(-50);
        if (next.about) {
          const thread = threadTs ?? ts;
          state.about[thread] = next.about;
          state.threads[thread] = nowIso();
          if (next.task !== undefined && !own) {
            state.taskThreads[String(next.task)] = ts;
          }
        }
      }
      state.outbox.shift();
      saveState(this.deps.store, state);
    }
  }

  // Each waiting line's answer, once there is one: in Home or a chat task
  // the first finished agent turn after it, from a coding agent what it
  // said when a turn after the line ended. Two lines in one thread answered
  // by one turn get one post.
  private async answer(state: RemoteState): Promise<number> {
    if (!state.waiting.length) {
      return 0;
    }
    const store = this.deps.store;
    const homeId = store.homeTask().id;
    const turnsOf = new Map<number, TurnRow[]>();
    const agentTurns = (taskId: number): TurnRow[] => {
      const known = turnsOf.get(taskId);
      if (known) {
        return known;
      }
      const turns = store
        .turnsForTask(taskId)
        .filter((t) => t.role === TurnRole.agent);
      turnsOf.set(taskId, turns);
      return turns;
    };
    // The pool runs one more turn for a line heard mid-turn; this answers
    // one whose turn a restart cut, as the waiting lines outlive it.
    for (const id of new Set(state.waiting.map((w) => w.taskId ?? homeId))) {
      const task = store.getTask(id);
      if (!task || inTmux(store, task)) {
        continue;
      }
      const turns = agentTurns(id);
      const idle = !turns.some((t) => t.status === TurnStatus.running);
      const unheard = state.waiting.some(
        (w) =>
          (w.taskId ?? homeId) === id && !turns.some((t) => t.id > w.turnId),
      );
      if (idle && unheard) {
        this.deps.wake(id);
      }
    }
    let answered = 0;
    const done = new Set<string>();
    for (const w of state.waiting) {
      const taskId = w.taskId ?? homeId;
      const task = store.getTask(taskId);
      const stale = nowMs() - Date.parse(w.at) > ANSWER_MINUTES * 60_000;
      const reply =
        task && taskId !== homeId && inTmux(store, task)
          ? this.codingReply(task, w, stale)
          : this.chatReply(agentTurns(taskId), w, stale, taskId, homeId);
      if (!reply) {
        continue;
      }
      const key = `${w.threadTs}:${reply.key}`;
      if (!done.has(key)) {
        // A failed post throws with w still waiting: the next tick posts it.
        const ts = await this.deps.link.post(w.channel, w.threadTs, reply.text);
        if (ts) {
          state.posted = [...state.posted, ts].slice(-50);
        }
        state.threads[w.threadTs] = nowIso();
        done.add(key);
        answered++;
        this.deps.log?.info("answered", {
          thread: w.threadTs,
          task: taskId,
          answer: reply.key,
        });
      }
      state.waiting = state.waiting.filter((x) => x !== w);
      saveState(store, state);
    }
    return answered;
  }

  private chatReply(
    turns: TurnRow[],
    w: Waiting,
    stale: boolean,
    taskId: number,
    homeId: number,
  ): { key: string; text: string } | null {
    const turn = turns.find((t) => t.id > w.turnId);
    if (turn?.status === TurnStatus.running || (!turn && !stale)) {
      return null;
    }
    if (!turn) {
      const who =
        taskId === homeId ? "the Assistant" : `${taskRef(taskId)}'s agent`;
      return {
        key: "none",
        text: `${REPLY_MARK} No answer: ${who} did not run. Try again, or look in riker.`,
      };
    }
    let text = toSlack(answerText(turn));
    if (taskId === homeId) {
      bindToThread(this.deps.store, turn.id, w.threadTs);
      const holds = pendingConfirms(this.deps.store).filter(
        (p) => p.threadTs === w.threadTs,
      );
      if (holds.length) {
        text = `${text}\n\n${askYes(holds)}`;
      }
    }
    return { key: String(turn.id), text };
  }

  // A coding agent has answered once a hook fired after the line and its
  // turn is over (it rests, asks, finished or ended).
  private codingReply(
    task: TaskRow,
    w: Waiting,
    stale: boolean,
  ): { key: string; text: string } | null {
    const session = this.deps.store.latestSession(task.id);
    const busy =
      task.agent_state === AgentState.working ||
      task.agent_state === AgentState.queued;
    if (session && !busy && session.last_event_at > w.at) {
      const said = lastWords(session.transcript_path) ?? task.agent_says;
      return {
        key: `${session.id}@${session.last_event_at}`,
        text: said
          ? toSlack(said)
          : `${REPLY_MARK} ${taskRef(task.id)}'s agent stopped without a word: look in riker.`,
      };
    }
    if (!stale) {
      return null;
    }
    return {
      key: "none",
      text: `${REPLY_MARK} No answer from ${taskRef(task.id)}'s agent after ${ANSWER_MINUTES} minutes: look in riker.`,
    };
  }

  stop(): void {
    this.deps.link.stop();
  }
}

// The last thing a coding agent said, from its transcript.
function lastWords(path: string | null): string | null {
  if (!path) {
    return null;
  }
  try {
    return lastAssistantText(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function answerText(turn: TurnRow): string {
  if (turn.status === TurnStatus.failed) {
    return `That did not work: ${turn.body}`;
  }
  return turn.body || turn.did || "";
}
