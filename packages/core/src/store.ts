// Typed reads and writes over one database, made by whoever owns it and
// handed down: nothing reaches for a store. Every write calls `changed()` so
// this store's listeners (its TUI) re-read; writes from other processes
// surface through `dataVersion()` and `tableVersions()`.

import type { Database, SQLQueryBindings } from "bun:sqlite";
import { hasKnowledgeFts, type Table, TABLES } from "./db";
import {
  EdgeKind,
  HOLDING,
  PEOPLE_KINDS,
  type LinkKind,
  ROUTING,
  upsertSubject,
  writeMentions,
} from "./edges";
import { writeIdentities } from "./identities";
import type { ReviewMeta, ReviewNode, ReviewState } from "./reviews";
import { noteReadBy, projectRepos, taskRef } from "./rows";
import { type Clock, systemClock } from "./runner";
import {
  githubIdentity,
  githubItem,
  githubReview,
  maybePr,
  parseSubject,
  projectNode,
  subjectKey,
  SubjectType,
  taskNode,
  taskOf,
  type SubjectRef,
} from "./subjects";
import {
  ActionState,
  AgentState,
  MoveStatus,
  ProjectEventKind,
  ProjectStatus,
  STARTED_STATES,
  TaskStatus,
  TurnRole,
  TurnStatus,
  type Channel,
  type IdeaStatus,
  type SpendByDay,
  type SpendByRole,
  type SpendByTask,
  type SpendRole,
  type SpendTotal,
  type ProjectEventRow,
  TaskEventKind,
  type TaskEventRow,
  type CorrectionRow,
  type ProjectMove,
  PROJECT_MOVE,
  type DigestRow,
  type DocProposalRow,
  type StoryRow,
  type ProposalSource,
  type ProposalStatus,
  type DraftAction,
  type PlanVersionRow,
  type KnowledgeRow,
  type LinkRow,
  type IdeaRow,
  type Kind,
  type MessageRow,
  type MessageState,
  type MoveRow,
  type NoteLabel,
  type NoteRow,
  type Priority,
  type ProjectRow,
  type PrCommentRow,
  type PrStatusRow,
  type ReviewSendRow,
  SendBy,
  type SessionKind,
  type SessionRow,
  TimerKind,
  TimerState,
  type TimerRow,
  type StepDecision,
  type TaskRow,
  type TriageRunRow,
  type TriageStepRow,
  type TriageVerdict,
  type TurnRow,
  type Verdict,
} from "./types";

export { parseTaskRef, projectRepos, taskRef } from "./rows";

type Listener = () => void;

// ── tasks ────────────────────────────────────────────────────────────────

export interface NewTask {
  title: string;
  summary?: string;
  kind: Kind;
  priority?: Priority;
  repo?: string | null;
  threadKey?: string | null;
  channel: Channel;
  url?: string | null;
  triageReason?: string | null;
  createdAt?: string;
  projectId?: number | null;
  branch?: string | null;
  fromTaskId?: number | null;
}

// Home and the projects' managers are conversations, not work: nothing that
// lists work sees them.
const WORK = "kind NOT IN ('home', 'manager')";

// A task is on a thread when it has a routing edge to the thread's
// Subject: where it came from, a thread it follows, a PR it holds.
const ROUTES = ROUTING.map((k) => `'${k}'`).join(", ");
const ON_SUBJECT = `('task:' || id) IN (SELECT from_key FROM edges WHERE to_key = ? AND kind IN (${ROUTES}))`;

// ── edges (core/edges.ts) ────────────────────────────────────────────────

export interface EdgeRow {
  from_key: string;
  kind: EdgeKind;
  to_key: string;
  by: string;
  note: string | null;
  at: string;
}

export interface SubjectRow {
  key: string;
  source: string;
  type: SubjectType;
  title: string | null;
  url: string | null;
  state: string | null;
  first_seen: string;
}

const HOLDS = HOLDING.map((k) => `'${k}'`).join(", ");
const OPEN_STATUSES: readonly TaskStatus[] = [
  TaskStatus.open,
  TaskStatus.later,
];
const PEOPLE = PEOPLE_KINDS.map((k) => `'${k}'`).join(", ");

// A Subject a task has, with every kind of edge it has to it (oldest
// first) and the note one of them carries (a link's title).
export interface TaskSubject {
  subject: SubjectRow;
  kinds: EdgeKind[];
  note: string | null;
}

// Everything within `depth` edges of a Subject, either way along each edge:
// the tasks (a task's own Subjects reach its other ones) and the Subjects,
// nearest first. A walk passes through tasks and Subjects alike, never
// through people (core/people.ts reads those).
export interface Related {
  start: SubjectRow | null;
  tasks: (TaskRow & { hops: number })[];
  subjects: (SubjectRow & { hops: number })[];
}

type TaskPatch = Partial<Omit<TaskRow, "id" | "created_at">>;

// ── code reviews on the owner's PRs (core/reviews.ts) ────────────────────

export interface ReviewRow {
  key: string;
  // The PR it was submitted for.
  pr_key: string;
  url: string | null;
  state: ReviewState;
  title: string | null;
  meta: ReviewMeta;
}

const REVIEWS = `SELECT s.key, e.to_key AS pr_key, s.url, s.state, s.title, s.meta
  FROM subjects s JOIN edges e ON e.from_key = s.key AND e.kind = '${EdgeKind.submittedFor}'
  WHERE s.type = '${SubjectType.review}'`;

// A PR's reviews count from the first read that watched it: kept in kv,
// set by the caller on that read.
const reviewsSinceKey = (prKey: string) => `reviews.since.${prKey}`;
// Its comments count from their own first read.
const commentsSinceKey = (prKey: string) => `pr-comments.since.${prKey}`;

// ── projects ─────────────────────────────────────────────────────────────

export interface NewProject {
  name: string;
  tmuxSession: string;
  repos?: string[];
  solo?: boolean;
}

// Every place a link or doc is kept, whole, for the Documents view
// (core/documents.ts): read in one go so the view is one read. Archived
// projects and closed tasks count; Home does not.
export interface DocumentSources {
  // Every edge from a task or project, with the Subject's address.
  edges: (EdgeRow & {
    source: string;
    type: SubjectType;
    url: string | null;
  })[];
  projects: { id: number; name: string; status: string }[];
  tasks: {
    id: number;
    title: string;
    project_id: number | null;
    created_at: string;
  }[];
  made: { task_id: number; files: string; started_at: string }[];
  notes: {
    task_id: number | null;
    author: string;
    body: string;
    created_at: string;
  }[];
  messages: {
    task_id: number;
    author_name: string;
    body: string;
    received_at: string;
  }[];
}

type ProjectPatch = Partial<Omit<ProjectRow, "id" | "created_at">>;

// ── messages ─────────────────────────────────────────────────────────────

export interface NewMessage {
  channel: Channel;
  externalId: string;
  threadKey: string;
  author: string;
  authorName: string;
  title: string;
  body: string;
  url?: string | null;
  receivedAt: string;
  fromMe?: boolean;
  meta?: Record<string, unknown>;
  // What the thread itself is called (a PR's title), when the source says.
  subjectTitle?: string | null;
}

// ── turns (a task's chat) ────────────────────────────────────────────────

export interface NewTurn {
  taskId: number;
  role: TurnRole;
  author?: string;
  body?: string;
  messageId?: number | null;
  status?: TurnRow["status"];
  sessionId?: string | null;
  startedAt?: string;
  pending?: boolean;
}

// What search reads of the rail tasks' chats: what you typed and what the
// agents answered. Incoming turns repeat their messages; Riker's own notes are
// noise.
export type SearchTurn = Pick<
  TurnRow,
  "task_id" | "role" | "body" | "about" | "did" | "next"
>;

type TurnPatch = Partial<Omit<TurnRow, "id" | "task_id">>;

// ── sessions ─────────────────────────────────────────────────────────────

export interface NewSession {
  id: string;
  taskId: number;
  kind: SessionKind;
  cwd: string;
  startedBy: SessionRow["started_by"];
  tmuxWindow?: string | null;
}

type SessionPatch = Partial<Omit<SessionRow, "id" | "task_id">>;

// The board keeps only the latest few notes per task: the rest were what
// later notes corrected or moved past.
export const NOTES_PER_TASK = 3;

const NOTE_COLUMNS =
  "id, author, label, body, task_id, for_task_id, read_by, created_at, removed_at";

export interface KnowledgeVecRow {
  id: number;
  model: string;
  hash: string;
  vec: Uint8Array;
}

// ── triage runs (the chain, as it ran on each message) ───────────────────

export interface NewTriageRun {
  messageId: number;
  input: Record<string, unknown>;
  verdict: unknown;
  rule: string;
  outcome: TriageVerdict | null;
  taskId: number | null;
  projectId: number | null;
  reason: string;
  steps: { rule: string; decision: StepDecision; reason: string; at: string }[];
}

// ── spend (core/spend.ts decides; this keeps the rows) ───────────────────

export interface SpendInput {
  day: string;
  taskId: number | null;
  role: SpendRole;
  model: string | null;
  costUsd: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  // The persisted session the call ran in and claude's total for it then.
  sessionId?: string | null;
  sessionTotal?: number | null;
}

const SPEND_SUMS =
  "COALESCE(SUM(cost_usd), 0) AS cost, COUNT(*) AS calls, COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), 0) AS tokens";

// ── timers ───────────────────────────────────────────────────────────────

export interface NewTimer {
  taskId: number;
  kind: TimerKind;
  dueAt: string;
  rule?: string | null;
  note?: string;
  by: string;
}

// ── session digests and stories (docs/session-digests-design.md) ─────────

export type DigestInput = Omit<DigestRow, "id" | "at"> & { at?: string };

// What each open task's next step is read from (core/next-step.ts): its
// last write-up, the last note by or for its agent, its agent's last turn,
// and the step a model made before. One query for every task.
export interface NextStepRow {
  task_id: number;
  title: string;
  agent_state: AgentState;
  merged_at: string | null;
  next_step: string | null;
  next_step_from: string | null;
  digest_id: number | null;
  digest_at: string | null;
  digest_did: string | null;
  digest_next: string | null;
  digest_blocked: string | null;
  digest_questions: string | null;
  note_id: number | null;
  note_at: string | null;
  note_body: string | null;
  turn_id: number | null;
  turn_did: string | null;
  turn_next: string | null;
}

export type StoryInput = Omit<StoryRow, "id" | "at"> & { at?: string };

// The store over one database: its reads and writes, its change listeners
// and its batch counter. Whoever owns the database makes it. Every time it
// writes comes from `clock`, so a test that moves the clock moves the rows.
export function makeStore(db: Database, clock: Clock = systemClock) {
  // ISO, UTC, milliseconds: the shape of every time column.
  function now(): string {
    return new Date(clock.now()).toISOString();
  }
  const listeners = new Set<Listener>();

  function onChange(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  let batching = 0;
  let pending = false;

  function changed(): void {
    if (batching > 0) {
      pending = true;
      return;
    }
    for (const listener of listeners) {
      listener();
    }
  }

  // Many writes, one notification: a poll that files ten messages redraws once.
  // IMMEDIATE takes the write lock up front, waiting out busy_timeout. A
  // deferred one that reads first cannot wait: SQLite answers "database is
  // locked" at once when its read has to become a write while another process
  // (a hook, riker-tools) writes. Nested batches are savepoints either way.
  function batch<T>(fn: () => T): T {
    batching++;
    try {
      return db.transaction(fn).immediate();
    } finally {
      batching--;
      if (batching === 0 && pending) {
        pending = false;
        changed();
      }
    }
  }

  function all<T>(sql: string, ...params: SQLQueryBindings[]): T[] {
    return db.query(sql).all(...params) as T[];
  }

  function one<T>(sql: string, ...params: SQLQueryBindings[]): T | null {
    return (db.query(sql).get(...params) ?? null) as T | null;
  }

  function run(sql: string, ...params: SQLQueryBindings[]): number {
    const result = db.query(sql).run(...params);
    changed();
    return Number(result.lastInsertRowid);
  }

  // UPDATE the columns in `patch` on one row; `touch` is a timestamp column
  // set alongside. An empty patch writes nothing.
  function patchRow<Row extends object>(
    table: string,
    id: number | string,
    patch: Partial<Row>,
    touch?: string,
  ): void {
    const keys = Object.keys(patch) as (keyof Row & string)[];
    if (keys.length === 0) {
      return;
    }
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    const values = keys.map((k) => patch[k] ?? null) as SQLQueryBindings[];
    if (touch) {
      run(
        `UPDATE ${table} SET ${sets}, ${touch} = ? WHERE id = ?`,
        ...values,
        now(),
        id,
      );
    } else {
      run(`UPDATE ${table} SET ${sets} WHERE id = ?`, ...values, id);
    }
  }

  function createTask(t: NewTask): TaskRow {
    return batch(() => insertTask(t));
  }

  function insertTask(t: NewTask): TaskRow {
    const at = t.createdAt ?? now();
    const id = run(
      `INSERT INTO tasks (title, summary, kind, priority, repo, thread_key, channel, url, triage_reason, created_at, updated_at, project_id, branch, from_task_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      t.title,
      t.summary ?? "",
      t.kind,
      t.priority ?? "regular",
      t.repo ?? null,
      t.threadKey ?? null,
      t.channel,
      t.url ?? null,
      t.triageReason ?? null,
      at,
      at,
      t.projectId ?? null,
      t.branch ?? null,
      t.fromTaskId ?? null,
    );
    if (t.threadKey || t.url) {
      writeOwnEdges(getTask(id)!, at);
    }
    return getTask(id)!;
  }

  // What a task's own columns say: its thread is where it came from, its URL
  // the PR it works on (unless it reviews it), else where it came from too.
  function ownEdges(task: TaskRow): { kind: EdgeKind; ref: SubjectRef }[] {
    const out: { kind: EdgeKind; ref: SubjectRef }[] = [];
    const thread = task.thread_key ? parseSubject(task.thread_key) : null;
    if (thread) {
      out.push({ kind: EdgeKind.cameFrom, ref: thread });
    }
    const url = task.url ? parseSubject(task.url) : null;
    if (url) {
      out.push({
        kind: isPrRef(url) ? EdgeKind.worksOn : EdgeKind.cameFrom,
        ref: url,
      });
    }
    return out;
  }

  // A task's own columns' edges; `before`'s came_from edges go once nothing
  // says them. A PR the task held by its old URL stays held: taking a PR off
  // a task is `unlink`'s. A URL that is a PR another open task holds is a
  // link, and the task is told so once.
  function writeOwnEdges(task: TaskRow, at: string, before?: TaskRow): void {
    const from = taskNode(task.id);
    const want = ownEdges(task);
    if (before) {
      const kept = new Set(want.map((e) => e.ref.key));
      for (const e of ownEdges(before)) {
        if (e.kind === EdgeKind.cameFrom && !kept.has(e.ref.key)) {
          dropEdge(from, EdgeKind.cameFrom, e.ref.key);
        }
      }
    }
    for (const e of want) {
      if (
        e.kind === EdgeKind.worksOn &&
        hasEdge(from, EdgeKind.reviews, e.ref.key)
      ) {
        continue;
      }
      const holder =
        e.kind === EdgeKind.worksOn ? holderOf(e.ref.key, task.id) : null;
      if (holder) {
        if (!hasEdge(from, EdgeKind.refs, e.ref.key)) {
          putEdge(from, EdgeKind.refs, e.ref, "riker", null, at);
          addTurn({
            taskId: task.id,
            role: TurnRole.trigger,
            body: `${prName(e.ref.key)} is held by ${taskRef(holder.id)}, so this task links it and does not hold it.`,
          });
        }
        continue;
      }
      putEdge(from, e.kind, e.ref, "riker", null, at);
    }
    changed();
  }

  function prName(key: string): string {
    const ref = parseSubject(key);
    const item = ref ? githubItem(ref) : null;
    return item ? `${item.repo}#${item.number}` : key;
  }

  // A task coming back to open or later: a PR it held that another open
  // task holds now stays there, and this task keeps a link to it.
  function releaseTakenHolds(taskId: number): void {
    const from = taskNode(taskId);
    for (const e of edgesOfTask(taskId, HOLDING)) {
      const holder = holderOf(e.to_key, taskId);
      if (!holder) {
        continue;
      }
      demoteHold(from, e.kind, e.to_key);
      addTurn({
        taskId,
        role: TurnRole.trigger,
        body: `${prName(e.to_key)} stayed with ${taskRef(holder.id)}, so this task links it now.`,
      });
    }
  }

  // A hold becomes a link: the edge's time stays.
  function demoteHold(from: string, kind: EdgeKind, key: string): void {
    run(
      `INSERT INTO edges (from_key, kind, to_key, by, note, at)
       SELECT from_key, '${EdgeKind.refs}', to_key, by, NULL, at FROM edges
       WHERE from_key = ? AND kind = ? AND to_key = ?
       ON CONFLICT DO NOTHING`,
      from,
      kind,
      key,
    );
    dropEdge(from, kind, key);
  }

  function getTask(id: number): TaskRow | null {
    return one<TaskRow>("SELECT * FROM tasks WHERE id = ?", id);
  }

  // Work only.
  function listTasks(): TaskRow[] {
    return all<TaskRow>(
      `SELECT * FROM tasks WHERE status != 'dropped' AND ${WORK} ORDER BY created_at, id`,
    );
  }

  // Each open task's agent state, for the engine's turn-end watch: one narrow
  // read whenever tasks changed, not every row.
  function agentStates(): { id: number; agent_state: AgentState }[] {
    return all<{ id: number; agent_state: AgentState }>(
      `SELECT id, agent_state FROM tasks WHERE status IN ('open', 'later') AND ${WORK}`,
    );
  }

  // Done and dropped work, last closed first: the go-to list shows them when
  // asked, since the rail no longer lists them.
  function closedTasks(limit = 500): TaskRow[] {
    return all<TaskRow>(
      `SELECT * FROM tasks WHERE status IN ('done', 'dropped') AND ${WORK} ORDER BY closed_at DESC, id DESC LIMIT ?`,
      limit,
    );
  }

  // Tasks whose agent is at work right now, Home's included: what counts
  // against Agents at once.
  // Open and For later work: the go-to list finds one the rail leaves out.
  function openTasks(): TaskRow[] {
    return all<TaskRow>(
      `SELECT * FROM tasks WHERE status IN ('open', 'later') AND ${WORK} ORDER BY updated_at DESC, id DESC`,
    );
  }

  function workingTaskIds(): number[] {
    return all<{ id: number }>(
      "SELECT id FROM tasks WHERE agent_state = 'working' AND status NOT IN ('done', 'dropped')",
    ).map((r) => r.id);
  }

  function homeTask(): TaskRow {
    const found = one<TaskRow>(
      "SELECT * FROM tasks WHERE kind = 'home' ORDER BY id LIMIT 1",
    );
    return (
      found ?? createTask({ title: "Home", kind: "home", channel: "owner" })
    );
  }

  // A project's manager, if the owner has talked to the project yet.
  function managerOf(projectId: number): TaskRow | null {
    return one<TaskRow>(
      "SELECT * FROM tasks WHERE kind = 'manager' AND project_id = ? ORDER BY id LIMIT 1",
      projectId,
    );
  }

  // Made the first time the owner talks to the project.
  function ensureManager(projectId: number): TaskRow {
    const found = managerOf(projectId);
    if (found) {
      return found;
    }
    const project = getProject(projectId);
    return createTask({
      title: `${project?.name ?? "Project"} manager`,
      kind: "manager",
      channel: "owner",
      projectId,
    });
  }

  function keyOf(threadKey: string): string {
    return subjectKey(threadKey) ?? threadKey;
  }

  function openTaskForThread(threadKey: string): TaskRow | null {
    return one<TaskRow>(
      `SELECT * FROM tasks WHERE ${ON_SUBJECT} AND status IN ('open','later') ORDER BY id DESC LIMIT 1`,
      keyOf(threadKey),
    );
  }

  // The open task that has a Subject: one holding it first, then one hearing
  // from it, then one linking it; the newest of each.
  function openTaskWith(key: string): TaskRow | null {
    return (
      holderOf(key) ??
      openTaskForThread(key) ??
      one<TaskRow>(
        `SELECT * FROM tasks WHERE ('task:' || id) IN (
         SELECT from_key FROM edges WHERE to_key = ? AND kind = '${EdgeKind.refs}')
       AND status IN ('open','later') AND ${WORK} ORDER BY id DESC LIMIT 1`,
        keyOf(key),
      )
    );
  }

  function lastTaskForThread(threadKey: string): TaskRow | null {
    return one<TaskRow>(
      `SELECT * FROM tasks WHERE ${ON_SUBJECT} ORDER BY id DESC LIMIT 1`,
      keyOf(threadKey),
    );
  }

  // The open task that holds a PR (works on it or reviews it), but `except`.
  function holderOf(prKey: string, except?: number): TaskRow | null {
    return one<TaskRow>(
      `SELECT * FROM tasks WHERE ('task:' || id) IN (
       SELECT from_key FROM edges WHERE to_key = ? AND kind IN (${HOLDS}))
     AND status IN ('open','later') AND id != ? ORDER BY id DESC LIMIT 1`,
      keyOf(prKey),
      except ?? -1,
    );
  }

  // The tasks with this edge to a Subject, oldest first.
  function tasksWithEdge(kind: EdgeKind, key: string): number[] {
    return all<{ id: number }>(
      `SELECT CAST(substr(from_key, 6) AS INTEGER) AS id FROM edges
     WHERE kind = ? AND to_key = ? AND from_key LIKE 'task:%'
     ORDER BY at, rowid`,
      kind,
      keyOf(key),
    ).map((r) => r.id);
  }

  // A task's edges to Subjects, oldest first, with what each one reaches.
  function edgesOfTask(
    taskId: number,
    kinds?: readonly EdgeKind[],
  ): (EdgeRow & { subject: SubjectRow })[] {
    const rows = all<EdgeRow & SubjectRow>(
      `SELECT e.from_key, e.kind, e.to_key, e.by, e.note, e.at,
       s.key, s.source, s.type, s.title, s.url, s.state, s.first_seen
     FROM edges e JOIN subjects s ON s.key = e.to_key
     WHERE e.from_key = ? ORDER BY e.at, e.rowid`,
      taskNode(taskId),
    );
    return rows
      .filter((r) => !kinds || kinds.includes(r.kind))
      .map((r) => ({
        from_key: r.from_key,
        kind: r.kind,
        to_key: r.to_key,
        by: r.by,
        note: r.note,
        at: r.at,
        subject: {
          key: r.key,
          source: r.source,
          type: r.type,
          title: r.title,
          url: r.url,
          state: r.state,
          first_seen: r.first_seen,
        },
      }));
  }

  function subject(key: string): SubjectRow | null {
    return one<SubjectRow>("SELECT * FROM subjects WHERE key = ?", key);
  }

  function subjectsOfTask(taskId: number): TaskSubject[] {
    const out = new Map<string, TaskSubject>();
    for (const e of edgesOfTask(taskId)) {
      const had = out.get(e.to_key);
      if (had) {
        had.kinds.push(e.kind);
        had.note ??= e.note;
      } else {
        out.set(e.to_key, {
          subject: e.subject,
          kinds: [e.kind],
          note: e.note,
        });
      }
    }
    return [...out.values()];
  }

  // What a message (and the ones it carries) linked: its thread's mentions
  // that those messages said, oldest first.
  function mentionedBy(messageIds: readonly number[]): SubjectRow[] {
    return all<SubjectRow>(
      `SELECT s.* FROM subjects s JOIN (
       SELECT e.to_key, MIN(e.at) AS at, MIN(e.rowid) AS n
       FROM edges e, json_each(e.evidence, '$.messages') said
       WHERE e.kind = '${EdgeKind.mentions}'
         AND said.value IN (SELECT value FROM json_each(?))
       GROUP BY e.to_key
     ) m ON m.to_key = s.key
     ORDER BY m.at, m.n`,
      JSON.stringify(messageIds),
    );
  }

  function related(urlOrKey: string, depth = 2): Related {
    const key = keyOf(urlOrKey.trim());
    const reached = all<{ node: string; hops: number }>(
      `WITH RECURSIVE walk(node, hops) AS (
       SELECT ?, 0
       UNION
       SELECT CASE WHEN e.from_key = w.node THEN e.to_key ELSE e.from_key END,
              w.hops + 1
       FROM walk w JOIN edges e ON e.from_key = w.node OR e.to_key = w.node
       WHERE w.hops < ? AND e.kind NOT IN (${PEOPLE})
     )
     SELECT node, MIN(hops) AS hops FROM walk WHERE node != ?
     GROUP BY node ORDER BY hops, node`,
      key,
      depth,
      key,
    );
    const hops = new Map(reached.map((r) => [r.node, r.hops]));
    const taskIds = reached
      .map((r) => taskOf(r.node))
      .filter((id): id is number => id !== null);
    const tasks = all<TaskRow>(
      `SELECT * FROM tasks WHERE id IN (SELECT value FROM json_each(?)) AND ${WORK}`,
      JSON.stringify(taskIds),
    ).map((t) => ({ ...t, hops: hops.get(taskNode(t.id))! }));
    const subjects = all<SubjectRow>(
      "SELECT * FROM subjects WHERE key IN (SELECT value FROM json_each(?))",
      JSON.stringify(reached.map((r) => r.node)),
    ).map((s) => ({ ...s, hops: hops.get(s.key)! }));
    const near = <T extends { hops: number }>(a: T, b: T) => a.hops - b.hops;
    return {
      start: subject(key),
      tasks: tasks.sort((a, b) => near(a, b) || b.id - a.id),
      subjects: subjects.sort(
        (a, b) => near(a, b) || a.key.localeCompare(b.key),
      ),
    };
  }

  // The one way a task takes on a Subject by an edge: a PR it works on or
  // reviews (held by one open task at most: refused with the holder when
  // another has it), a thread it follows, a link it refs. A task holds a PR
  // one way, so reviewing replaces working on and the other way round;
  // following a PR is working on it, unless the task reviews it already.
  function addEdge(
    taskId: number,
    kind: LinkKind,
    urlOrKey: string,
    by: string,
    note: string | null = null,
  ): { heldBy: TaskRow } | null {
    const ref = parseSubject(urlOrKey);
    const task = getTask(taskId);
    if (!ref || !task) {
      return null;
    }
    const from = taskNode(taskId);
    const as = edgeAs(kind, ref);
    return batch(() => {
      if (
        kind === EdgeKind.follows &&
        hasEdge(from, EdgeKind.reviews, ref.key)
      ) {
        return null;
      }
      if (HOLDING.includes(as)) {
        const holder = holderOf(ref.key, taskId);
        if (holder) {
          return { heldBy: holder };
        }
      }
      if (as === EdgeKind.worksOn) {
        worksOn(task, ref, by);
      } else if (as === EdgeKind.reviews) {
        reviews(task, ref, urlOrKey, by, note);
      } else {
        putEdge(from, as, ref, by, as === EdgeKind.refs ? note : null);
      }
      // A thread key cannot say a PR from an issue; the URL given can.
      upsertSubject(db, ref, now());
      changed();
      return null;
    });
  }

  // A task takes a PR from its holder: the holder keeps a link. `sawHolder`
  // is the holder the caller decided on (null for none), read before an
  // await perhaps; when another task holds it now, nothing changes and that
  // task comes back. A holder whose own URL is the PR keeps it.
  function takeOver(
    taskId: number,
    kind: typeof EdgeKind.worksOn | typeof EdgeKind.reviews,
    urlOrKey: string,
    sawHolder: number | null,
    by: string,
  ): { heldBy: TaskRow } | null {
    const ref = parseSubject(urlOrKey);
    if (!ref || !getTask(taskId)) {
      return null;
    }
    return batch(() => {
      const holder = holderOf(ref.key, taskId);
      if (holder && (holder.id !== sawHolder || ownPr(holder, ref.key))) {
        return { heldBy: holder };
      }
      if (holder) {
        const from = taskNode(holder.id);
        for (const held of HOLDING) {
          if (hasEdge(from, held, ref.key)) {
            demoteHold(from, held, ref.key);
          }
        }
        dropEdge(from, EdgeKind.follows, ref.key);
      }
      return addEdge(taskId, kind, urlOrKey, by);
    });
  }

  // Taking a tie off takes off every spelling of its Subject (one key):
  // `refs` a link, `follows` a thread the task follows or a PR it works on
  // by one. A PR stays held while the task's own URL is that PR.
  function removeEdge(
    taskId: number,
    kind: typeof EdgeKind.refs | typeof EdgeKind.follows,
    urlOrKey: string,
  ): boolean {
    const task = getTask(taskId);
    const key = subjectKey(urlOrKey);
    if (!task || !key) {
      return false;
    }
    return batch(() => {
      const did =
        kind === EdgeKind.refs
          ? dropEdge(taskNode(taskId), EdgeKind.refs, key)
          : dropThread(task, key);
      if (did) {
        changed();
      }
      return did;
    });
  }

  // Every tie to one Subject a task was given comes off: a link, a followed
  // thread, a PR it works on or reviews. What it came from stays, and so
  // does work on a PR that is the task's own URL.
  function unlinkSubject(taskId: number, urlOrKey: string): boolean {
    const task = getTask(taskId);
    const key = subjectKey(urlOrKey);
    if (!task || !key) {
      return false;
    }
    return batch(() => {
      const from = taskNode(taskId);
      const link = dropEdge(from, EdgeKind.refs, key);
      const thread = dropThread(task, key);
      const review = dropEdge(from, EdgeKind.reviews, key);
      const own = review ? ownPr(task, key) : null;
      if (own) {
        putEdge(from, EdgeKind.worksOn, own, "riker", null);
      }
      const self = dropEdge(from, EdgeKind.selfReviews, key);
      const did = link || thread || review || self;
      if (did) {
        changed();
      }
      return did;
    });
  }

  // A Code Review task on the owner's own PR: it reviews the PR without
  // holding it, so the task that works on the PR keeps its CI, its reviews
  // and its messages.
  function addSelfReview(taskId: number, prUrl: string, by: string) {
    const ref = parseSubject(prUrl);
    if (!ref || !isPrRef(ref)) {
      return false;
    }
    batch(() => {
      putEdge(taskNode(taskId), EdgeKind.selfReviews, ref, by, null);
      upsertSubject(db, ref, now());
      changed();
    });
    return true;
  }

  // The task no longer reviews this PR, and holds it no other way: unlike
  // unlinkSubject, a PR that is the task's own URL is not turned into work.
  function dropReview(taskId: number, urlOrKey: string): boolean {
    const key = subjectKey(urlOrKey);
    if (!key) {
      return false;
    }
    const reviewed = dropEdge(taskNode(taskId), EdgeKind.reviews, key);
    const own = dropEdge(taskNode(taskId), EdgeKind.selfReviews, key);
    const did = reviewed || own;
    if (did) {
      changed();
    }
    return did;
  }

  // The Subjects a task follows or works on beyond what it came from and its
  // own URL: the threads it was given.
  function linkedThreads(taskId: number): string[] {
    const task = getTask(taskId);
    const own = new Set(
      [task?.thread_key, task?.url]
        .map((u) => (u ? subjectKey(u) : null))
        .filter((k): k is string => k !== null),
    );
    const keys = edgesOfTask(taskId, [EdgeKind.follows, EdgeKind.worksOn])
      .map((e) => e.to_key)
      .filter((k) => !own.has(k));
    return [...new Set(keys)];
  }

  function dropThread(task: TaskRow, key: string): boolean {
    const from = taskNode(task.id);
    const followed = dropEdge(from, EdgeKind.follows, key);
    const worked = ownPr(task, key)
      ? false
      : dropEdge(from, EdgeKind.worksOn, key);
    return followed || worked;
  }

  // What a write means: only a GitHub number can be held, and following one
  // is working on it.
  function edgeAs(kind: LinkKind, ref: SubjectRef): LinkKind {
    const holdable = maybePr(ref);
    if (kind === EdgeKind.refs) {
      return kind;
    }
    if (kind === EdgeKind.follows) {
      return holdable ? EdgeKind.worksOn : kind;
    }
    if (!holdable) {
      return kind === EdgeKind.worksOn ? EdgeKind.follows : EdgeKind.refs;
    }
    return kind;
  }

  // The PR a task's own URL is, when it is this one.
  function ownPr(task: TaskRow, key: string): SubjectRef | null {
    const url = task.url ? parseSubject(task.url) : null;
    return url && url.key === key && isPrRef(url) ? url : null;
  }

  function worksOn(task: TaskRow, ref: SubjectRef, by: string): void {
    const from = taskNode(task.id);
    dropEdge(from, EdgeKind.reviews, ref.key);
    putEdge(from, EdgeKind.worksOn, ref, by, null);
    if (
      task.thread_key === threadKeyOf(ref) &&
      !task.url &&
      isPrRef(ref) &&
      ref.url
    ) {
      patchRow<TaskRow>("tasks", task.id, { url: ref.url }, "updated_at");
    }
  }

  // A PR reviewed is no longer worked on or followed: reviewing it is what
  // the task hears it by.
  function reviews(
    task: TaskRow,
    ref: SubjectRef,
    urlOrKey: string,
    by: string,
    note: string | null,
  ): void {
    const from = taskNode(task.id);
    const item = githubItem(ref);
    const url = item ? prUrlOf(item.repo, item.number) : urlOrKey;
    const pr = parseSubject(url) ?? ref;
    dropEdge(from, EdgeKind.worksOn, ref.key);
    dropEdge(from, EdgeKind.follows, ref.key);
    putEdge(from, EdgeKind.reviews, pr, by, note);
  }

  function isPrRef(ref: SubjectRef): boolean {
    return ref.type === SubjectType.pr;
  }

  // The thread key a message on it carries: GitHub's own spelling.
  function threadKeyOf(ref: SubjectRef): string {
    const item = githubItem(ref);
    return item ? `github:${item.repo}#${item.number}` : ref.key;
  }

  function prUrlOf(repo: string, number: number): string {
    return `https://github.com/${repo}/pull/${number}`;
  }

  function hasEdge(from: string, kind: EdgeKind, to: string): boolean {
    return (
      one<{ n: number }>(
        "SELECT 1 AS n FROM edges WHERE from_key = ? AND kind = ? AND to_key = ?",
        from,
        kind,
        to,
      ) !== null
    );
  }

  // An edge said again keeps its time and who made it, and takes a new note.
  function putEdge(
    from: string,
    kind: EdgeKind,
    ref: SubjectRef,
    by: string,
    note: string | null,
    at: string = now(),
  ): void {
    upsertSubject(db, ref, at);
    run(
      `INSERT INTO edges (from_key, kind, to_key, by, note, at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (from_key, kind, to_key) DO UPDATE SET
       note = COALESCE(excluded.note, note)`,
      from,
      kind,
      ref.key,
      by,
      note,
      at,
    );
  }

  // True when there was one to take off.
  function dropEdge(from: string, kind: EdgeKind, to: string): boolean {
    return (
      db
        .query(
          "DELETE FROM edges WHERE from_key = ? AND kind = ? AND to_key = ?",
        )
        .run(from, kind, to).changes > 0
    );
  }

  function linksFrom(node: string): LinkRow[] {
    return all<LinkRow>(
      `SELECT e.to_key AS subject_key, COALESCE(s.url, e.to_key) AS url,
       e.note AS title, e.by AS added_by, e.at AS created_at
     FROM edges e JOIN subjects s ON s.key = e.to_key
     WHERE e.from_key = ? AND e.kind = '${EdgeKind.refs}'
     ORDER BY e.at, e.rowid`,
      node,
    );
  }

  function linksForTask(taskId: number): LinkRow[] {
    return linksFrom(taskNode(taskId));
  }

  // The task's link to a Subject, however the URL is spelled.
  function taskLink(taskId: number, urlOrKey: string): LinkRow | null {
    const key = subjectKey(urlOrKey);
    return linksForTask(taskId).find((l) => l.subject_key === key) ?? null;
  }

  function hasBranchTasks(repo: string): boolean {
    return (
      one<{ n: number }>(
        "SELECT 1 AS n FROM tasks WHERE repo = ? AND branch IS NOT NULL LIMIT 1",
        repo,
      ) !== null
    );
  }

  function updateTask(id: number, patch: TaskPatch): void {
    const reopening =
      patch.status === TaskStatus.open || patch.status === TaskStatus.later;
    if (!reopening && !("url" in patch) && !("thread_key" in patch)) {
      patchRow<TaskRow>("tasks", id, patch, "updated_at");
      return;
    }
    batch(() => {
      const before = getTask(id);
      if (reopening && before && !OPEN_STATUSES.includes(before.status)) {
        releaseTakenHolds(id);
      }
      patchRow<TaskRow>("tasks", id, patch, "updated_at");
      const after = getTask(id);
      if (before && after && ("url" in patch || "thread_key" in patch)) {
        writeOwnEdges(after, now(), before);
      }
    });
  }

  function tasksWithRepo(repo: string): TaskRow[] {
    return all<TaskRow>("SELECT * FROM tasks WHERE repo = ? ORDER BY id", repo);
  }

  function tasksForProject(projectId: number): TaskRow[] {
    return all<TaskRow>(
      `SELECT * FROM tasks WHERE project_id = ? AND status != 'dropped' AND ${WORK} ORDER BY created_at, id`,
      projectId,
    );
  }

  // ── PR status (core/pr.ts reads GitHub; this keeps the last answer) ─────

  function prStatus(subjectKey: string): PrStatusRow | null {
    return one<PrStatusRow>(
      "SELECT * FROM pr_status WHERE subject_key = ?",
      subjectKey,
    );
  }

  // A read that changed nothing only moves fetched_at, without a redraw. The
  // base shows nowhere, so its change alone redraws nothing either. The PR's
  // Subject keeps the one word its rows show.
  function setPrStatus(row: PrStatusRow): void {
    const had = prStatus(row.subject_key);
    const same =
      had !== null &&
      (
        [
          "repo",
          "number",
          "url",
          "state",
          "checks",
          "review",
          "mergeable",
          "queue",
          "queue_position",
          "queue_reason",
          "error",
        ] as const
      ).every((k) => had[k] === row[k]);
    const sql = `INSERT INTO pr_status (subject_key, repo, number, url, state, checks, review, mergeable,
       queue, queue_position, queue_reason, fetched_at, error, base, merge_state,
       head_oid)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (subject_key) DO UPDATE SET repo = excluded.repo, number = excluded.number,
       url = excluded.url, state = excluded.state, checks = excluded.checks,
       review = excluded.review, mergeable = excluded.mergeable, queue = excluded.queue,
       queue_position = excluded.queue_position, queue_reason = excluded.queue_reason,
       fetched_at = excluded.fetched_at, error = excluded.error, base = excluded.base,
       merge_state = COALESCE(excluded.merge_state, merge_state),
       head_oid = COALESCE(excluded.head_oid, head_oid)`;
    const params = [
      row.subject_key,
      row.repo,
      row.number,
      row.url,
      row.state,
      row.checks,
      row.review,
      row.mergeable,
      row.queue,
      row.queue_position,
      row.queue_reason,
      row.fetched_at,
      row.error,
      row.base ?? null,
      row.merge_state ?? null,
      row.head_oid ?? null,
    ];
    if (same && had.merge_state === (row.merge_state ?? had.merge_state)) {
      db.query(sql).run(...params);
      return;
    }
    // A failed read says nothing new of the PR: its error is not a change.
    const moved =
      had === null ||
      (
        [
          "state",
          "checks",
          "review",
          "mergeable",
          "queue",
          "queue_position",
          "queue_reason",
        ] as const
      ).some((k) => had[k] !== row[k]);
    batch(() => {
      run(sql, ...params);
      if (moved) {
        run(
          "UPDATE pr_status SET changed_at = ? WHERE subject_key = ?",
          row.fetched_at,
          row.subject_key,
        );
      }
      run(
        "UPDATE subjects SET state = ?, fetched_at = ?, error = ? WHERE key = ?",
        row.state,
        row.fetched_at,
        row.error,
        row.subject_key,
      );
    });
  }

  // The last read failed: what the row says is kept, and marked stale. A row
  // already stale for the same reason is left alone, so a failing PR does not
  // wake the TUI every poll.
  function markPrStale(subjectKey: string, error: string): void {
    run(
      "UPDATE pr_status SET error = ? WHERE subject_key = ? AND error IS NOT ?",
      error,
      subjectKey,
      error,
    );
  }

  // A PR read's reviews: each node made or brought up to date, submitted_for
  // the PR and authored_by its reviewer (no identity for a bot). A review
  // the read says nothing new of is left alone, so a quiet poll wakes
  // nothing.
  function setPrReviews(
    pr: { repo: string; number: number; key: string },
    nodes: ReviewNode[],
    at: string,
  ): void {
    if (nodes.length === 0) {
      return;
    }
    batch(() => {
      let moved = false;
      for (const n of nodes) {
        const ref = githubReview(pr.repo, pr.number, n.id);
        const meta = JSON.stringify(n.meta);
        const wrote = db
          .query(
            `INSERT INTO subjects (key, source, type, title, url, state, meta, first_seen, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET title = excluded.title,
             state = excluded.state, meta = excluded.meta, fetched_at = excluded.fetched_at
           WHERE title IS NOT excluded.title OR state IS NOT excluded.state
             OR meta IS NOT excluded.meta`,
          )
          .run(
            ref.key,
            ref.source,
            ref.type,
            n.title,
            ref.url,
            n.state,
            meta,
            at,
            at,
          );
        moved ||= wrote.changes > 0;
        const tie = (kind: EdgeKind, to: string) =>
          db
            .query(
              `INSERT OR IGNORE INTO edges (from_key, kind, to_key, by, note, at)
             VALUES (?, ?, ?, 'github', NULL, ?)`,
            )
            .run(ref.key, kind, to, n.meta.submittedAt).changes > 0;
        moved = tie(EdgeKind.submittedFor, pr.key) || moved;
        if (!n.meta.bot) {
          const who = githubIdentity(n.meta.author);
          upsertSubject(db, who, at, n.meta.author);
          moved = tie(EdgeKind.authoredBy, who.key) || moved;
        }
      }
      if (moved) {
        changed();
      }
    });
  }

  function reviewRow(r: {
    key: string;
    pr_key: string;
    url: string | null;
    state: string;
    title: string | null;
    meta: string;
  }): ReviewRow {
    return {
      ...r,
      state: r.state as ReviewState,
      meta: JSON.parse(r.meta) as ReviewMeta,
    };
  }

  // Every review node, by the PR it was submitted for, oldest first.
  function reviewsByPr(): Map<string, ReviewRow[]> {
    const out = new Map<string, ReviewRow[]>();
    for (const r of all<Parameters<typeof reviewRow>[0]>(
      `${REVIEWS} ORDER BY json_extract(s.meta, '$.submittedAt'), s.key`,
    ).map(reviewRow)) {
      out.set(r.pr_key, [...(out.get(r.pr_key) ?? []), r]);
    }
    return out;
  }

  function reviewsOfPr(prKey: string): ReviewRow[] {
    return all<Parameters<typeof reviewRow>[0]>(
      `${REVIEWS} AND e.to_key = ? ORDER BY json_extract(s.meta, '$.submittedAt'), s.key`,
      prKey,
    ).map(reviewRow);
  }

  function reviewNode(key: string): ReviewRow | null {
    const r = one<Parameters<typeof reviewRow>[0]>(
      `${REVIEWS} AND s.key = ?`,
      key,
    );
    return r ? reviewRow(r) : null;
  }

  function reviewsSince(prKey: string): string | null {
    return kvGet(reviewsSinceKey(prKey));
  }

  function setReviewsSince(prKey: string, at: string): void {
    kvSet(reviewsSinceKey(prKey), at);
  }

  function commentsSince(prKey: string): string | null {
    return kvGet(commentsSinceKey(prKey));
  }

  function setCommentsSince(prKey: string, at: string): void {
    kvSet(commentsSinceKey(prKey), at);
  }

  // Kept as first read: an edit later is not a new comment.
  function addPrComments(comments: PrCommentRow[]): void {
    if (comments.length === 0) {
      return;
    }
    batch(() => {
      for (const c of comments) {
        const wrote = db
          .query(
            `INSERT OR IGNORE INTO pr_comments
               (key, pr_key, kind, author, bot, trusted, body, path, line, url, at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            c.key,
            c.pr_key,
            c.kind,
            c.author,
            c.bot,
            c.trusted,
            c.body,
            c.path,
            c.line,
            c.url,
            c.at,
          );
        if (wrote.changes > 0) {
          changed();
        }
      }
    });
  }

  function prComment(key: string): PrCommentRow | null {
    return one<PrCommentRow>("SELECT * FROM pr_comments WHERE key = ?", key);
  }

  // ── reviews and comments handed to agents (core/review-forward.ts) ─────

  function unsettledReviews(): ReviewRow[] {
    return all<Parameters<typeof reviewRow>[0]>(
      `${REVIEWS} AND s.key NOT IN (SELECT key FROM review_sends)`,
    ).map(reviewRow);
  }

  function unsettledComments(): PrCommentRow[] {
    return all<PrCommentRow>(
      "SELECT * FROM pr_comments WHERE key NOT IN (SELECT key FROM review_sends)",
    );
  }

  function reviewSend(key: string): ReviewSendRow | null {
    return one<ReviewSendRow>("SELECT * FROM review_sends WHERE key = ?", key);
  }

  function skipSends(keys: string[], at: string): void {
    for (const key of keys) {
      run(
        "INSERT OR IGNORE INTO review_sends (key, by, at) VALUES (?, ?, ?)",
        key,
        SendBy.skip,
        at,
      );
    }
  }

  // Sent again, it is unread again.
  function putSend(
    taskId: number,
    item: { key: string; text: string },
    by: SendBy,
    at: string,
  ): void {
    run(
      `INSERT INTO review_sends (key, task_id, by, at, text) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET task_id = excluded.task_id, by = excluded.by,
         at = excluded.at, text = excluded.text, read_at = NULL`,
      item.key,
      taskId,
      by,
      at,
      item.text,
    );
  }

  function sendsTo(taskId: number): ReviewSendRow[] {
    return all<ReviewSendRow>(
      "SELECT * FROM review_sends WHERE task_id = ? ORDER BY at, key",
      taskId,
    );
  }

  function markSendsRead(keys: string[]): void {
    const at = now();
    for (const key of keys) {
      run("UPDATE review_sends SET read_at = ? WHERE key = ?", at, key);
    }
  }

  // A PR's head branch finds the task whose worktree pushed it.
  function taskForBranch(repo: string, branch: string): TaskRow | null {
    return one<TaskRow>(
      "SELECT * FROM tasks WHERE repo = ? AND branch = ? ORDER BY id DESC LIMIT 1",
      repo,
      branch,
    );
  }

  // The open task whose worktree is on this branch: the PR it pushed is its
  // work, linked or not.
  function openTaskForBranch(repo: string, branch: string): TaskRow | null {
    return one<TaskRow>(
      `SELECT * FROM tasks WHERE repo = ? AND branch = ? AND status IN ('open','later') AND ${WORK} ORDER BY id DESC LIMIT 1`,
      repo,
      branch,
    );
  }

  function createProject(p: NewProject): ProjectRow {
    const at = now();
    const id = run(
      `INSERT INTO projects (name, tmux_session, repos, solo, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
      p.name,
      p.tmuxSession,
      JSON.stringify(p.repos ?? []),
      p.solo ? 1 : 0,
      at,
      at,
    );
    return getProject(id)!;
  }

  function getProject(id: number): ProjectRow | null {
    return one<ProjectRow>("SELECT * FROM projects WHERE id = ?", id);
  }

  function documentSources(): DocumentSources {
    return {
      edges: all(
        `SELECT e.from_key, e.kind, e.to_key, e.by, e.note, e.at, s.source, s.type, s.url
       FROM edges e JOIN subjects s ON s.key = e.to_key
       WHERE e.from_key LIKE 'task:%' OR e.from_key LIKE 'project:%'
       ORDER BY e.at, e.rowid`,
      ),
      projects: all("SELECT id, name, status FROM projects ORDER BY id"),
      tasks: all(
        `SELECT id, title, project_id, created_at FROM tasks WHERE ${WORK} ORDER BY id`,
      ),
      made: all(
        "SELECT task_id, files, started_at FROM turns WHERE files != '[]' ORDER BY id",
      ),
      notes: all(
        "SELECT task_id, author, body, created_at FROM notes WHERE body LIKE '%http%' OR body LIKE '%file:%' ORDER BY id",
      ),
      messages: all(
        "SELECT task_id, author_name, body, received_at FROM messages WHERE task_id IS NOT NULL AND body LIKE '%http%' ORDER BY id",
      ),
    };
  }

  // Every project by id, archived ones too (a task can sit in one): what the
  // rail's rows look their project up in, one read for the whole rail.
  function projectsById(): Map<number, ProjectRow> {
    return new Map(
      all<ProjectRow>("SELECT * FROM projects").map((p) => [p.id, p]),
    );
  }

  function listProjects(): ProjectRow[] {
    return all<ProjectRow>(
      "SELECT * FROM projects WHERE status = 'active' ORDER BY created_at, id",
    );
  }

  function updateProject(id: number, patch: ProjectPatch): void {
    patchRow<ProjectRow>("projects", id, patch, "updated_at");
  }

  function addProjectRepo(id: number, repo: string): void {
    const project = getProject(id);
    if (!project) {
      return;
    }
    const repos = projectRepos(project);
    if (repos.includes(repo)) {
      return;
    }
    updateProject(id, { repos: JSON.stringify([...repos, repo]) });
  }

  function removeProjectRepo(id: number, repo: string): void {
    const project = getProject(id);
    if (!project) {
      return;
    }
    const repos = projectRepos(project);
    if (!repos.includes(repo)) {
      return;
    }
    updateProject(id, {
      repos: JSON.stringify(repos.filter((r) => r !== repo)),
    });
  }

  // Only for a project that never got its tmux tag: nothing points at it yet.
  function deleteProject(id: number): void {
    run("DELETE FROM projects WHERE id = ?", id);
  }

  function archiveProject(id: number): void {
    updateProject(id, { status: ProjectStatus.archived, archived_at: now() });
  }

  // A doc a project leans on is its refs edge; adding one it already has, by
  // any spelling, keeps its place and takes the new title.
  function addProjectEdge(
    projectId: number,
    urlOrKey: string,
    by: string,
    note: string | null = null,
  ): LinkRow | null {
    const ref = parseSubject(urlOrKey);
    if (!ref || !getProject(projectId)) {
      return null;
    }
    return batch(() => {
      putEdge(projectNode(projectId), EdgeKind.refs, ref, by, note);
      changed();
      return projectLink(projectId, ref.key);
    });
  }

  function removeProjectEdge(projectId: number, urlOrKey: string): boolean {
    const key = subjectKey(urlOrKey);
    if (!key) {
      return false;
    }
    return batch(() => {
      const did = dropEdge(projectNode(projectId), EdgeKind.refs, key);
      if (did) {
        changed();
      }
      return did;
    });
  }

  function linksForProject(projectId: number): LinkRow[] {
    return linksFrom(projectNode(projectId));
  }

  function projectLink(projectId: number, urlOrKey: string): LinkRow | null {
    const key = subjectKey(urlOrKey);
    return (
      linksForProject(projectId).find((l) => l.subject_key === key) ?? null
    );
  }

  // ── plan versions ───────────────────────────────────────────────────────

  function latestPlanVersion(projectId: number): PlanVersionRow | null {
    return one<PlanVersionRow>(
      "SELECT * FROM plan_versions WHERE project_id = ? ORDER BY n DESC LIMIT 1",
      projectId,
    );
  }

  function planVersion(projectId: number, n: number): PlanVersionRow | null {
    return one<PlanVersionRow>(
      "SELECT * FROM plan_versions WHERE project_id = ? AND n = ?",
      projectId,
      n,
    );
  }

  function addPlanVersion(
    projectId: number,
    text: string,
    by: string,
    reverts: number | null = null,
  ): PlanVersionRow {
    return batch(() => {
      const n = (latestPlanVersion(projectId)?.n ?? 0) + 1;
      const id = run(
        "INSERT INTO plan_versions (project_id, n, text, by, at, reverts) VALUES (?, ?, ?, ?, ?, ?)",
        projectId,
        n,
        text,
        by,
        now(),
        reverts,
      );
      return one<PlanVersionRow>(
        "SELECT * FROM plan_versions WHERE id = ?",
        id,
      )!;
    });
  }

  // Every project's versions after a row id, oldest first: the journal's
  // cursor walks them.
  function planVersionsAfter(id: number): PlanVersionRow[] {
    return all<PlanVersionRow>(
      "SELECT * FROM plan_versions WHERE id > ? ORDER BY id LIMIT 200",
      id,
    );
  }

  function lastPlanVersionId(): number {
    return (
      one<{ id: number | null }>("SELECT MAX(id) AS id FROM plan_versions")
        ?.id ?? 0
    );
  }

  // The project's `plans` edges become exactly these addresses: `task:N` for
  // a task Riker has, or anything parseSubject reads. Others are skipped. An
  // edge kept keeps its time and who first wrote it.
  function setPlanEdges(
    projectId: number,
    addresses: readonly string[],
    by: string,
  ): void {
    const from = projectNode(projectId);
    const want = new Map<string, SubjectRef | null>();
    for (const a of addresses) {
      const id = taskOf(a.trim());
      if (id !== null) {
        if (getTask(id)) {
          want.set(taskNode(id), null);
        }
        continue;
      }
      const ref = parseSubject(a);
      if (ref) {
        want.set(ref.key, ref);
      }
    }
    batch(() => {
      const had = all<{ to_key: string }>(
        "SELECT to_key FROM edges WHERE from_key = ? AND kind = ?",
        from,
        EdgeKind.plans,
      ).map((e) => e.to_key);
      let did = false;
      for (const key of had) {
        if (!want.has(key)) {
          did = dropEdge(from, EdgeKind.plans, key) || did;
        }
      }
      for (const [key, ref] of want) {
        if (had.includes(key)) {
          continue;
        }
        if (ref) {
          putEdge(from, EdgeKind.plans, ref, by, null);
        } else {
          run(
            "INSERT OR IGNORE INTO edges (from_key, kind, to_key, by, at) VALUES (?, ?, ?, ?, ?)",
            from,
            EdgeKind.plans,
            key,
            by,
            now(),
          );
        }
        did = true;
      }
      if (did) {
        changed();
      }
    });
  }

  // What a project's plan links now: task nodes and Subject keys.
  function planEdges(projectId: number): string[] {
    return all<{ to_key: string }>(
      "SELECT to_key FROM edges WHERE from_key = ? AND kind = ? ORDER BY at, rowid",
      projectNode(projectId),
      EdgeKind.plans,
    ).map((e) => e.to_key);
  }

  // Returns null when the message was already stored: dedupe is the first gate.
  // Its thread is a Subject from here on, and what its text links is that
  // Subject's mentions (core/edges.ts), written before triage reads it, with
  // the identities it names (core/identities.ts).
  function insertMessage(m: NewMessage): MessageRow | null {
    const exists = one<{ id: number }>(
      "SELECT id FROM messages WHERE external_id = ?",
      m.externalId,
    );
    if (exists) {
      return null;
    }
    return batch(() => {
      const id = putMessage(m);
      writeMentions(
        db,
        {
          id,
          thread_key: m.threadKey,
          body: m.body,
          received_at: m.receivedAt,
        },
        m.subjectTitle ?? null,
      );
      writeIdentities(db, {
        channel: m.channel,
        thread_key: m.threadKey,
        author: m.author,
        author_name: m.authorName,
        meta: m.meta ?? {},
        received_at: m.receivedAt,
      });
      return getMessage(id);
    });
  }

  function putMessage(m: NewMessage): number {
    return run(
      `INSERT INTO messages (channel, external_id, thread_key, subject_key, author, author_name, title, body, url, received_at, from_me, meta)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      m.channel,
      m.externalId,
      m.threadKey,
      keyOf(m.threadKey),
      m.author,
      m.authorName,
      m.title,
      m.body,
      m.url ?? null,
      m.receivedAt,
      m.fromMe ? 1 : 0,
      JSON.stringify(m.meta ?? {}),
    );
  }

  function getMessage(id: number): MessageRow | null {
    return one<MessageRow>("SELECT * FROM messages WHERE id = ?", id);
  }

  function messagesForTask(taskId: number): MessageRow[] {
    return all<MessageRow>(
      "SELECT * FROM messages WHERE task_id = ? ORDER BY received_at, id",
      taskId,
    );
  }

  // Every rail task's messages in one query, for search.
  // When someone other than the owner last wrote on each of these tasks, in
  // one query: the rail asks this of every Code Review on each write.
  function lastHeardByTask(taskIds: Iterable<number>): Map<number, string> {
    const rows = all<{ task_id: number; at: string }>(
      `SELECT task_id, MAX(received_at) AS at FROM messages
       WHERE from_me = 0 AND task_id IN (SELECT value FROM json_each(?))
       GROUP BY task_id`,
      JSON.stringify([...taskIds]),
    );
    return new Map(rows.map((r) => [r.task_id, r.at]));
  }

  function messagesForTasks(taskIds: number[]): Map<number, MessageRow[]> {
    const out = new Map<number, MessageRow[]>();
    const rows = all<MessageRow>(
      "SELECT * FROM messages WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY received_at, id",
      JSON.stringify(taskIds),
    );
    for (const m of rows) {
      if (m.task_id === null) {
        continue;
      }
      const list = out.get(m.task_id);
      if (list) {
        list.push(m);
      } else {
        out.set(m.task_id, [m]);
      }
    }
    return out;
  }

  function firstMessageOnThread(threadKey: string): MessageRow | null {
    return one<MessageRow>(
      "SELECT * FROM messages WHERE thread_key = ? ORDER BY received_at, id LIMIT 1",
      threadKey,
    );
  }

  function messagesForThread(threadKey: string): MessageRow[] {
    return all<MessageRow>(
      "SELECT * FROM messages WHERE thread_key = ? ORDER BY received_at, id",
      threadKey,
    );
  }

  // Every message on a Subject, however its thread key spelled it.
  function messagesOnSubject(key: string): MessageRow[] {
    return all<MessageRow>(
      "SELECT * FROM messages WHERE subject_key = ? ORDER BY received_at, id",
      key,
    );
  }

  function fyiMessages(sinceIso: string): MessageRow[] {
    return all<MessageRow>(
      "SELECT * FROM messages WHERE verdict = 'fyi' AND read_at IS NULL AND received_at >= ? ORDER BY received_at, id",
      sinceIso,
    );
  }

  // The Inbox's messages, newest first: the ones it shows, or the archived.
  function recentMessages(limit: number, archived = false): MessageRow[] {
    return all<MessageRow>(
      `SELECT * FROM messages
     WHERE archived_at IS ${archived ? "NOT NULL" : "NULL"}
     ORDER BY received_at DESC, id DESC LIMIT ?`,
      limit,
    );
  }

  // Takes every message and idea older than `before` (an ISO time) out of
  // the Inbox, whatever it led to. Nothing is deleted: a task, its turns,
  // its triage runs and its edges still read the rows.
  function archiveBefore(
    before: string,
    at: string,
  ): { messages: number; ideas: number } {
    // RETURNING counts the rows: run()'s changes would count the
    // table_versions triggers' writes too.
    const archive = (table: string, column: string) =>
      db
        .query(
          `UPDATE ${table} SET archived_at = ?
         WHERE archived_at IS NULL AND ${column} < ? RETURNING id`,
        )
        .all(at, before).length;
    const messages = archive("messages", "received_at");
    const ideas = archive("ideas", "created_at");
    if (messages + ideas > 0) {
      changed();
    }
    return { messages, ideas };
  }

  // Messages on the owner: one triage held for them, or one it gave up on
  // (failed, no retry left). One the worker has yet to reach is not theirs.
  // Keep in step with inbox.ts messageResult and needsAttention.
  function unplacedMessages(): number {
    return (
      one<{ n: number }>(
        `SELECT COUNT(*) AS n FROM messages
       WHERE from_me = 0 AND task_id IS NULL AND read_at IS NULL
         AND archived_at IS NULL
         AND (
           (state = 'failed' AND next_at IS NULL)
           OR (state = 'done' AND COALESCE(verdict, '') != 'fyi'
               AND COALESCE(reason, '') NOT LIKE 'a greeting%')
         )`,
      )?.n ?? 0
    );
  }

  function fileMessage(
    id: number,
    verdict: Verdict | null,
    reason: string | null,
    taskId: number | null,
  ): void {
    // Filed is placed: the worker never takes it again (the chain settles
    // its own runs after this, failed included).
    run(
      "UPDATE messages SET verdict = ?, reason = ?, task_id = ?, state = 'done', next_at = NULL WHERE id = ?",
      verdict,
      reason,
      taskId,
      id,
    );
  }

  // The owner looked at a task: its nested Subjects are seen up to now. Not
  // a change to the task, so updated_at stays.
  function markTaskSeen(taskId: number, at = now()): void {
    run("UPDATE tasks SET seen_at = ? WHERE id = ?", at, taskId);
  }

  function markMessageRead(id: number): void {
    run("UPDATE messages SET read_at = ? WHERE id = ?", now(), id);
  }

  // ── the inbox (messages as triage's work queue) ──────────────────────────

  // What the triage worker may take now, oldest first: new ones, and failed
  // ones whose retry is due. One the owner has read is theirs.
  function dueMessages(atIso: string): MessageRow[] {
    return all<MessageRow>(
      `SELECT * FROM messages
     WHERE read_at IS NULL
       AND (state = 'new' OR (state = 'failed' AND next_at IS NOT NULL))
       AND COALESCE(next_at, '') <= ?
     ORDER BY received_at, id`,
      atIso,
    );
  }

  // The moves claim: only one taker wins a row, and each take is a try.
  function claimMessage(id: number): boolean {
    const won = db
      .query(
        "UPDATE messages SET state = 'triaging', attempts = attempts + 1 WHERE id = ? AND state != 'triaging' RETURNING id",
      )
      .get(id);
    changed();
    return won != null;
  }

  // The chain's last word on a message; nextAt is when a failed one is tried
  // again, null for never.
  function settleMessage(
    id: number,
    state: MessageState,
    nextAt: string | null = null,
  ): void {
    run(
      "UPDATE messages SET state = ?, next_at = ? WHERE id = ?",
      state,
      nextAt,
      id,
    );
  }

  // At start: a message claimed by a Riker that died is new again. One Riker
  // runs per home, so every claim left is stale.
  function resetTriaging(): number {
    const rows = db
      .query(
        "UPDATE messages SET state = 'new' WHERE state = 'triaging' RETURNING id",
      )
      .all();
    if (rows.length) {
      changed();
    }
    return rows.length;
  }

  function addTurn(t: NewTurn): TurnRow {
    const id = run(
      `INSERT INTO turns (task_id, role, message_id, author, body, status, session_id, started_at, finished_at, pending)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      t.taskId,
      t.role,
      t.messageId ?? null,
      t.author ?? "",
      t.body ?? "",
      t.status ?? "done",
      t.sessionId ?? null,
      t.startedAt ?? now(),
      t.status === TurnStatus.running ? null : (t.startedAt ?? now()),
      t.pending ? 1 : 0,
    );
    return getTurn(id)!;
  }

  function pendingTurns(taskId: number): TurnRow[] {
    return all<TurnRow>(
      "SELECT * FROM turns WHERE task_id = ? AND pending = 1 ORDER BY id",
      taskId,
    );
  }

  function setPending(turnIds: number[], pending: boolean): void {
    if (turnIds.length === 0) {
      return;
    }
    run(
      `UPDATE turns SET pending = ? WHERE id IN (${turnIds.map(() => "?").join(", ")})`,
      pending ? 1 : 0,
      ...turnIds,
    );
  }

  function turnsForTasks(taskIds: number[]): Map<number, SearchTurn[]> {
    const out = new Map<number, SearchTurn[]>();
    const rows = all<SearchTurn>(
      "SELECT task_id, role, body, about, did, next FROM turns WHERE task_id IN (SELECT value FROM json_each(?)) AND role IN (?, ?) ORDER BY started_at, id",
      JSON.stringify(taskIds),
      TurnRole.you,
      TurnRole.agent,
    );
    for (const t of rows) {
      const list = out.get(t.task_id);
      if (list) {
        list.push(t);
      } else {
        out.set(t.task_id, [t]);
      }
    }
    return out;
  }

  function getTurn(id: number): TurnRow | null {
    return one<TurnRow>("SELECT * FROM turns WHERE id = ?", id);
  }

  function turnsForTask(taskId: number): TurnRow[] {
    return all<TurnRow>(
      "SELECT * FROM turns WHERE task_id = ? ORDER BY started_at, id",
      taskId,
    );
  }

  function updateTurn(id: number, patch: TurnPatch): void {
    patchRow<TurnRow>("turns", id, patch);
  }

  // Only for a turn whose work was taken back (a cancelled action's), so the
  // task reads as it did before it: nothing else points at a turn's id.
  function deleteTurn(id: number): void {
    run("DELETE FROM turns WHERE id = ?", id);
  }

  // JSON array of one-line tool steps, live while the turn runs.
  // A turn keeps its own draft; only the newest one can be sent, so a new draft
  // retires the older pending ones.
  function setTurnAction(turnId: number, action: DraftAction): void {
    const turn = getTurn(turnId);
    if (!turn) {
      return;
    }
    batch(() => {
      run(
        "UPDATE turns SET action_state = ? WHERE task_id = ? AND action_state = ? AND id != ?",
        ActionState.retired,
        turn.task_id,
        ActionState.pending,
        turnId,
      );
      updateTurn(turnId, {
        action: JSON.stringify(action),
        action_state: ActionState.pending,
      });
    });
  }

  function pendingAction(
    taskId: number,
  ): { turn: TurnRow; action: DraftAction } | null {
    const turn = one<TurnRow>(
      "SELECT * FROM turns WHERE task_id = ? AND action_state = 'pending' ORDER BY id DESC LIMIT 1",
      taskId,
    );
    if (!turn?.action) {
      return null;
    }
    return { turn, action: JSON.parse(turn.action) as DraftAction };
  }

  // Tasks a review ask filed: GitHub's review request, or the PR link triage
  // marks a review with (`markedBy`, core/pr.ts), so a tag or a Slack ask
  // counts too. The rail keeps them under Code Reviews. An ask on a PR the
  // task works on, or on one the owner opened, is not a review: GitHub sends
  // review_requested on the owner's own PR when they ask others to review it.
  // A review the owner made of their own PR (`self_reviews`) is one all the
  // same.
  function tasksFromReviewRequests(): Set<number> {
    return new Set(
      all<{ task_id: number }>(
        `WITH mine AS (
         SELECT from_key FROM edges
         WHERE kind = '${EdgeKind.identityOf}' AND state = 'confirmed'
           AND to_key IN (SELECT 'person:' || id FROM people WHERE me = 1)
       ),
       asks AS (
         SELECT task_id, lower(thread_key) AS pr,
           lower(json_extract(meta, '$.openedBy')) AS opened
         FROM messages WHERE task_id IS NOT NULL AND channel = 'github'
           AND json_extract(meta, '$.reason') = 'review_requested'
         UNION
         SELECT CAST(substr(from_key, 6) AS INTEGER), to_key, NULL FROM edges
         WHERE kind = '${EdgeKind.reviews}' AND from_key LIKE 'task:%'
       )
       SELECT DISTINCT task_id FROM asks a
       WHERE NOT EXISTS (
           SELECT 1 FROM edges w WHERE w.from_key = 'task:' || a.task_id
             AND w.kind = '${EdgeKind.worksOn}' AND w.to_key = a.pr)
         AND NOT EXISTS (
           SELECT 1 FROM edges au WHERE au.from_key = a.pr
             AND au.kind = '${EdgeKind.authoredBy}'
             AND au.to_key IN (SELECT from_key FROM mine))
         AND (a.opened IS NULL
           OR 'github:@' || a.opened NOT IN (SELECT from_key FROM mine))
       UNION
       SELECT CAST(substr(from_key, 6) AS INTEGER) FROM edges
       WHERE kind = '${EdgeKind.selfReviews}' AND from_key LIKE 'task:%'`,
      ).map((r) => r.task_id),
    );
  }

  // Who opened a PR, as identity keys: the authored_by edges ingest wrote.
  function prAuthors(prKey: string): string[] {
    return all<{ to_key: string }>(
      "SELECT to_key FROM edges WHERE from_key = ? AND kind = ?",
      prKey.toLowerCase(),
      EdgeKind.authoredBy,
    ).map((r) => r.to_key);
  }

  function tasksWithPendingAction(): Set<number> {
    return new Set(
      all<{ task_id: number }>(
        "SELECT DISTINCT task_id FROM turns WHERE action_state = 'pending'",
      ).map((r) => r.task_id),
    );
  }

  // Each task's latest action turn, running or not: the rail says where a
  // running one is, and for a while that it finished or failed.
  function latestActionTurns(): Map<number, TurnRow> {
    return new Map(
      all<TurnRow>(
        `SELECT t.* FROM turns t
       JOIN (SELECT MAX(id) AS id FROM turns WHERE role = ? GROUP BY task_id) m ON m.id = t.id`,
        TurnRole.action,
      ).map((t) => [t.task_id, t]),
    );
  }

  function retirePendingActions(taskId: number): void {
    run(
      "UPDATE turns SET action_state = ? WHERE task_id = ? AND action_state = ?",
      ActionState.retired,
      taskId,
      ActionState.pending,
    );
  }

  function createSession(s: NewSession): SessionRow {
    const at = now();
    run(
      `INSERT INTO sessions (id, task_id, kind, cwd, state, started_by, started_at, last_event_at, tmux_window)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      s.id,
      s.taskId,
      s.kind,
      s.cwd,
      AgentState.working,
      s.startedBy,
      at,
      at,
      s.tmuxWindow ?? null,
    );
    return getSession(s.id)!;
  }

  function getSession(id: string): SessionRow | null {
    return one<SessionRow>("SELECT * FROM sessions WHERE id = ?", id);
  }

  function latestSession(taskId: number): SessionRow | null {
    // rowid breaks a tie: two sessions can start in the same millisecond.
    return one<SessionRow>(
      "SELECT * FROM sessions WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
      taskId,
    );
  }

  function sessionsForTask(taskId: number): SessionRow[] {
    return all<SessionRow>(
      "SELECT * FROM sessions WHERE task_id = ? ORDER BY started_at DESC",
      taskId,
    );
  }

  // Tasks whose agent has ever been started: in a state only a run reaches,
  // or with a session on record.
  function startedTaskIds(): Set<number> {
    const marks = STARTED_STATES.map(() => "?").join(", ");
    const rows = all<{ id: number }>(
      `SELECT id FROM tasks WHERE agent_state IN (${marks})
       OR EXISTS (SELECT 1 FROM sessions s WHERE s.task_id = tasks.id)`,
      ...STARTED_STATES,
    );
    return new Set(rows.map((r) => r.id));
  }

  function liveSessions(): SessionRow[] {
    return all<SessionRow>(
      "SELECT * FROM sessions WHERE ended_at IS NULL ORDER BY started_at",
    );
  }

  function sessionForWindow(windowId: string): SessionRow | null {
    return one<SessionRow>(
      "SELECT * FROM sessions WHERE tmux_window = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1",
      windowId,
    );
  }

  function updateSession(id: string, patch: SessionPatch): void {
    patchRow<SessionRow>("sessions", id, patch, "last_event_at");
  }

  // ── notes, knowledge, ideas ──────────────────────────────────────────────

  function addNote(
    author: string,
    label: NoteLabel,
    body: string,
    taskId: number | null = null,
    forTaskId: number | null = null,
  ): NoteRow {
    const id = run(
      "INSERT INTO notes (author, label, body, task_id, for_task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      author,
      label,
      body,
      taskId,
      forTaskId,
      now(),
    );
    return getNote(id)!;
  }

  function getNote(id: number): NoteRow | null {
    return one<NoteRow>("SELECT * FROM notes WHERE id = ?", id);
  }

  // The board, newest first: a task's notes leave it when the task is done or
  // dropped (they stay on the task: notesForTask), and an open task shows its
  // latest NOTES_PER_TASK. A note on no task stays until it falls off the
  // limit. A note left on a task for its agent is that task's, not the
  // board's.
  function listNotes(limit = 100): NoteRow[] {
    return all<NoteRow>(
      `SELECT ${NOTE_COLUMNS} FROM (
       SELECT n.*, ROW_NUMBER() OVER (
         PARTITION BY COALESCE(n.task_id, -n.id)
         ORDER BY n.created_at DESC, n.id DESC
       ) AS nth
       FROM notes n LEFT JOIN tasks t ON t.id = n.task_id
       WHERE n.for_task_id IS NULL
         AND (t.id IS NULL OR t.status NOT IN ('done', 'dropped'))
     )
     WHERE nth <= ?
     ORDER BY created_at DESC, id DESC LIMIT ?`,
      NOTES_PER_TASK,
      limit,
    );
  }

  // Every note the task's agent wrote, oldest first.
  function notesForTask(taskId: number): NoteRow[] {
    return all<NoteRow>(
      "SELECT * FROM notes WHERE task_id = ? ORDER BY created_at, id",
      taskId,
    );
  }

  // The notes left on the task for its agent and not taken off, oldest first.
  function notesLeftFor(taskId: number): NoteRow[] {
    return all<NoteRow>(
      "SELECT * FROM notes WHERE for_task_id = ? AND removed_at IS NULL ORDER BY created_at, id",
      taskId,
    );
  }

  // Off the task, or (null) back on it. Kept either way, so undo can.
  function setNoteRemoved(id: number, removed: boolean): void {
    run(
      "UPDATE notes SET removed_at = ? WHERE id = ?",
      removed ? now() : null,
      id,
    );
  }

  function markNoteRead(note: NoteRow, reader: string): void {
    const readBy = noteReadBy(note);
    if (!readBy.includes(reader)) {
      run(
        "UPDATE notes SET read_by = ? WHERE id = ?",
        JSON.stringify([...readBy, reader]),
        note.id,
      );
    }
  }

  // Who has read a note, as the JSON column holds it.
  function markNotesRead(reader: string): void {
    const notes = listNotes(200);
    batch(() => {
      for (const note of notes) {
        const readBy = noteReadBy(note);
        if (note.author === reader || readBy.includes(reader)) {
          continue;
        }
        run(
          "UPDATE notes SET read_by = ? WHERE id = ?",
          JSON.stringify([...readBy, reader]),
          note.id,
        );
      }
    });
  }

  function addKnowledge(
    topic: string,
    title: string,
    body: string,
    author: string,
    parentId: number | null = null,
  ): KnowledgeRow {
    const id = run(
      "INSERT INTO hub (topic, title, body, author, parent_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      topic.trim().toLowerCase(),
      title,
      body,
      author,
      parentId,
      now(),
    );
    return one<KnowledgeRow>("SELECT * FROM hub WHERE id = ?", id)!;
  }

  // What agents read: entries the owner has not retired or merged away.
  function listKnowledge(): KnowledgeRow[] {
    return all<KnowledgeRow>(
      "SELECT * FROM hub WHERE retired_at IS NULL ORDER BY topic, created_at, id",
    );
  }

  function getKnowledge(id: number): KnowledgeRow | null {
    return one<KnowledgeRow>("SELECT * FROM hub WHERE id = ?", id);
  }

  // Out of what agents read, kept with why (and the entry it was merged into).
  function retireKnowledge(
    id: number,
    why: string,
    supersededBy: number | null = null,
  ): void {
    run(
      "UPDATE hub SET retired_at = ?, retired_why = ?, superseded_by = ? WHERE id = ? AND retired_at IS NULL",
      now(),
      why,
      supersededBy,
      id,
    );
  }

  // ── Knowledge's search index (core/knowledge-search.ts) ─────────────────

  function knowledgeFts(): boolean {
    return hasKnowledgeFts(db);
  }

  // Live entries matching an FTS5 query, best first (bm25: lower is better;
  // a title or topic hit counts more than one in the body).
  function knowledgeKeywordHits(match: string, limit: number): KnowledgeRow[] {
    return all<KnowledgeRow>(
      `SELECT h.* FROM hub_fts f JOIN hub h ON h.id = f.rowid
     WHERE hub_fts MATCH ? AND h.retired_at IS NULL
     ORDER BY bm25(hub_fts, 2.0, 3.0, 1.0) LIMIT ?`,
      match,
      limit,
    );
  }

  function knowledgeVectors(): KnowledgeVecRow[] {
    return all<KnowledgeVecRow>(
      "SELECT v.* FROM hub_vec v JOIN hub h ON h.id = v.id WHERE h.retired_at IS NULL",
    );
  }

  // Not through run(): a vector is no change anyone watches for.
  function putKnowledgeVector(
    id: number,
    model: string,
    hash: string,
    vec: Float32Array,
  ): void {
    db.query(
      "INSERT INTO hub_vec (id, model, hash, vec) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET model = excluded.model, hash = excluded.hash, vec = excluded.vec",
    ).run(
      id,
      model,
      hash,
      new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength),
    );
  }

  // An entry that says it replaces another (knowledge add --supersedes): the
  // doc pass weighs it; nothing is retired until the owner accepts.
  function knowledgeReplacing(): { id: number; replaces: number }[] {
    return all<{ id: number; replaces: number }>(
      "SELECT id, parent_id AS replaces FROM hub WHERE parent_id IS NOT NULL AND retired_at IS NULL",
    );
  }

  function addIdea(
    title: string,
    body: string,
    taskId: number | null,
  ): IdeaRow {
    const id = run(
      "INSERT INTO ideas (title, body, task_id, created_at) VALUES (?, ?, ?, ?)",
      title,
      body,
      taskId,
      now(),
    );
    return one<IdeaRow>("SELECT * FROM ideas WHERE id = ?", id)!;
  }

  function allIdeas(): IdeaRow[] {
    return all<IdeaRow>("SELECT * FROM ideas ORDER BY created_at, id");
  }

  function openIdeas(): IdeaRow[] {
    return all<IdeaRow>(
      "SELECT * FROM ideas WHERE status = 'open' ORDER BY created_at, id",
    );
  }

  // Ideas made since `since` (an ISO time), whatever the owner did with them:
  // the Advisor's record of what it already said.
  function ideasSince(since: string): IdeaRow[] {
    return all<IdeaRow>(
      "SELECT * FROM ideas WHERE created_at >= ? ORDER BY created_at, id",
      since,
    );
  }

  function ideaTasked(id: number, taskId: number): void {
    run(
      "UPDATE ideas SET status = 'tasked', made_task_id = ? WHERE id = ?",
      taskId,
      id,
    );
  }

  function setIdeaStatus(id: number, status: IdeaStatus): void {
    run("UPDATE ideas SET status = ? WHERE id = ?", status, id);
  }

  // ── doc proposals (a SYSTEM task's new text for a brain doc) ─────────────

  function addProposal(p: {
    taskId: number;
    doc: string;
    source: ProposalSource;
    base: string;
    proposed: string;
    reason?: string;
    absorbs?: string[];
  }): DocProposalRow {
    const at = now();
    const id = run(
      "INSERT INTO doc_proposals (task_id, doc, source, base, proposed, reason, absorbs, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      p.taskId,
      p.doc,
      p.source,
      p.base,
      p.proposed,
      p.reason ?? "",
      JSON.stringify(p.absorbs ?? []),
      at,
      at,
    );
    return getProposal(id)!;
  }

  function getProposal(id: number): DocProposalRow | null {
    return one<DocProposalRow>("SELECT * FROM doc_proposals WHERE id = ?", id);
  }

  function proposalsForTask(taskId: number): DocProposalRow[] {
    return all<DocProposalRow>(
      "SELECT * FROM doc_proposals WHERE task_id = ? ORDER BY id",
      taskId,
    );
  }

  function openProposalFor(
    doc: string,
    source: ProposalSource,
  ): DocProposalRow | null {
    return one<DocProposalRow>(
      "SELECT * FROM doc_proposals WHERE doc = ? AND source = ? AND status = 'open' AND task_id IN (SELECT id FROM tasks WHERE status IN ('open', 'later')) ORDER BY id DESC LIMIT 1",
      doc,
      source,
    );
  }

  function openProposals(): DocProposalRow[] {
    return all<DocProposalRow>(
      "SELECT * FROM doc_proposals WHERE status = 'open' AND task_id IN (SELECT id FROM tasks WHERE status IN ('open', 'later')) ORDER BY id",
    );
  }

  function reviseProposal(
    id: number,
    fields: {
      proposed: string;
      reason?: string;
      absorbs?: string[];
      base?: string;
    },
  ): void {
    const current = getProposal(id);
    if (!current) {
      return;
    }
    run(
      "UPDATE doc_proposals SET proposed = ?, reason = ?, absorbs = ?, base = ?, updated_at = ? WHERE id = ?",
      fields.proposed,
      fields.reason ?? current.reason,
      fields.absorbs ? JSON.stringify(fields.absorbs) : current.absorbs,
      fields.base ?? current.base,
      now(),
      id,
    );
  }

  function setProposalStatus(id: number, status: ProposalStatus): void {
    run(
      "UPDATE doc_proposals SET status = ?, updated_at = ? WHERE id = ?",
      status,
      now(),
      id,
    );
  }

  function addTriageRun(r: NewTriageRun): TriageRunRow {
    return batch(() => {
      const at = now();
      const id = run(
        "INSERT INTO triage_runs (message_id, input, verdict, rule, outcome, task_id, project_id, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        r.messageId,
        JSON.stringify(r.input),
        r.verdict === null || r.verdict === undefined
          ? null
          : JSON.stringify(r.verdict),
        r.rule,
        r.outcome,
        r.taskId,
        r.projectId,
        r.reason,
        at,
      );
      r.steps.forEach((step, seq) =>
        run(
          "INSERT INTO triage_steps (run_id, seq, rule, decision, reason, at) VALUES (?, ?, ?, ?, ?, ?)",
          id,
          seq,
          step.rule,
          step.decision,
          step.reason,
          step.at,
        ),
      );
      return one<TriageRunRow>("SELECT * FROM triage_runs WHERE id = ?", id)!;
    });
  }

  // Newest run first.
  function triageRunsFor(messageId: number): TriageRunRow[] {
    return all<TriageRunRow>(
      "SELECT * FROM triage_runs WHERE message_id = ? ORDER BY id DESC",
      messageId,
    );
  }

  function triageSteps(runId: number): TriageStepRow[] {
    return all<TriageStepRow>(
      "SELECT * FROM triage_steps WHERE run_id = ? ORDER BY seq",
      runId,
    );
  }

  // ── corrections (what LEARNED.md is taught from) ─────────────────────────

  function addCorrection(c: {
    taskId?: number | null;
    messageId?: number | null;
    what: string;
    before?: string | null;
    after?: string | null;
    note?: string | null;
  }): CorrectionRow {
    const id = run(
      "INSERT INTO corrections (task_id, message_id, what, before, after, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      c.taskId ?? null,
      c.messageId ?? null,
      c.what,
      c.before ?? null,
      c.after ?? null,
      c.note ?? null,
      now(),
    );
    return one<CorrectionRow>("SELECT * FROM corrections WHERE id = ?", id)!;
  }

  function recentCorrections(limit = 40): CorrectionRow[] {
    return all<CorrectionRow>(
      "SELECT * FROM corrections ORDER BY id DESC LIMIT ?",
      limit,
    );
  }

  // The owner's latest move of each triaged task, newest first.
  function recentProjectMoves(limit = 8): ProjectMove[] {
    return all<ProjectMove>(
      `SELECT t.title AS title, COALESCE(c.before, 'no project') AS before, COALESCE(c.after, '') AS after
     FROM corrections c JOIN tasks t ON t.id = c.task_id
     WHERE c.id IN (SELECT MAX(id) FROM corrections WHERE what = ? GROUP BY task_id)
     ORDER BY c.id DESC LIMIT ?`,
      PROJECT_MOVE,
      limit,
    );
  }

  function setCorrectionLearned(id: number, line: string): void {
    run("UPDATE corrections SET learned = ? WHERE id = ?", line, id);
  }

  // ── kv (ingest cursors, daily markers) ───────────────────────────────────

  // Cursors and markers are bookkeeping, not a change the TUI redraws for, so
  // kvSet skips `changed()` on purpose.

  function kvGet(key: string): string | null {
    return (
      one<{ value: string }>("SELECT value FROM kv WHERE key = ?", key)
        ?.value ?? null
    );
  }

  function kvSet(key: string, value: string): void {
    db.query(
      "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(key, value);
  }

  function kvDelete(key: string): void {
    db.query("DELETE FROM kv WHERE key = ?").run(key);
  }

  // ── task actions an event ran ───────────────────────────────────────────

  // True for the first claim of (task, action, event); false ever after.
  function claimActionRun(
    taskId: number,
    action: string,
    event: string,
  ): boolean {
    const won = db
      .query(
        "INSERT OR IGNORE INTO action_runs (task_id, action, event, at) VALUES (?, ?, ?, ?) RETURNING task_id",
      )
      .get(taskId, action, event, now());
    return won != null;
  }

  // A claimed run that never ran (the spend cap, a skill not found): the
  // event may run it again.
  function releaseActionRun(
    taskId: number,
    action: string,
    event: string,
  ): void {
    db.query(
      "DELETE FROM action_runs WHERE task_id = ? AND action = ? AND event = ?",
    ).run(taskId, action, event);
  }

  // Task events after an id, oldest first: what the engine turns into
  // action triggers.
  function taskEventsAfter(id: number): TaskEventRow[] {
    return db
      .query<TaskEventRow, [number]>(
        "SELECT * FROM task_events WHERE id > ? ORDER BY id LIMIT 200",
      )
      .all(id);
  }

  // An event no column change says: a start, which leaves no row of its own
  // that names who asked for it.
  function addTaskEvent(
    taskId: number,
    kind: TaskEventKind,
    detail: string | null,
  ): void {
    db.query(
      "INSERT INTO task_events (task_id, kind, detail, at) VALUES (?, ?, ?, ?)",
    ).run(taskId, kind, detail, now());
  }

  // The project's auto-start switch, and its toggle as a project event; the
  // same value again is no toggle.
  function setAutoStart(projectId: number, on: boolean): void {
    const project = getProject(projectId);
    if (!project || Boolean(project.auto_start) === on) {
      return;
    }
    batch(() => {
      updateProject(projectId, { auto_start: on ? 1 : 0 });
      run(
        "INSERT INTO project_events (project_id, kind, at) VALUES (?, ?, ?)",
        projectId,
        on ? ProjectEventKind.autoOn : ProjectEventKind.autoOff,
        now(),
      );
    });
  }

  // Done or open again by the owner's word only; a project already so is
  // left as it is, so nothing is written twice.
  function setProjectDone(projectId: number, done: boolean): boolean {
    const project = getProject(projectId);
    if (!project || Boolean(project.done_at) === done) {
      return false;
    }
    batch(() => {
      const at = now();
      updateProject(projectId, { done_at: done ? at : null });
      run(
        "INSERT INTO project_events (project_id, kind, at) VALUES (?, ?, ?)",
        projectId,
        done ? ProjectEventKind.done : ProjectEventKind.reopened,
        at,
      );
    });
    return true;
  }

  function projectEventsAfter(id: number): ProjectEventRow[] {
    return db
      .query<ProjectEventRow, [number]>(
        "SELECT * FROM project_events WHERE id > ? ORDER BY id LIMIT 200",
      )
      .all(id);
  }

  function lastProjectEventId(): number {
    return (
      one<{ id: number | null }>("SELECT MAX(id) AS id FROM project_events")
        ?.id ?? 0
    );
  }

  function lastTaskEventId(): number {
    return (
      one<{ id: number | null }>("SELECT MAX(id) AS id FROM task_events")?.id ??
      0
    );
  }

  function addSpend(row: SpendInput): void {
    run(
      "INSERT INTO spend (day, task_id, role, model, cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, session_id, session_total, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      row.day,
      row.taskId,
      row.role,
      row.model,
      row.costUsd,
      row.input,
      row.output,
      row.cacheRead,
      row.cacheWrite,
      row.sessionId ?? null,
      row.sessionTotal ?? null,
      now(),
    );
  }

  // What claude last said a session had cost in all, or null if Riker never
  // recorded it.
  function lastSessionTotal(sessionId: string): number | null {
    return (
      one<{ total: number }>(
        "SELECT session_total AS total FROM spend WHERE session_id = ? AND session_total IS NOT NULL ORDER BY id DESC LIMIT 1",
        sessionId,
      )?.total ?? null
    );
  }

  function spendOn(day: string): SpendTotal {
    return (
      one<SpendTotal>(`SELECT ${SPEND_SUMS} FROM spend WHERE day = ?`, day) ?? {
        cost: 0,
        calls: 0,
        tokens: 0,
      }
    );
  }

  function spendByRole(day: string): SpendByRole[] {
    return all<SpendByRole>(
      `SELECT role, ${SPEND_SUMS} FROM spend WHERE day = ? GROUP BY role ORDER BY cost DESC, role`,
      day,
    );
  }

  // Days on or after `from`, newest first.
  function spendByDay(from: string): SpendByDay[] {
    return all<SpendByDay>(
      `SELECT day, ${SPEND_SUMS} FROM spend WHERE day >= ? GROUP BY day ORDER BY day DESC`,
      from,
    );
  }

  // The tasks that cost most on or after `from`.
  function spendByTask(from: string, limit = 10): SpendByTask[] {
    return all<SpendByTask>(
      `SELECT task_id, ${SPEND_SUMS} FROM spend WHERE day >= ? AND task_id IS NOT NULL GROUP BY task_id ORDER BY cost DESC LIMIT ?`,
      from,
      limit,
    );
  }

  function taskSpend(taskId: number): SpendTotal {
    return (
      one<SpendTotal>(
        `SELECT ${SPEND_SUMS} FROM spend WHERE task_id = ?`,
        taskId,
      ) ?? {
        cost: 0,
        calls: 0,
        tokens: 0,
      }
    );
  }

  // ── blockers and wins ────────────────────────────────────────────────────

  function addBlocker(taskId: number, blockerId: number, by: string): void {
    run(
      "INSERT OR IGNORE INTO task_blockers (task_id, blocker_id, by, created_at) VALUES (?, ?, ?, ?)",
      taskId,
      blockerId,
      by,
      now(),
    );
  }

  // No blocker: all of them. A task left waiting on none is unblocked, an
  // event the store writes because a DELETE's trigger has no row to read
  // the time from.
  function removeBlocker(taskId: number, blockerId?: number): void {
    batch(() => {
      const removed =
        blockerId === undefined
          ? db.query("DELETE FROM task_blockers WHERE task_id = ?").run(taskId)
              .changes
          : db
              .query(
                "DELETE FROM task_blockers WHERE task_id = ? AND blocker_id = ?",
              )
              .run(taskId, blockerId).changes;
      if (removed > 0 && blockersOf(taskId).length === 0) {
        addTaskEvent(taskId, TaskEventKind.unblocked, null);
      }
      changed();
    });
  }

  function blockersOf(taskId: number): number[] {
    return all<{ blocker_id: number }>(
      "SELECT blocker_id FROM task_blockers WHERE task_id = ? ORDER BY created_at, blocker_id",
      taskId,
    ).map((r) => r.blocker_id);
  }

  function dependentsOf(blockerId: number): number[] {
    return all<{ task_id: number }>(
      "SELECT task_id FROM task_blockers WHERE blocker_id = ? ORDER BY created_at, task_id",
      blockerId,
    ).map((r) => r.task_id);
  }

  // Task id -> the tasks it waits on, for every task that waits on one.
  function allBlockers(): Map<number, number[]> {
    const out = new Map<number, number[]>();
    for (const r of all<{ task_id: number; blocker_id: number }>(
      "SELECT task_id, blocker_id FROM task_blockers ORDER BY created_at, blocker_id",
    )) {
      out.set(r.task_id, [...(out.get(r.task_id) ?? []), r.blocker_id]);
    }
    return out;
  }

  function winsOn(day: string): number[] {
    return all<{ task_id: number }>(
      "SELECT task_id FROM wins WHERE day = ? ORDER BY pinned_at, task_id",
      day,
    ).map((r) => r.task_id);
  }

  function addWin(day: string, taskId: number): void {
    run(
      "INSERT OR IGNORE INTO wins (day, task_id, pinned_at) VALUES (?, ?, ?)",
      day,
      taskId,
      now(),
    );
  }

  function removeWin(day: string, taskId: number): void {
    run("DELETE FROM wins WHERE day = ? AND task_id = ?", day, taskId);
  }

  // ── task events (the Wins tab's history) ────────────────────────────────

  // Events in [from, to), oldest first. A session's end is the journal's, not
  // the Wins history's.
  function eventsBetween(from: string, to: string): TaskEventRow[] {
    return all<TaskEventRow>(
      "SELECT * FROM task_events WHERE at >= ? AND at < ? AND kind != 'ended' ORDER BY at, id",
      from,
      to,
    );
  }

  // A task's events before `to`, oldest first: what it had come to by then.
  function eventsForTask(taskId: number, to: string): TaskEventRow[] {
    return all<TaskEventRow>(
      "SELECT * FROM task_events WHERE task_id = ? AND at < ? ORDER BY at, id",
      taskId,
      to,
    );
  }

  // The owner's and the agents' turns per task in [from, to).
  function turnCountsBetween(
    from: string,
    to: string,
  ): { task_id: number; role: TurnRole; n: number; last: string }[] {
    return all(
      "SELECT task_id, role, COUNT(*) AS n, MAX(started_at) AS last FROM turns WHERE started_at >= ? AND started_at < ? AND role IN ('you', 'agent') GROUP BY task_id, role",
      from,
      to,
    );
  }

  function turnsForTaskBetween(
    taskId: number,
    from: string,
    to: string,
  ): TurnRow[] {
    return all<TurnRow>(
      "SELECT * FROM turns WHERE task_id = ? AND started_at >= ? AND started_at < ? ORDER BY started_at, id",
      taskId,
      from,
      to,
    );
  }

  function movesBetween(from: string, to: string): MoveRow[] {
    return all<MoveRow>(
      "SELECT * FROM moves WHERE created_at >= ? AND created_at < ? ORDER BY created_at, id",
      from,
      to,
    );
  }

  function taskSpendOn(taskId: number, day: string): SpendTotal {
    return (
      one<SpendTotal>(
        `SELECT ${SPEND_SUMS} FROM spend WHERE task_id = ? AND day = ?`,
        taskId,
        day,
      ) ?? {
        cost: 0,
        calls: 0,
        tokens: 0,
      }
    );
  }

  // Task id -> its PR's last read state, for every task with one.
  // Every task's edge to a PR (works on, reviews, a PR link), oldest first,
  // with the PR's last read.
  function taskPrEdges(): {
    task_id: number;
    kind: EdgeKind;
    key: string;
    url: string | null;
    source: string;
    type: SubjectType;
    status: PrStatusRow | null;
  }[] {
    const rows = all<{
      task_id: number;
      kind: EdgeKind;
      key: string;
      url: string | null;
      source: string;
      type: SubjectType;
    }>(
      `SELECT CAST(substr(e.from_key, 6) AS INTEGER) AS task_id, e.kind, s.key, s.url, s.source, s.type
     FROM edges e JOIN subjects s ON s.key = e.to_key
     WHERE e.from_key LIKE 'task:%'
       AND ((e.kind IN (${HOLDS}, '${EdgeKind.selfReviews}')
             AND s.type IN ('pr', 'issue-or-pr'))
         OR (e.kind = '${EdgeKind.refs}' AND s.type = 'pr'))
     ORDER BY e.at, e.rowid`,
    );
    const statuses = new Map(
      all<PrStatusRow>("SELECT * FROM pr_status").map((r) => [
        r.subject_key,
        r,
      ]),
    );
    return rows.map((r) => ({ ...r, status: statuses.get(r.key) ?? null }));
  }

  // Every task's followed Slack threads (follows edges), oldest first, with
  // the first message on the thread (what it is about) and the last one (who
  // spoke last, and when). A thread no message has reached yet has neither.
  function taskFollowedThreads(): {
    task_id: number;
    key: string;
    url: string | null;
    title: string | null;
    first_title: string | null;
    first_body: string | null;
    first_author: string | null;
    last_at: string | null;
    last_author: string | null;
    last_from_me: number | null;
  }[] {
    return all(
      `SELECT CAST(substr(e.from_key, 6) AS INTEGER) AS task_id, s.key, s.url, s.title,
       f.title AS first_title, f.body AS first_body, f.author_name AS first_author,
       l.received_at AS last_at, l.author_name AS last_author, l.from_me AS last_from_me
     FROM edges e JOIN subjects s ON s.key = e.to_key
     LEFT JOIN messages f ON f.id = (
       SELECT id FROM messages WHERE thread_key = s.key
       ORDER BY received_at, id LIMIT 1)
     LEFT JOIN messages l ON l.id = (
       SELECT id FROM messages WHERE thread_key = s.key
       ORDER BY received_at DESC, id DESC LIMIT 1)
     WHERE e.from_key LIKE 'task:%' AND e.kind = '${EdgeKind.follows}'
       AND s.source = 'slack'
     ORDER BY e.at, e.rowid`,
    );
  }

  // ── task status (the row-level half; lifecycle.ts owns the agent's side) ─

  // A task made --from another reports back to it when it ends, so whoever
  // made it (a project lead, an agent) can see the result and decide what next.
  function tellFromTask(
    task: TaskRow,
    what: string,
    result: string | null,
  ): void {
    if (!task.from_task_id || !getTask(task.from_task_id)) {
      return;
    }
    addTurn({
      taskId: task.from_task_id,
      role: TurnRole.trigger,
      body: `${taskRef(task.id)} ${what}: ${task.title}${result ? `\nResult: ${result}` : ""}`,
    });
  }

  function reopen(taskId: number): void {
    batch(() => {
      updateTask(taskId, {
        status: TaskStatus.open,
        closed_at: null,
        closed_by: null,
        remind_at: null,
      });
      cancelTimers(taskId, [TimerKind.remind]);
    });
  }

  // Put away until a day: the task's one reminder is a timer (core/timers.ts),
  // and remind_at says the day on the task for the rail.
  function remindAt(taskId: number, at: string, by = "you"): void {
    batch(() => {
      updateTask(taskId, { status: TaskStatus.later, remind_at: at });
      cancelTimers(taskId, [TimerKind.remind]);
      addTimer({ taskId, kind: TimerKind.remind, dueAt: at, by });
    });
  }

  function addTimer(t: NewTimer): TimerRow {
    const id = run(
      `INSERT INTO timers (task_id, kind, due_at, rule, note, by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
      t.taskId,
      t.kind,
      t.dueAt,
      t.rule ?? null,
      t.note ?? "",
      t.by,
      now(),
    );
    return getTimer(id)!;
  }

  function getTimer(id: number): TimerRow | null {
    return one<TimerRow>("SELECT * FROM timers WHERE id = ?", id);
  }

  // A task's timers still to fire, soonest first.
  function timersForTask(taskId: number): TimerRow[] {
    return all<TimerRow>(
      "SELECT * FROM timers WHERE task_id = ? AND state = 'pending' ORDER BY due_at, id",
      taskId,
    );
  }

  // Every timer still to fire, soonest first.
  function pendingTimers(limit = 100): TimerRow[] {
    return all<TimerRow>(
      "SELECT * FROM timers WHERE state = 'pending' ORDER BY due_at, id LIMIT ?",
      limit,
    );
  }

  function dueTimers(at: string): TimerRow[] {
    return all<TimerRow>(
      "SELECT * FROM timers WHERE state = 'pending' AND due_at <= ? ORDER BY due_at, id",
      at,
    );
  }

  // A fired timer: done, or (a schedule) due again at its next time.
  function firedTimer(id: number, at: string, next: string | null): void {
    if (next) {
      run(
        "UPDATE timers SET due_at = ?, fired_at = ? WHERE id = ?",
        next,
        at,
        id,
      );
    } else {
      run(
        "UPDATE timers SET state = 'done', fired_at = ? WHERE id = ?",
        at,
        id,
      );
    }
  }

  function setTimerState(id: number, state: TimerState): void {
    run("UPDATE timers SET state = ? WHERE id = ?", state, id);
  }

  // A pending timer moved to another time (and a schedule to another rule).
  function retimeTimer(id: number, dueAt: string, rule: string | null): void {
    run(
      "UPDATE timers SET due_at = ?, rule = ? WHERE id = ? AND state = 'pending'",
      dueAt,
      rule,
      id,
    );
  }

  // Fired timers the owner has not opened since, newest first: each is one
  // line of the rail's Due.
  function ringingTimerMessages(): MessageRow[] {
    return all<MessageRow>(
      `SELECT * FROM messages
       WHERE channel = 'timer' AND read_at IS NULL AND task_id IS NOT NULL
       ORDER BY received_at DESC, id DESC`,
    );
  }

  // Tasks a timer fired on that the owner has not opened since (its message
  // unread): the rail's Due section. Task id -> when the latest fired.
  function ringingTimers(): Map<number, string> {
    const rows = all<{ task_id: number; at: string }>(
      `SELECT task_id, MAX(received_at) AS at FROM messages
     WHERE channel = 'timer' AND read_at IS NULL AND task_id IS NOT NULL
     GROUP BY task_id`,
    );
    return new Map(rows.map((r) => [r.task_id, r.at]));
  }

  // The owner opened the task: its fired timers stop ringing.
  function silenceTimers(taskId: number): number {
    const ids = all<{ id: number }>(
      "SELECT id FROM messages WHERE channel = 'timer' AND task_id = ? AND read_at IS NULL",
      taskId,
    );
    for (const { id } of ids) {
      markMessageRead(id);
    }
    return ids.length;
  }

  // Cancels a task's pending timers of these kinds; returns how many.
  function cancelTimers(taskId: number, kinds: readonly TimerKind[]): number {
    const ids = all<{ id: number }>(
      `SELECT id FROM timers WHERE task_id = ? AND state = 'pending'
     AND kind IN (SELECT value FROM json_each(?))`,
      taskId,
      JSON.stringify(kinds),
    );
    for (const { id } of ids) {
      setTimerState(id, TimerState.cancelled);
    }
    return ids.length;
  }

  // ── moves ────────────────────────────────────────────────────────────────

  function enqueueMove(
    verb: string,
    args: Record<string, string>,
    askedBy: string,
  ): MoveRow {
    const id = run(
      "INSERT INTO moves (verb, args, asked_by, created_at) VALUES (?, ?, ?, ?)",
      verb,
      JSON.stringify(args),
      askedBy,
      now(),
    );
    return getMove(id)!;
  }

  function getMove(id: number): MoveRow | null {
    return one<MoveRow>("SELECT * FROM moves WHERE id = ?", id);
  }

  function pendingMoves(): MoveRow[] {
    return all<MoveRow>(
      "SELECT * FROM moves WHERE status = 'pending' ORDER BY id",
    );
  }

  // Only one claimer wins, so a move never runs twice. Whether this UPDATE won
  // is read from RETURNING, not `.changes`: bun 1.3 counts the rows the
  // table_versions trigger changed there too, so a won claim said 2 (#6).
  function claimMove(id: number): boolean {
    const won = db
      .query(
        "UPDATE moves SET status = 'running' WHERE id = ? AND status = 'pending' RETURNING id",
      )
      .get(id);
    changed();
    return won != null;
  }

  function finishMove(id: number, ok: boolean, result: string): void {
    run(
      "UPDATE moves SET status = ?, result = ?, finished_at = ? WHERE id = ?",
      ok ? MoveStatus.done : MoveStatus.failed,
      result,
      now(),
      id,
    );
  }

  // A move nobody picked up is failed, not left to run whenever Riker next starts.
  function abandonMove(id: number, why: string): boolean {
    const abandoned = db
      .query(
        "UPDATE moves SET status = 'failed', result = ?, finished_at = ? WHERE id = ? AND status = 'pending' RETURNING id",
      )
      .get(why, now(), id);
    changed();
    return abandoned != null;
  }

  function addDigest(d: DigestInput): DigestRow {
    const id = run(
      `INSERT INTO digests (task_id, session_id, at, by, outcome, goals, did, decisions, learned, next, blocked, questions, links, knowledge, covers_to)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      d.task_id,
      d.session_id,
      d.at ?? now(),
      d.by,
      d.outcome,
      d.goals,
      d.did,
      d.decisions,
      d.learned,
      d.next,
      d.blocked,
      d.questions,
      d.links,
      d.knowledge,
      d.covers_to,
    );
    return one<DigestRow>("SELECT * FROM digests WHERE id = ?", id)!;
  }

  function getDigest(id: number): DigestRow | null {
    return one<DigestRow>("SELECT * FROM digests WHERE id = ?", id);
  }

  // A session's digests, newest first.
  function digestsForSession(sessionId: string): DigestRow[] {
    return all<DigestRow>(
      "SELECT * FROM digests WHERE session_id = ? ORDER BY id DESC",
      sessionId,
    );
  }

  // Some project has an open manager: its plan's steps are written up.
  function anyOpenManager(): boolean {
    return (
      one<{ x: number }>(
        "SELECT 1 AS x FROM tasks WHERE kind = 'manager' AND status = 'open' LIMIT 1",
      ) !== null
    );
  }

  // Some project or task has its journal or story turned on by hand.
  function anyDigestSwitchOn(): boolean {
    return (
      one<{ x: number }>(
        "SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM projects WHERE journal = 1 OR story = 1) OR EXISTS (SELECT 1 FROM tasks WHERE story = 1)",
      ) !== null
    );
  }

  // The session's end before event `beforeId`: where its next run began.
  function sessionEndedBefore(
    sessionId: string,
    beforeId: number,
  ): TaskEventRow | null {
    return one<TaskEventRow>(
      "SELECT * FROM task_events WHERE kind = 'ended' AND detail = ? AND id < ? ORDER BY id DESC LIMIT 1",
      sessionId,
      beforeId,
    );
  }

  function latestDigest(taskId: number): DigestRow | null {
    return one<DigestRow>(
      "SELECT * FROM digests WHERE task_id = ? ORDER BY id DESC LIMIT 1",
      taskId,
    );
  }

  function nextStepRows(): NextStepRow[] {
    return all<NextStepRow>(
      `SELECT t.id AS task_id, t.title, t.agent_state, t.merged_at,
              t.next_step, t.next_step_from,
              d.id AS digest_id, d.at AS digest_at, d.did AS digest_did,
              d.next AS digest_next, d.blocked AS digest_blocked,
              d.questions AS digest_questions,
              n.id AS note_id, n.created_at AS note_at, n.body AS note_body,
              u.id AS turn_id, u.did AS turn_did, u.next AS turn_next
       FROM tasks t
       LEFT JOIN digests d ON d.id = (
         SELECT id FROM digests WHERE task_id = t.id ORDER BY id DESC LIMIT 1)
       LEFT JOIN (
         SELECT COALESCE(for_task_id, task_id) AS about, MAX(id) AS id
         FROM notes WHERE removed_at IS NULL GROUP BY about
       ) last ON last.about = t.id
       LEFT JOIN notes n ON n.id = last.id
       LEFT JOIN turns u ON u.id = (
         SELECT id FROM turns WHERE role = ? AND task_id = t.id AND status = ?
         ORDER BY id DESC LIMIT 1)
       WHERE t.status = 'open' AND t.kind NOT IN ('home', 'manager')`,
      TurnRole.agent,
      TurnStatus.done,
    );
  }

  // Leaves updated_at alone: nothing happened to the task.
  function setNextStep(taskId: number, step: string, from: string): void {
    run(
      "UPDATE tasks SET next_step = ?, next_step_from = ? WHERE id = ?",
      step,
      from,
      taskId,
    );
  }

  function addStory(v: StoryInput): StoryRow {
    const id = run(
      `INSERT INTO stories (task_id, digest_id, at, by, goals, now, decisions, blocked, next, questions, pinned)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      v.task_id,
      v.digest_id,
      v.at ?? now(),
      v.by,
      v.goals,
      v.now,
      v.decisions,
      v.blocked,
      v.next,
      v.questions,
      v.pinned,
    );
    return one<StoryRow>("SELECT * FROM stories WHERE id = ?", id)!;
  }

  // The current version of a task's story: its newest.
  function currentStory(taskId: number): StoryRow | null {
    return one<StoryRow>(
      "SELECT * FROM stories WHERE task_id = ? ORDER BY id DESC LIMIT 1",
      taskId,
    );
  }

  // Every version, newest first.
  function storiesFor(taskId: number): StoryRow[] {
    return all<StoryRow>(
      "SELECT * FROM stories WHERE task_id = ? ORDER BY id DESC",
      taskId,
    );
  }
  // Bumps when another connection commits; the TUI polls it to know when to
  // re-read without watching files.
  function dataVersion(): number {
    const row = db.query("PRAGMA data_version").get() as {
      data_version: number;
    };
    return row.data_version;
  }

  function tableVersions(): Record<Table, number> {
    const rows = db.query("SELECT name, v FROM table_versions").all() as {
      name: Table;
      v: number;
    }[];
    const out = {} as Record<Table, number>;
    for (const table of TABLES) {
      out[table] = 0;
    }
    for (const row of rows) {
      out[row.name] = row.v;
    }
    return out;
  }

  // One table's counter: cheap enough to ask on every short tick.
  function tableVersion(table: Table): number {
    const row = db
      .query("SELECT v FROM table_versions WHERE name = ?")
      .get(table) as { v: number } | null;
    return row?.v ?? 0;
  }

  return {
    db,
    now,
    dataVersion,
    tableVersions,
    tableVersion,
    onChange,
    changed,
    batch,
    createTask,
    getTask,
    listTasks,
    agentStates,
    closedTasks,
    openTasks,
    workingTaskIds,
    homeTask,
    managerOf,
    ensureManager,
    openTaskForThread,
    openTaskWith,
    lastTaskForThread,
    holderOf,
    tasksWithEdge,
    edgesOfTask,
    subject,
    subjectsOfTask,
    mentionedBy,
    related,
    addEdge,
    takeOver,
    removeEdge,
    unlinkSubject,
    addSelfReview,
    dropReview,
    linkedThreads,
    linksForTask,
    taskLink,
    hasBranchTasks,
    updateTask,
    tasksWithRepo,
    tasksForProject,
    prStatus,
    setPrStatus,
    markPrStale,
    setPrReviews,
    reviewsByPr,
    reviewsOfPr,
    reviewNode,
    reviewsSince,
    setReviewsSince,
    commentsSince,
    setCommentsSince,
    addPrComments,
    prComment,
    unsettledReviews,
    unsettledComments,
    reviewSend,
    skipSends,
    putSend,
    sendsTo,
    markSendsRead,
    taskForBranch,
    openTaskForBranch,
    createProject,
    getProject,
    documentSources,
    projectsById,
    listProjects,
    updateProject,
    addProjectRepo,
    removeProjectRepo,
    deleteProject,
    archiveProject,
    addProjectEdge,
    removeProjectEdge,
    linksForProject,
    projectLink,
    latestPlanVersion,
    planVersion,
    addPlanVersion,
    planVersionsAfter,
    lastPlanVersionId,
    setPlanEdges,
    planEdges,
    insertMessage,
    getMessage,
    messagesForTask,
    lastHeardByTask,
    messagesForTasks,
    firstMessageOnThread,
    messagesForThread,
    messagesOnSubject,
    fyiMessages,
    recentMessages,
    archiveBefore,
    unplacedMessages,
    fileMessage,
    markTaskSeen,
    markMessageRead,
    dueMessages,
    claimMessage,
    settleMessage,
    resetTriaging,
    addTurn,
    pendingTurns,
    setPending,
    turnsForTasks,
    getTurn,
    turnsForTask,
    updateTurn,
    deleteTurn,
    setTurnAction,
    pendingAction,
    tasksFromReviewRequests,
    prAuthors,
    tasksWithPendingAction,
    latestActionTurns,
    retirePendingActions,
    createSession,
    getSession,
    latestSession,
    sessionsForTask,
    startedTaskIds,
    liveSessions,
    sessionForWindow,
    updateSession,
    addNote,
    getNote,
    listNotes,
    notesForTask,
    notesLeftFor,
    setNoteRemoved,
    markNoteRead,
    markNotesRead,
    addKnowledge,
    listKnowledge,
    getKnowledge,
    retireKnowledge,
    knowledgeFts,
    knowledgeKeywordHits,
    knowledgeVectors,
    putKnowledgeVector,
    knowledgeReplacing,
    addIdea,
    allIdeas,
    openIdeas,
    ideasSince,
    ideaTasked,
    setIdeaStatus,
    addProposal,
    getProposal,
    proposalsForTask,
    openProposalFor,
    openProposals,
    reviseProposal,
    setProposalStatus,
    addTriageRun,
    triageRunsFor,
    triageSteps,
    addCorrection,
    recentCorrections,
    recentProjectMoves,
    setCorrectionLearned,
    kvGet,
    kvSet,
    kvDelete,
    claimActionRun,
    releaseActionRun,
    taskEventsAfter,
    addTaskEvent,
    setAutoStart,
    setProjectDone,
    projectEventsAfter,
    lastProjectEventId,
    lastTaskEventId,
    addSpend,
    lastSessionTotal,
    spendOn,
    spendByRole,
    spendByDay,
    spendByTask,
    taskSpend,
    addBlocker,
    removeBlocker,
    blockersOf,
    dependentsOf,
    allBlockers,
    winsOn,
    addWin,
    removeWin,
    eventsBetween,
    eventsForTask,
    turnCountsBetween,
    turnsForTaskBetween,
    movesBetween,
    taskSpendOn,
    taskPrEdges,
    taskFollowedThreads,
    tellFromTask,
    reopen,
    remindAt,
    addTimer,
    getTimer,
    timersForTask,
    pendingTimers,
    dueTimers,
    firedTimer,
    setTimerState,
    retimeTimer,
    ringingTimerMessages,
    ringingTimers,
    silenceTimers,
    cancelTimers,
    enqueueMove,
    getMove,
    pendingMoves,
    claimMove,
    finishMove,
    abandonMove,
    addDigest,
    getDigest,
    digestsForSession,
    anyOpenManager,
    anyDigestSwitchOn,
    sessionEndedBefore,
    latestDigest,
    nextStepRows,
    setNextStep,
    addStory,
    currentStory,
    storiesFor,
  };
}

export type Store = ReturnType<typeof makeStore>;
