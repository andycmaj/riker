// The one SQLite file. WAL so the TUI can read while agent hooks (separate
// `riker hook` processes) write; `PRAGMA data_version` tells the TUI when anyone
// else has committed.

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { EDGES_SCHEMA, EdgeKind, HOLDING } from "./edges";
import { PEOPLE_SCHEMA } from "./identities";
import { maybePr, parseSubject } from "./subjects";
import { paths, ensureHome } from "./paths";
import { costBefore } from "./session-log";

// The last read of each PR a task holds (checks, reviews, state), by its
// Subject, for the rail and the Canvas's header. core/pr.ts finds a task's
// PRs; @riker/github refreshes the rows.
const PR_STATUS = `CREATE TABLE IF NOT EXISTS pr_status (
  subject_key TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  url TEXT NOT NULL,
  state TEXT NOT NULL,
  checks TEXT NOT NULL,
  review TEXT NOT NULL,
  mergeable TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  error TEXT,
  queue TEXT NOT NULL DEFAULT 'none',
  queue_position INTEGER,
  queue_reason TEXT,
  base TEXT
);`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  priority TEXT NOT NULL DEFAULT 'regular',
  priority_pinned INTEGER NOT NULL DEFAULT 0,
  remind_at TEXT,
  waiting_on TEXT,
  repo TEXT,
  thread_key TEXT,
  channel TEXT NOT NULL DEFAULT 'owner',
  url TEXT,
  agent_state TEXT NOT NULL DEFAULT 'none',
  agent_says TEXT,
  queue_reason TEXT,
  triage_reason TEXT,
  unread_result INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT,
  closed_by TEXT
);
CREATE INDEX IF NOT EXISTS tasks_thread ON tasks(thread_key);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  external_id TEXT NOT NULL UNIQUE,
  thread_key TEXT NOT NULL,
  author TEXT NOT NULL,
  author_name TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  url TEXT,
  received_at TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id),
  verdict TEXT,
  reason TEXT,
  read_at TEXT,
  from_me INTEGER NOT NULL DEFAULT 0,
  meta TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'new',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT
);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_key);
CREATE INDEX IF NOT EXISTS messages_task ON messages(task_id);

CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  role TEXT NOT NULL,
  message_id INTEGER,
  author TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  about TEXT,
  did TEXT,
  next TEXT,
  action TEXT,
  action_state TEXT,
  action_result TEXT,
  steps TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'done',
  session_id TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS turns_task ON turns(task_id);
-- Each task's latest action turn (store.latestActionTurns) without reading
-- every turn: the rail asks on every redraw.
CREATE INDEX IF NOT EXISTS turns_role_task ON turns(role, task_id, id);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  kind TEXT NOT NULL,
  cwd TEXT NOT NULL,
  state TEXT NOT NULL,
  says TEXT,
  last_tool TEXT,
  started_by TEXT NOT NULL DEFAULT 'riker',
  started_at TEXT NOT NULL,
  last_event_at TEXT NOT NULL,
  ended_at TEXT,
  result TEXT
);
CREATE INDEX IF NOT EXISTS sessions_task ON sessions(task_id);

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author TEXT NOT NULL,
  label TEXT NOT NULL,
  body TEXT NOT NULL,
  task_id INTEGER,
  for_task_id INTEGER,
  read_by TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  removed_at TEXT
);

-- Knowledge (the Board tab); the table kept its old name.
CREATE TABLE IF NOT EXISTS hub (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  topic TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  author TEXT NOT NULL,
  parent_id INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ideas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  task_id INTEGER,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS corrections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER,
  message_id INTEGER,
  what TEXT NOT NULL,
  before TEXT,
  after TEXT,
  note TEXT,
  learned TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  tmux_session TEXT NOT NULL,
  repos TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  solo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);

-- Outcomes a project's tasks added up to, each named by tasks.goal_id. A
-- project's plan says this now: nothing reads or writes either, kept until
-- a migration drops them.
CREATE TABLE IF NOT EXISTS project_goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  met_at TEXT
);
CREATE INDEX IF NOT EXISTS project_goals_project ON project_goals(project_id);

-- Each text a project's plan file held, numbered per project from 1. The
-- file is the plan; these are what a write is checked against and what a
-- revert puts back (docs/plans-design.md).
CREATE TABLE IF NOT EXISTS plan_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  n INTEGER NOT NULL,
  text TEXT NOT NULL,
  by TEXT NOT NULL,
  at TEXT NOT NULL,
  -- The earlier version this one put back (plan revert).
  reverts INTEGER,
  UNIQUE (project_id, n)
);

-- What happened to a project that is not one of its tasks': the owner
-- turning auto-start on or off (store.setAutoStart). The journal reads it.
CREATE TABLE IF NOT EXISTS project_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  kind TEXT NOT NULL,
  detail TEXT,
  at TEXT NOT NULL
);

-- Moves asked for from another process (riker-tools, run by the Assistant or
-- an agent). The engine claims each one, runs it, and writes the result back.
CREATE TABLE IF NOT EXISTS moves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  verb TEXT NOT NULL,
  args TEXT NOT NULL DEFAULT '{}',
  asked_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  result TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS moves_status ON moves(status);

${PR_STATUS}

CREATE TABLE IF NOT EXISTS doc_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  doc TEXT NOT NULL,
  source TEXT NOT NULL,
  base TEXT NOT NULL,
  proposed TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  absorbs TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- A task waiting on other tasks. A row goes when its blocker is done or
-- dropped (lifecycle.blockerResolved).
CREATE TABLE IF NOT EXISTS task_blockers (
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  blocker_id INTEGER NOT NULL REFERENCES tasks(id),
  by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, blocker_id)
);
CREATE INDEX IF NOT EXISTS task_blockers_blocker ON task_blockers(blocker_id);

-- The day's Wins: up to five tasks the owner pinned for that (local) day.
CREATE TABLE IF NOT EXISTS wins (
  day TEXT NOT NULL,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  pinned_at TEXT NOT NULL,
  PRIMARY KEY (day, task_id)
);

-- What triage did with a message, one run per pass of the chain (a re-run
-- adds one): what the rules saw, the model's verdict if one was asked, and
-- every rule in order with what it decided.
CREATE TABLE IF NOT EXISTS triage_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL REFERENCES messages(id),
  input TEXT NOT NULL DEFAULT '{}',
  verdict TEXT,
  rule TEXT NOT NULL,
  outcome TEXT,
  task_id INTEGER,
  project_id INTEGER,
  reason TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS triage_runs_message ON triage_runs(message_id);

CREATE TABLE IF NOT EXISTS triage_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES triage_runs(id),
  seq INTEGER NOT NULL,
  rule TEXT NOT NULL,
  decision TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS triage_steps_run ON triage_steps(run_id, seq);

-- What each headless model call cost (core/spend.ts): one row per call, by
-- the owner's local day, the task it was for (none for triage, the Advisor)
-- and the role that made it. Coding agents in tmux are not here.
CREATE TABLE IF NOT EXISTS spend (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL,
  task_id INTEGER,
  role TEXT NOT NULL,
  model TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  -- A persisted session's id and claude's total for it after this call: a
  -- resumed call reports the session's whole total, so its row costs the
  -- difference from the last one.
  session_id TEXT,
  session_total REAL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS spend_day ON spend(day);
CREATE INDEX IF NOT EXISTS spend_task ON spend(task_id);

-- What happened to a task, one row per change, kept after the task's own
-- columns move on (a reopen clears closed_at). Triggers write it
-- (recordEvents), so every writer in every process is heard. The Wins tab
-- reads a day of it.
CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  kind TEXT NOT NULL,
  detail TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS task_events_at ON task_events(at);
CREATE INDEX IF NOT EXISTS task_events_task ON task_events(task_id);

-- When something is due on a task (core/timers.ts): a follow-up, a schedule
-- or a reminder. The engine's tick turns each due one into a message on the
-- inbox and marks it done or moves it to its next time, in one write.
CREATE TABLE IF NOT EXISTS timers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  kind TEXT NOT NULL,
  due_at TEXT NOT NULL,
  rule TEXT,
  note TEXT NOT NULL DEFAULT '',
  by TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  fired_at TEXT
);
CREATE INDEX IF NOT EXISTS timers_due ON timers(state, due_at);
CREATE INDEX IF NOT EXISTS timers_task ON timers(task_id);

-- Comments on the PRs tasks work on that open no review: in the PR's
-- conversation, and replies in inline threads.
CREATE TABLE IF NOT EXISTS pr_comments (
  key TEXT PRIMARY KEY,
  pr_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  author TEXT NOT NULL,
  bot INTEGER NOT NULL,
  trusted INTEGER NOT NULL,
  body TEXT NOT NULL,
  path TEXT,
  line INTEGER,
  url TEXT,
  at TEXT NOT NULL
);

-- Each review and comment settled once: sent to a task's agent, or skipped
-- (core/review-forward.ts). The key is the review's Subject or the comment.
CREATE TABLE IF NOT EXISTS review_sends (
  key TEXT PRIMARY KEY,
  task_id INTEGER REFERENCES tasks(id),
  by TEXT NOT NULL,
  at TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  read_at TEXT
);

-- A task action an event ran by itself, once per task, action and event,
-- so a re-triaged message or a reopen-and-close does not run it again.
CREATE TABLE IF NOT EXISTS action_runs (
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  action TEXT NOT NULL,
  event TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (task_id, action, event)
);

-- A finished session written up once: the project journal and the task's
-- story read it (core/digests.ts).
CREATE TABLE IF NOT EXISTS digests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  session_id TEXT,
  at TEXT NOT NULL,
  by TEXT NOT NULL,
  outcome TEXT NOT NULL,
  goals TEXT NOT NULL DEFAULT '',
  did TEXT NOT NULL DEFAULT '',
  decisions TEXT NOT NULL DEFAULT '',
  learned TEXT NOT NULL DEFAULT '',
  next TEXT NOT NULL DEFAULT '',
  blocked TEXT NOT NULL DEFAULT '',
  questions TEXT NOT NULL DEFAULT '',
  links TEXT NOT NULL DEFAULT '{}',
  knowledge TEXT NOT NULL DEFAULT '[]',
  covers_to INTEGER
);
CREATE INDEX IF NOT EXISTS digests_task ON digests(task_id);
CREATE INDEX IF NOT EXISTS digests_session ON digests(session_id);

-- A project mirrored to a tracker outside Riker (core/sync.ts): one row
-- per bound project, made only by the owner's approval of a proposal.
-- settings is the approved SyncSettings JSON; item_url an item the
-- binding adopted instead of making one.
CREATE TABLE IF NOT EXISTS sync_bindings (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id),
  target TEXT NOT NULL,
  settings TEXT NOT NULL,
  item_url TEXT,
  bound_at TEXT NOT NULL
);

-- A binding drafted for the owner's approval, shown on its System task.
CREATE TABLE IF NOT EXISTS sync_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  task_id INTEGER REFERENCES tasks(id),
  settings TEXT NOT NULL,
  item_url TEXT,
  state TEXT NOT NULL DEFAULT 'open',
  by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT
);

-- One item a target keeps: subject is p<project id> for the project's
-- own item, t<task id> for a task's. hashes holds a hash per field as
-- last written, so only a changed field goes out; pick the state a
-- model chose from a list, kept until the task's state moves.
CREATE TABLE IF NOT EXISTS sync_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target TEXT NOT NULL,
  subject TEXT NOT NULL,
  project_id INTEGER REFERENCES projects(id),
  remote_id TEXT,
  url TEXT,
  place TEXT,
  hashes TEXT NOT NULL DEFAULT '{}',
  pick TEXT,
  synced_at TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT,
  UNIQUE (target, subject)
);
CREATE INDEX IF NOT EXISTS sync_items_project ON sync_items(project_id);

-- A task's story, one row per version, newest is current (core/story.ts).
CREATE TABLE IF NOT EXISTS stories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  digest_id INTEGER REFERENCES digests(id),
  at TEXT NOT NULL,
  by TEXT NOT NULL,
  goals TEXT NOT NULL DEFAULT '',
  now TEXT NOT NULL DEFAULT '',
  decisions TEXT NOT NULL DEFAULT '',
  blocked TEXT NOT NULL DEFAULT '',
  next TEXT NOT NULL DEFAULT '',
  questions TEXT NOT NULL DEFAULT '',
  pinned TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS stories_task ON stories(task_id);
`;

// The shape of riker.db this Riker writes, bumped by a migration an older
// Riker cannot live with (pr_status by Subject is 1; links and threads as
// edges only, with task_threads, task_links and project_links gone, is 2).
// A database stamped
// newer than this is refused before anything writes to it, so an older
// Riker says so instead of failing write by write.
export const SCHEMA_VERSION = 2;
export const SCHEMA_KEY = "schema.version";

export class NewerSchema extends Error {}

export function schemaVersion(db: Database): number {
  const row = db
    .query("SELECT value FROM kv WHERE key = ?")
    .get(SCHEMA_KEY) as {
    value: string;
  } | null;
  return row ? Number(row.value) || 0 : 0;
}

function refuseNewer(db: Database): void {
  const found = schemaVersion(db);
  if (found > SCHEMA_VERSION) {
    throw new NewerSchema(
      `riker.db was opened by a newer Riker (schema ${found}; this one knows ${SCHEMA_VERSION}). Upgrade Riker, or restore a backup of riker.db.`,
    );
  }
}

function stampSchema(db: Database): void {
  if (schemaVersion(db) < SCHEMA_VERSION) {
    db.query(
      "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    ).run(SCHEMA_KEY, String(SCHEMA_VERSION));
  }
}

// A copy of the database before a step an older Riker cannot undo, beside
// it, once per step: VACUUM INTO reads a consistent copy, WAL and all.
// Where it went is kept in kv for `riker migrate --check`.
export const BACKUP_KEY = "schema.backups";

function backupBefore(db: Database, step: string): void {
  const file = db.filename;
  if (!file || file === ":memory:") {
    return;
  }
  const to = `${file}.before-${step}`;
  if (!existsSync(to)) {
    db.query("VACUUM INTO ?").run(to);
  }
  const row = db
    .query("SELECT value FROM kv WHERE key = ?")
    .get(BACKUP_KEY) as {
    value: string;
  } | null;
  const kept: string[] = row ? (JSON.parse(row.value) as string[]) : [];
  if (!kept.includes(to)) {
    db.query(
      "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    ).run(BACKUP_KEY, JSON.stringify([...kept, to]));
  }
}

export function openDb(file = paths.db()): Database {
  if (file !== ":memory:") {
    ensureHome();
  }
  const db = new Database(file, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(SCHEMA);
  refuseNewer(db);
  db.exec(EDGES_SCHEMA);
  db.exec(PEOPLE_SCHEMA);
  migrate(db);
  indexKnowledge(db);
  stampSchema(db);
  recordEvents(db);
  trackTables(db);
  holdOnePr(db);
  return db;
}

// Knowledge's search index (core/knowledge-search.ts): a keyword index that
// triggers keep in step with hub, and each entry's vector, in a table of its
// own so making one does not wake the TUI (it is not in Table). A SQLite
// without FTS5 gets no keyword index; search then reads hub itself.
const KNOWLEDGE_VEC = `
CREATE TABLE IF NOT EXISTS hub_vec (
  id INTEGER PRIMARY KEY REFERENCES hub(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  hash TEXT NOT NULL,
  vec BLOB NOT NULL
);
`;

const KNOWLEDGE_FTS_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS hub_fts_insert AFTER INSERT ON hub BEGIN
  INSERT INTO hub_fts (rowid, topic, title, body) VALUES (new.id, new.topic, new.title, new.body);
END;
CREATE TRIGGER IF NOT EXISTS hub_fts_delete AFTER DELETE ON hub BEGIN
  INSERT INTO hub_fts (hub_fts, rowid, topic, title, body) VALUES ('delete', old.id, old.topic, old.title, old.body);
END;
CREATE TRIGGER IF NOT EXISTS hub_fts_update AFTER UPDATE OF topic, title, body ON hub BEGIN
  INSERT INTO hub_fts (hub_fts, rowid, topic, title, body) VALUES ('delete', old.id, old.topic, old.title, old.body);
  INSERT INTO hub_fts (rowid, topic, title, body) VALUES (new.id, new.topic, new.title, new.body);
END;
`;

// Derived from hub and made again from it, so not tracked: writing them
// is no change the TUI shows. hub_fts brings FTS5's own hub_fts_* tables.
export const UNTRACKED_TABLES = ["hub_vec", "hub_fts"] as const;

export function untracked(name: string): boolean {
  return UNTRACKED_TABLES.some((t) => name === t || name.startsWith(`${t}_`));
}

export function hasKnowledgeFts(db: Database): boolean {
  return (
    db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get("hub_fts") !== null
  );
}

function indexKnowledge(db: Database): void {
  db.exec(KNOWLEDGE_VEC);
  if (hasKnowledgeFts(db)) {
    return;
  }
  try {
    db.transaction(() => {
      db.exec(
        "CREATE VIRTUAL TABLE hub_fts USING fts5(topic, title, body, content='hub', content_rowid='id', tokenize='porter unicode61')",
      );
      db.exec(KNOWLEDGE_FTS_TRIGGERS);
      db.exec("INSERT INTO hub_fts (hub_fts) VALUES ('rebuild')");
    })();
  } catch {
    // No FTS5 in this SQLite: search falls back to reading hub.
  }
}

// Every table, so the TUI can re-read only what a write touched.
export const Table = {
  tasks: "tasks",
  messages: "messages",
  turns: "turns",
  sessions: "sessions",
  notes: "notes",
  knowledge: "hub",
  ideas: "ideas",
  corrections: "corrections",
  projects: "projects",
  goals: "project_goals",
  planVersions: "plan_versions",
  projectEvents: "project_events",
  moves: "moves",
  prStatus: "pr_status",
  proposals: "doc_proposals",
  kv: "kv",
  taskBlockers: "task_blockers",
  wins: "wins",
  triageRuns: "triage_runs",
  triageSteps: "triage_steps",
  spend: "spend",
  taskEvents: "task_events",
  actionRuns: "action_runs",
  timers: "timers",
  digests: "digests",
  stories: "stories",
  subjects: "subjects",
  edges: "edges",
  people: "people",
  syncBindings: "sync_bindings",
  syncProposals: "sync_proposals",
  syncItems: "sync_items",
  prComments: "pr_comments",
  reviewSends: "review_sends",
} as const;
export type Table = (typeof Table)[keyof typeof Table];

export const TABLES: Table[] = Object.values(Table);

// A counter per table, bumped by triggers, so a write from any process (an
// agent's hook, riker-tools) says which table it touched. data_version only
// says that something changed.
function trackTables(db: Database): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS table_versions (name TEXT PRIMARY KEY, v INTEGER NOT NULL DEFAULT 0)",
  );
  const seed = db.query(
    "INSERT OR IGNORE INTO table_versions (name) VALUES (?)",
  );
  for (const table of TABLES) {
    seed.run(table);
    for (const op of ["INSERT", "UPDATE", "DELETE"]) {
      db.exec(
        `CREATE TRIGGER IF NOT EXISTS tv_${table}_${op.toLowerCase()} AFTER ${op} ON ${table} BEGIN UPDATE table_versions SET v = v + 1 WHERE name = '${table}'; END`,
      );
    }
  }
}

// Task changes into task_events. After migrate: merged_at is an added
// column. A chat session "ends" with every turn, so only a coding (tmux)
// session's end is an event. A task is blocked when it first waits on
// another; unblocked, which a DELETE has no row to stamp, the store writes
// itself (removeBlocker). Home and a project's manager are not work, so they
// have no events. No trigger reads SQLite's clock: each takes its time from
// a column the writer set, so the store's one clock stamps every event. All
// are made again at every start, so a file that has an older one gets this.
const EVENT_TRIGGERS = `
DROP TRIGGER IF EXISTS ev_task_created;
DROP TRIGGER IF EXISTS ev_task_status;
DROP TRIGGER IF EXISTS ev_task_merged;
DROP TRIGGER IF EXISTS ev_session_finished;
DROP TRIGGER IF EXISTS ev_session_ended;
DROP TRIGGER IF EXISTS ev_task_blocked;
DROP TRIGGER IF EXISTS ev_task_unblocked;
CREATE TRIGGER IF NOT EXISTS ev_task_created AFTER INSERT ON tasks
WHEN NEW.kind NOT IN ('home', 'manager')
BEGIN
  INSERT INTO task_events (task_id, kind, detail, at) VALUES (NEW.id, 'created', NEW.kind, NEW.created_at);
END;
CREATE TRIGGER IF NOT EXISTS ev_task_status AFTER UPDATE OF status ON tasks
WHEN NEW.status != OLD.status AND NEW.kind NOT IN ('home', 'manager')
  AND (NEW.status != 'open' OR OLD.status IN ('done', 'dropped'))
BEGIN
  INSERT INTO task_events (task_id, kind, detail, at) VALUES (
    NEW.id,
    CASE NEW.status WHEN 'open' THEN 'reopened' ELSE NEW.status END,
    CASE WHEN NEW.status IN ('done', 'dropped') THEN NEW.closed_by END,
    CASE WHEN NEW.status IN ('done', 'dropped') THEN COALESCE(NEW.closed_at, NEW.updated_at) ELSE NEW.updated_at END
  );
END;
CREATE TRIGGER IF NOT EXISTS ev_task_merged AFTER UPDATE OF merged_at ON tasks
WHEN (OLD.merged_at IS NULL) != (NEW.merged_at IS NULL)
BEGIN
  INSERT INTO task_events (task_id, kind, at) VALUES (
    NEW.id,
    CASE WHEN NEW.merged_at IS NULL THEN 'unmerged' ELSE 'merged' END,
    COALESCE(NEW.merged_at, NEW.updated_at)
  );
END;
CREATE TRIGGER IF NOT EXISTS ev_session_finished AFTER UPDATE OF result ON sessions
WHEN NEW.result IS NOT NULL AND NEW.result IS NOT OLD.result
BEGIN
  INSERT INTO task_events (task_id, kind, detail, at) VALUES (NEW.task_id, 'finished', NEW.result, NEW.last_event_at);
END;
CREATE TRIGGER IF NOT EXISTS ev_session_ended AFTER UPDATE OF ended_at ON sessions
WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL AND NEW.kind = 'tmux'
BEGIN
  INSERT INTO task_events (task_id, kind, detail, at) VALUES (NEW.task_id, 'ended', NEW.id, NEW.ended_at);
END;
CREATE TRIGGER IF NOT EXISTS ev_task_blocked AFTER INSERT ON task_blockers
WHEN (SELECT COUNT(*) FROM task_blockers WHERE task_id = NEW.task_id) = 1
BEGIN
  INSERT INTO task_events (task_id, kind, detail, at) VALUES (NEW.task_id, 'blocked', NEW.by, NEW.created_at);
END;
`;

// Tasks from before task_events get what their columns still say, once:
// when each was made, closed, merged, and what its agents finished.
const EVENTS_BACKFILLED = "events.backfilled";

function recordEvents(db: Database): void {
  db.transaction(() => {
    if (!db.query("SELECT 1 FROM kv WHERE key = ?").get(EVENTS_BACKFILLED)) {
      db.exec(`
        INSERT INTO task_events (task_id, kind, detail, at)
        SELECT id, 'created', kind, created_at FROM tasks WHERE kind != 'home'`);
      db.exec(`
        INSERT INTO task_events (task_id, kind, detail, at)
        SELECT id, status, closed_by, closed_at FROM tasks
        WHERE kind != 'home' AND status IN ('done', 'dropped') AND closed_at IS NOT NULL`);
      db.exec(`
        INSERT INTO task_events (task_id, kind, at)
        SELECT id, 'merged', merged_at FROM tasks WHERE merged_at IS NOT NULL`);
      db.exec(`
        INSERT INTO task_events (task_id, kind, detail, at)
        SELECT task_id, 'finished', result, COALESCE(ended_at, last_event_at) FROM sessions
        WHERE result IS NOT NULL`);
      db.query("INSERT INTO kv (key, value) VALUES (?, ?)").run(
        EVENTS_BACKFILLED,
        new Date().toISOString(),
      );
    }
    db.exec(EVENT_TRIGGERS);
  })();
}

// Columns added after a table first shipped: added in place on an old file.
const ADDED_COLUMNS: { table: string; column: string; ddl: string }[] = [
  { table: "turns", column: "files", ddl: "TEXT NOT NULL DEFAULT '[]'" },
  {
    table: "tasks",
    column: "project_id",
    ddl: "INTEGER REFERENCES projects(id)",
  },
  { table: "tasks", column: "branch", ddl: "TEXT" },
  { table: "tasks", column: "worktree", ddl: "TEXT" },
  // 1: its worktree was made with worktrunk's hooks skipped (a review).
  {
    table: "tasks",
    column: "worktree_bare",
    ddl: "INTEGER NOT NULL DEFAULT 0",
  },
  { table: "sessions", column: "tmux_window", ddl: "TEXT" },
  {
    table: "tasks",
    column: "from_task_id",
    ddl: "INTEGER REFERENCES tasks(id)",
  },
  // The task an approved idea became.
  {
    table: "ideas",
    column: "made_task_id",
    ddl: "INTEGER REFERENCES tasks(id)",
  },
  { table: "turns", column: "pending", ddl: "INTEGER NOT NULL DEFAULT 0" },
  // Where a running action is (the guide's stage), one line.
  { table: "turns", column: "progress", ddl: "TEXT" },
  { table: "projects", column: "brief", ddl: "TEXT NOT NULL DEFAULT ''" },
  {
    table: "tasks",
    column: "goal_id",
    ddl: "INTEGER REFERENCES project_goals(id)",
  },
  { table: "sessions", column: "end_reason", ddl: "TEXT" },
  { table: "sessions", column: "transcript_path", ddl: "TEXT" },
  { table: "projects", column: "journal", ddl: "INTEGER" },
  { table: "projects", column: "story", ddl: "INTEGER" },
  { table: "projects", column: "forward_reviews", ddl: "INTEGER" },
  { table: "tasks", column: "story", ddl: "INTEGER" },
  { table: "sessions", column: "context_tokens", ddl: "INTEGER" },
  // The model a chat session started on: its prompt cache is that model's.
  { table: "sessions", column: "model", ddl: "TEXT" },
  { table: "tasks", column: "merged_at", ddl: "TEXT" },
  // Background shells its idle agent left running (core/background.ts).
  {
    table: "tasks",
    column: "agent_background",
    ddl: "INTEGER NOT NULL DEFAULT 0",
  },
  // When the owner made a general or task one into coding work: its coding
  // brief carries the whole conversation up to then (core/agents.ts).
  { table: "tasks", column: "converted_at", ddl: "TEXT" },
  // Its next step as a model made it, and what from (core/next-step.ts).
  { table: "tasks", column: "next_step", ddl: "TEXT" },
  { table: "tasks", column: "next_step_from", ddl: "TEXT" },
  { table: "pr_status", column: "error", ddl: "TEXT" },
  { table: "spend", column: "session_id", ddl: "TEXT" },
  { table: "spend", column: "session_total", ddl: "REAL" },
  { table: "pr_status", column: "queue", ddl: "TEXT NOT NULL DEFAULT 'none'" },
  { table: "pr_status", column: "queue_position", ddl: "INTEGER" },
  { table: "plan_versions", column: "reverts", ddl: "INTEGER" },
  { table: "pr_status", column: "queue_reason", ddl: "TEXT" },
  // The branch the PR merges into (another PR's in a stack): what the
  // guide's patch is taken against.
  { table: "pr_status", column: "base", ddl: "TEXT" },
  // When a read last said something new of the PR (state, checks, review,
  // mergeable, queue): what "changed since you looked" compares.
  { table: "pr_status", column: "changed_at", ddl: "TEXT" },
  // GitHub's mergeStateStatus, lowercased: clean is ready to merge.
  { table: "pr_status", column: "merge_state", ddl: "TEXT" },
  // The head commit's oid: a new one is a push (core/review-wait.ts).
  { table: "pr_status", column: "head_oid", ddl: "TEXT" },
  // Where a target keeps the item, a repo say (core/sync-target.ts, place).
  { table: "sync_items", column: "place", ddl: "TEXT" },
  // When the owner last looked at the task (its Canvas open a moment).
  { table: "tasks", column: "seen_at", ddl: "TEXT" },
  { table: "messages", column: "state", ddl: "TEXT NOT NULL DEFAULT 'new'" },
  { table: "messages", column: "attempts", ddl: "INTEGER NOT NULL DEFAULT 0" },
  { table: "messages", column: "next_at", ddl: "TEXT" },
  // A Knowledge entry the owner retired or merged into another (the doc
  // pass proposes it): kept, but out of what agents read.
  { table: "hub", column: "retired_at", ddl: "TEXT" },
  { table: "hub", column: "retired_why", ddl: "TEXT" },
  { table: "hub", column: "superseded_by", ddl: "INTEGER REFERENCES hub(id)" },
  { table: "projects", column: "standing", ddl: "TEXT NOT NULL DEFAULT ''" },
  { table: "projects", column: "standing_at", ddl: "TEXT" },
  { table: "projects", column: "done_at", ddl: "TEXT" },
  // Its plan starts its next ready step by itself (core/auto-start.ts).
  {
    table: "projects",
    column: "auto_start",
    ddl: "INTEGER NOT NULL DEFAULT 0",
  },
  // A note left on another task for its agent, and one taken off it.
  { table: "notes", column: "for_task_id", ddl: "INTEGER" },
  { table: "notes", column: "removed_at", ddl: "TEXT" },
  // The Subject its thread is (subjects.ts): GitHub's spelling of a repo
  // keeps its case in thread_key, and the edges hold the key.
  { table: "messages", column: "subject_key", ddl: "TEXT" },
  // When the Inbox stopped showing it (core/inbox.ts expireInbox). The row
  // stays: tasks, turns, triage runs and edges still point at it.
  { table: "messages", column: "archived_at", ddl: "TEXT" },
  { table: "ideas", column: "archived_at", ddl: "TEXT" },
  // Commits its transcript shows since its last write-up, counted at each
  // Stop up to the byte it read (core/hooks.ts): "finished? no done yet".
  {
    table: "sessions",
    column: "unwritten_commits",
    ddl: "INTEGER NOT NULL DEFAULT 0",
  },
  { table: "sessions", column: "commits_read_to", ddl: "INTEGER" },
  // Up to when the scan for files the agent made has looked (core/made.ts).
  { table: "sessions", column: "made_scanned_at", ddl: "TEXT" },
  // The runtime a task's chat turns run on, when not its role's default
  // (config.runtime); a chat session's runtime, that runtime's own id for
  // it (a Codex thread), and a hash of the instructions it started with,
  // since a Codex thread keeps those for good.
  { table: "tasks", column: "runtime", ddl: "TEXT" },
  { table: "sessions", column: "runtime", ddl: "TEXT" },
  { table: "sessions", column: "runtime_id", ddl: "TEXT" },
  { table: "sessions", column: "instructions_hash", ddl: "TEXT" },
];

// Agent states renamed or merged (docs/rail-status-design.md): blocked is
// waiting, saved is stopped, agentdone is ready (for review).
const RENAMED_STATES: [from: string, to: string][] = [
  ["blocked", "waiting"],
  ["saved", "stopped"],
  ["agentdone", "ready"],
];

function columns(db: Database, table: string): string[] {
  const rows = db.query(`PRAGMA table_info(${table})`).all() as {
    name: string;
  }[];
  return rows.map((r) => r.name);
}

export function migrate(db: Database): void {
  const before = columns(db, "messages");
  const stateAdded = before.length > 0 && !before.includes("state");
  const spendBefore = columns(db, "spend");
  const sessionsAdded =
    spendBefore.length > 0 && !spendBefore.includes("session_id");
  const tasksBefore = columns(db, "tasks");
  const seenAdded = tasksBefore.length > 0 && !tasksBefore.includes("seen_at");
  for (const { table, column, ddl } of ADDED_COLUMNS) {
    const cols = columns(db, table);
    if (cols.length > 0 && !cols.includes(column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
  }
  // Tasks that were there before seen times: taken as seen now, so the
  // rail does not call everything on them new at once.
  if (seenAdded) {
    db.query("UPDATE tasks SET seen_at = ?").run(new Date().toISOString());
  }
  // Indexes on added columns wait until the columns exist.
  if (columns(db, "tasks").includes("branch")) {
    db.exec("CREATE INDEX IF NOT EXISTS tasks_branch ON tasks(repo, branch)");
  }
  if (columns(db, "spend").includes("session_id")) {
    if (sessionsAdded) {
      spendBySession(db);
    }
    db.exec("CREATE INDEX IF NOT EXISTS spend_session ON spend(session_id)");
  }
  if (columns(db, "messages").includes("state")) {
    if (stateAdded) {
      backfillMessageState(db);
    }
    db.exec(
      "CREATE INDEX IF NOT EXISTS messages_state ON messages(state, next_at)",
    );
  }
  if (columns(db, "messages").includes("subject_key")) {
    db.exec(
      "CREATE INDEX IF NOT EXISTS messages_subject ON messages(subject_key)",
    );
  }
  for (const [from, to] of RENAMED_STATES) {
    if (columns(db, "tasks").length > 0) {
      db.query("UPDATE tasks SET agent_state = ? WHERE agent_state = ?").run(
        to,
        from,
      );
    }
    if (columns(db, "sessions").length > 0) {
      db.query("UPDATE sessions SET state = ? WHERE state = ?").run(to, from);
    }
  }
  backfillTriage(db);
  remindersToTimers(db);
  dropLinkTables(db);
  // Watching is gone: a watched task stays as it was, an ordinary task.
  if (columns(db, "tasks").includes("watching")) {
    db.exec("ALTER TABLE tasks DROP COLUMN watching");
  }
}

export class TooOld extends Error {}

const LINK_TABLES = ["task_threads", "task_links", "project_links"] as const;

// Set once a Riker had made the edges from the link tables.
const LEGACY_EDGES_KEY = "edges.backfilled";

const TOO_OLD =
  "riker.db is from before Subjects and edges. Open it once with Riker 0.0.3, then with this one.";

// The link tables (task_threads: task_id, thread_key, linked_at; task_links
// and project_links: url, title, added_by, created_at) said again by edges
// from schema 1 on. A database whose edges were never made from them is
// refused: Riker 0.0.3 makes them. Otherwise they go, after a copy beside
// the database, and any row an older riker-tools wrote with no edge
// becomes one first.
function dropLinkTables(db: Database): void {
  // pr_status by task, which 0.0.3 rebuilt by Subject.
  if (columns(db, "pr_status").includes("task_id")) {
    throw new TooOld(TOO_OLD);
  }
  const present = LINK_TABLES.filter((t) => columns(db, t).length > 0);
  if (present.length === 0) {
    return;
  }
  const made = db.query("SELECT 1 FROM kv WHERE key = ?").get(LEGACY_EDGES_KEY);
  const rows = present.reduce(
    (n, t) =>
      n + (db.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n,
    0,
  );
  if (!made && rows > 0) {
    throw new TooOld(TOO_OLD);
  }
  if (rows > 0) {
    backupBefore(db, "drop-link-tables");
  }
  db.transaction(() => {
    if (rows > 0) {
      carryLinkRows(db, present);
    }
    for (const t of present) {
      db.exec(`DROP TABLE ${t}`);
    }
    db.query(
      `DELETE FROM table_versions WHERE name IN (${LINK_TABLES.map(() => "?").join(", ")})`,
    ).run(...LINK_TABLES);
    db.query("DELETE FROM kv WHERE key IN (?, ?)").run(
      LEGACY_EDGES_KEY,
      "edges.drift",
    );
  })();
}

function carryLinkRows(db: Database, present: readonly string[]): void {
  const put = db.query(
    `INSERT OR IGNORE INTO edges (from_key, kind, to_key, by, note, at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const subject = db.query(
    `INSERT OR IGNORE INTO subjects (key, source, type, url, first_seen)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const carry = (
    from: string,
    kind: string,
    target: string,
    by: string,
    note: string | null,
    at: string,
  ) => {
    const ref = parseSubject(target);
    if (ref) {
      subject.run(ref.key, ref.source, ref.type, ref.url, at);
      put.run(from, kind, ref.key, by, note, at);
    }
  };
  if (present.includes("task_threads")) {
    const threads = db
      .query("SELECT task_id, thread_key, linked_at FROM task_threads")
      .all() as { task_id: number; thread_key: string; linked_at: string }[];
    for (const t of threads) {
      const ref = parseSubject(t.thread_key);
      const kind = ref && maybePr(ref) ? "works_on" : "follows";
      const reviewed = ref
        ? db
            .query(
              "SELECT 1 FROM edges WHERE from_key = ? AND kind = 'reviews' AND to_key = ?",
            )
            .get(`task:${t.task_id}`, ref.key)
        : null;
      if (!reviewed) {
        carry(
          `task:${t.task_id}`,
          kind,
          t.thread_key,
          "riker",
          null,
          t.linked_at,
        );
      }
    }
  }
  for (const [table, col, node] of [
    ["task_links", "task_id", "task"],
    ["project_links", "project_id", "project"],
  ] as const) {
    if (!present.includes(table)) {
      continue;
    }
    const links = db
      .query(
        `SELECT ${col} AS id, url, title, added_by, created_at FROM ${table}`,
      )
      .all() as {
      id: number;
      url: string;
      title: string | null;
      added_by: string;
      created_at: string;
    }[];
    for (const l of links) {
      carry(
        `${node}:${l.id}`,
        "refs",
        l.url,
        l.added_by,
        l.title,
        l.created_at,
      );
    }
  }
}

// A spend row with no session holds its session's running total (claude -p
// --resume restores the cost state). Each chat row is put on its session
// (its task's chat session latest started by then) and keeps only the
// difference from the row before it in that session; a session's first row,
// from the total before it in the session's own log, when the log says.
// Task actions on forks are left alone.
function spendBySession(db: Database): void {
  if (columns(db, "sessions").length === 0) {
    return;
  }
  const rows = db
    .query(
      `SELECT sp.id, sp.cost_usd AS cost,
         (SELECT s.id FROM sessions s
           WHERE s.task_id = sp.task_id AND s.kind = 'chat' AND s.started_at <= sp.at
           ORDER BY s.started_at DESC LIMIT 1) AS session
       FROM spend sp
       WHERE sp.role IN ('assistant', 'general') AND sp.task_id IS NOT NULL
       ORDER BY sp.id`,
    )
    .all() as { id: number; cost: number; session: string | null }[];
  const update = db.query(
    "UPDATE spend SET session_id = ?, session_total = ?, cost_usd = ? WHERE id = ?",
  );
  const last = new Map<string, number>();
  db.transaction(() => {
    for (const row of rows) {
      if (!row.session) {
        continue;
      }
      const prev = last.get(row.session) ?? loggedBefore(row.session, row.cost);
      const cost =
        prev !== null && row.cost >= prev ? row.cost - prev : row.cost;
      last.set(row.session, row.cost);
      update.run(row.session, row.cost, cost, row.id);
    }
  })();
}

// Never fails a start: a log unread leaves the row as it was.
function loggedBefore(sessionId: string, total: number): number | null {
  try {
    return costBefore(sessionId, total);
  } catch {
    return null;
  }
}

// A task put away before reminders were timers keeps its day: one remind
// timer for each, unless one was ever made for that day.
function remindersToTimers(db: Database): void {
  if (columns(db, "timers").length === 0 || columns(db, "tasks").length === 0) {
    return;
  }
  db.exec(`
    INSERT INTO timers (task_id, kind, due_at, note, by, created_at)
    SELECT t.id, 'remind', t.remind_at, '', 'you', t.updated_at FROM tasks t
    WHERE t.status = 'later' AND t.remind_at IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM timers r WHERE r.task_id = t.id AND r.kind = 'remind' AND r.due_at = t.remind_at
      )`);
}

// A file from before the inbox kept state: what its columns say. A message
// triage filed is done; one the model failed on has had its try and stays
// for the owner (no next_at, so the worker leaves it); one nothing filed
// (Riker died between insert and triage) is new, and the worker takes it.
function backfillMessageState(db: Database): void {
  const ran =
    columns(db, "triage_runs").length > 0
      ? "OR EXISTS (SELECT 1 FROM triage_runs r WHERE r.message_id = messages.id)"
      : "";
  db.exec(`
    UPDATE messages SET
      state = CASE
        WHEN reason LIKE 'awaiting AI triage%' THEN 'failed'
        WHEN verdict IS NOT NULL OR reason IS NOT NULL OR task_id IS NOT NULL ${ran} THEN 'done'
        ELSE 'new'
      END,
      attempts = CASE WHEN reason LIKE 'awaiting AI triage%' THEN 1 ELSE 0 END`);
}

// Messages triaged before the chain was recorded get one run with a single
// "legacy" step from the verdict and reason they kept, so the Inbox explains
// every message the same way. Once: a message filed later outside triage
// (an FYI made a task by hand) has its own run already.
const TRIAGE_BACKFILLED = "triage.backfilled";

function backfillTriage(db: Database): void {
  for (const table of [
    "kv",
    "messages",
    "tasks",
    "triage_runs",
    "triage_steps",
  ]) {
    if (columns(db, table).length === 0) {
      return;
    }
  }
  const done = db
    .query("SELECT 1 FROM kv WHERE key = ?")
    .get(TRIAGE_BACKFILLED);
  if (done) {
    return;
  }
  db.transaction(() => {
    db.exec(`
      INSERT INTO triage_runs (message_id, rule, outcome, task_id, project_id, reason, at)
      SELECT m.id, 'legacy',
        CASE
          WHEN m.from_me = 1 THEN 'own'
          WHEN m.reason LIKE 'awaiting AI triage%' THEN 'failed'
          WHEN m.reason LIKE 'a greeting%' THEN 'opener'
          WHEN m.verdict IS NOT NULL THEN m.verdict
          WHEN m.task_id IS NOT NULL THEN 'attached'
          ELSE NULL
        END,
        m.task_id, t.project_id, COALESCE(m.reason, ''), m.received_at
      FROM messages m LEFT JOIN tasks t ON t.id = m.task_id
      WHERE (m.verdict IS NOT NULL OR m.reason IS NOT NULL OR m.task_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM triage_runs r WHERE r.message_id = m.id)`);
    db.exec(`
      INSERT INTO triage_steps (run_id, seq, rule, decision, reason, at)
      SELECT r.id, 0, 'legacy', 'claim',
        COALESCE(NULLIF(r.reason, ''), 'triaged before the chain was recorded'), r.at
      FROM triage_runs r
      WHERE r.rule = 'legacy'
        AND NOT EXISTS (SELECT 1 FROM triage_steps s WHERE s.run_id = r.id)`);
    db.query("INSERT INTO kv (key, value) VALUES (?, ?)").run(
      TRIAGE_BACKFILLED,
      new Date().toISOString(),
    );
  })();
}

// Another process can hold the write lock past busy_timeout.
// A PR is held by at most one open task (`HOLDING` in core/edges.ts). The
// store checks before it writes and answers with the holder; these triggers
// refuse any write that gets past it, from any process, since a check that
// a caller made before an await says nothing about the rows now.
export const PR_HELD = "riker: PR held by another open task";

const HELD_KINDS = HOLDING.map((k) => `'${k}'`).join(", ");
const OPEN = "('open', 'later')";
const TASK_ID = (col: string) => `CAST(substr(${col}, 6) AS INTEGER)`;

const HOLD_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS edges_hold_one BEFORE INSERT ON edges
WHEN NEW.kind IN (${HELD_KINDS}) AND NEW.from_key LIKE 'task:%'
  AND EXISTS (SELECT 1 FROM tasks
    WHERE id = ${TASK_ID("NEW.from_key")} AND status IN ${OPEN})
  AND EXISTS (SELECT 1 FROM edges e JOIN tasks t ON t.id = ${TASK_ID("e.from_key")}
    WHERE e.to_key = NEW.to_key AND e.kind IN (${HELD_KINDS})
      AND e.from_key LIKE 'task:%' AND e.from_key != NEW.from_key
      AND t.status IN ${OPEN})
BEGIN SELECT RAISE(ABORT, '${PR_HELD}'); END;
CREATE TRIGGER IF NOT EXISTS tasks_hold_one BEFORE UPDATE OF status ON tasks
WHEN NEW.status IN ${OPEN} AND OLD.status NOT IN ${OPEN}
  AND EXISTS (SELECT 1 FROM edges m
    JOIN edges e ON e.to_key = m.to_key
    JOIN tasks t ON t.id = ${TASK_ID("e.from_key")}
    WHERE m.from_key = 'task:' || NEW.id AND m.kind IN (${HELD_KINDS})
      AND e.kind IN (${HELD_KINDS}) AND e.from_key LIKE 'task:%'
      AND e.from_key != m.from_key AND t.status IN ${OPEN})
BEGIN SELECT RAISE(ABORT, '${PR_HELD}'); END;
`;

// A file from before the triggers can hold a PR by two open tasks. The
// newest one keeps it, as holderOf has always read it; each other one keeps
// a link. Once the triggers exist no write can make another.
function holdOnePr(db: Database): void {
  db.transaction(() => {
    const guarded = db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?")
      .get("edges_hold_one");
    if (!guarded) {
      const extra = db
        .query(
          `SELECT e.from_key, e.kind, e.to_key, e.at FROM edges e
           JOIN tasks t ON t.id = ${TASK_ID("e.from_key")}
           WHERE e.kind IN (${HELD_KINDS}) AND e.from_key LIKE 'task:%'
             AND t.status IN ${OPEN}
             AND EXISTS (SELECT 1 FROM edges o
               JOIN tasks ot ON ot.id = ${TASK_ID("o.from_key")}
               WHERE o.to_key = e.to_key AND o.kind IN (${HELD_KINDS})
                 AND o.from_key LIKE 'task:%' AND ot.status IN ${OPEN}
                 AND ot.id > t.id)`,
        )
        .all() as {
        from_key: string;
        kind: string;
        to_key: string;
        at: string;
      }[];
      for (const e of extra) {
        db.query(
          `INSERT INTO edges (from_key, kind, to_key, by, at)
           VALUES (?, '${EdgeKind.refs}', ?, 'riker', ?) ON CONFLICT DO NOTHING`,
        ).run(e.from_key, e.to_key, e.at);
        db.query(
          "DELETE FROM edges WHERE from_key = ? AND kind = ? AND to_key = ?",
        ).run(e.from_key, e.kind, e.to_key);
      }
    }
    db.exec(HOLD_TRIGGERS);
  })();
}

export function isPrHeld(err: unknown): boolean {
  return err instanceof Error && err.message.includes(PR_HELD);
}

export function isBusy(err: unknown): boolean {
  return (
    err instanceof Error &&
    "code" in err &&
    typeof err.code === "string" &&
    err.code.startsWith("SQLITE_BUSY")
  );
}

// For a write that must land, like the record of a failure the owner should
// see: a busy database is tried again a few times before giving up.
export async function writeWhenFree<T>(
  write: () => T,
  tries = 8,
  waitMs = 250,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return write();
    } catch (err) {
      if (!isBusy(err) || attempt >= tries) {
        throw err;
      }
      await Bun.sleep(waitMs);
    }
  }
}
