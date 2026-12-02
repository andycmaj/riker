// Edges: typed, directed ties from a task or project to a Subject
// (docs/subjects-design.md). The store writes edges first and then
// task_threads, task_links and project_links as their mirror until those
// tables go; one mapping (`legacyEdges`) says which edges the rows and a
// task's own thread_key and url mean. The backfill runs it over every row
// once, `syncEdges` over one task after a write to its thread_key or url,
// and `edgeDrift` says where the two disagree. A message's links are
// `mentions` edges from its thread's Subject, which no legacy row says
// (`writeMentions`). No store import: db.ts migrates with it.

import type { Database } from "bun:sqlite";
import { urlsIn } from "./links";
import {
  maybePr,
  parseSubject,
  projectNode,
  SubjectType,
  taskNode,
  type SubjectRef,
} from "./subjects";

export const EdgeKind = {
  // The PR a task's work is: at most one open task holds a PR.
  worksOn: "works_on",
  // Someone else's PR the owner was asked to review: holds it the same way.
  reviews: "reviews",
  // The thread or page a task was made from.
  cameFrom: "came_from",
  // A thread a task hears from besides the one it came from.
  follows: "follows",
  // A link attached to a task or a project: read by nothing, routes nothing.
  refs: "refs",
  // A Subject whose text links another (a Slack thread or a PR body naming a
  // PR, a ticket, a doc): from Subject to Subject, read from messages at
  // ingest. Routes nothing, holds nothing.
  mentions: "mentions",
  // People (core/identities.ts, core/people.ts). Who opened a PR, issue or
  // thread: Subject to identity.
  authoredBy: "authored_by",
  // Whom a PR asks to review, and who has: PR to identity or team.
  reviewRequested: "review_requested",
  reviewedBy: "reviewed_by",
  // Identity to team.
  memberOf: "member_of",
  // Identity to person (person:<id>): at most one person per identity, and
  // only a fixed rule or the owner writes one.
  identityOf: "identity_of",
  // The owner said these two identities are not one human: identity to
  // identity, so no rule pairs them again.
  notIdentityOf: "not_identity_of",
} as const;
export type EdgeKind = (typeof EdgeKind)[keyof typeof EdgeKind];

// The people edges: who a Subject is by or asks, and who an account is.
// A walk between Subjects (`related`) leaves them out, or one author would
// reach every PR they opened.
export const PEOPLE_KINDS: readonly EdgeKind[] = [
  EdgeKind.authoredBy,
  EdgeKind.reviewRequested,
  EdgeKind.reviewedBy,
  EdgeKind.memberOf,
  EdgeKind.identityOf,
  EdgeKind.notIdentityOf,
];

// A message on a Subject goes to the open task with one of these to it.
export const ROUTING: readonly EdgeKind[] = [
  EdgeKind.worksOn,
  EdgeKind.reviews,
  EdgeKind.cameFrom,
  EdgeKind.follows,
];

// A PR has at most one open task holding it through one of these, and a
// task holds a PR one way only.
export const HOLDING: readonly EdgeKind[] = [
  EdgeKind.worksOn,
  EdgeKind.reviews,
];

// What a task may be given by hand (`move link --as`): what it came from is
// set when it is made, and mentions are read from messages.
export const LINK_KINDS = [
  EdgeKind.refs,
  EdgeKind.follows,
  EdgeKind.worksOn,
  EdgeKind.reviews,
] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

// Someone else's PR the owner was asked to review: triage marks it with a
// link of its own when it files the review, since a task's URL or thread
// can be a PR it was asked to work on (the owner's own) instead.
export const REVIEW_LINK_BY = "triage review";
export const REVIEW_LINK_TITLE = "the pull request to review";

export interface EdgeSpec {
  from: string;
  kind: EdgeKind;
  to: SubjectRef;
  by: string;
  note: string | null;
  at: string;
}

export interface LegacyTask {
  id: number;
  thread_key: string | null;
  url: string | null;
  created_at: string;
}

export interface LegacyRows {
  tasks: LegacyTask[];
  threads: { task_id: number; thread_key: string; linked_at: string }[];
  taskLinks: {
    task_id: number;
    url: string;
    title: string | null;
    added_by: string;
    created_at: string;
  }[];
  projectLinks: {
    project_id: number;
    url: string;
    title: string | null;
    added_by: string;
    created_at: string;
  }[];
}

const isPr = (ref: SubjectRef) => ref.type === SubjectType.pr;

// What the legacy rows say, as edges. A task's PR is reviewed when a review
// link names it, else worked on; a PR thread key may be either, and is taken
// as a PR. The earliest row's time wins when two say the same edge.
export function legacyEdges(rows: LegacyRows): EdgeSpec[] {
  const out = new Map<string, EdgeSpec>();
  const add = (e: EdgeSpec) => {
    const id = edgeId(e.from, e.kind, e.to.key);
    const had = out.get(id);
    if (!had || e.at < had.at) {
      out.set(id, had ? { ...e, note: had.note ?? e.note } : e);
    } else if (!had.note && e.note) {
      out.set(id, { ...had, note: e.note });
    }
  };
  const reviewed = new Map<number, Set<string>>();
  for (const l of rows.taskLinks) {
    const ref = l.added_by === REVIEW_LINK_BY ? parseSubject(l.url) : null;
    if (ref && isPr(ref)) {
      const set = reviewed.get(l.task_id) ?? new Set();
      set.add(ref.key);
      reviewed.set(l.task_id, set);
    }
  }
  const holdKind = (task: number, key: string): EdgeKind =>
    reviewed.get(task)?.has(key) ? EdgeKind.reviews : EdgeKind.worksOn;

  for (const t of rows.tasks) {
    const from = taskNode(t.id);
    const thread = t.thread_key ? parseSubject(t.thread_key) : null;
    if (thread) {
      add({
        from,
        kind: EdgeKind.cameFrom,
        to: thread,
        by: "riker",
        note: null,
        at: t.created_at,
      });
    }
    const url = t.url ? parseSubject(t.url) : null;
    if (url) {
      add({
        from,
        kind: isPr(url) ? holdKind(t.id, url.key) : EdgeKind.cameFrom,
        to: url,
        by: "riker",
        note: null,
        at: t.created_at,
      });
    }
  }
  for (const th of rows.threads) {
    const ref = parseSubject(th.thread_key);
    if (!ref) {
      continue;
    }
    add({
      from: taskNode(th.task_id),
      kind: maybePr(ref) ? holdKind(th.task_id, ref.key) : EdgeKind.follows,
      to: ref,
      by: "riker",
      note: null,
      at: th.linked_at,
    });
  }
  for (const l of rows.taskLinks) {
    const ref = parseSubject(l.url);
    if (!ref) {
      continue;
    }
    const base = {
      from: taskNode(l.task_id),
      to: ref,
      by: l.added_by,
      note: l.title,
      at: l.created_at,
    };
    add({ ...base, kind: EdgeKind.refs });
    if (l.added_by === REVIEW_LINK_BY && isPr(ref)) {
      add({ ...base, kind: EdgeKind.reviews });
    }
  }
  for (const l of rows.projectLinks) {
    const ref = parseSubject(l.url);
    if (ref) {
      add({
        from: projectNode(l.project_id),
        kind: EdgeKind.refs,
        to: ref,
        by: l.added_by,
        note: l.title,
        at: l.created_at,
      });
    }
  }
  return [...out.values()];
}

export function edgeId(from: string, kind: string, to: string): string {
  return `${from} ${kind} ${to}`;
}

// The legacy rows, all of them or one task's or project's.
export function readLegacy(
  db: Database,
  only?: { task: number } | { project: number },
): LegacyRows {
  const task = only && "task" in only ? only.task : null;
  const project = only && "project" in only ? only.project : null;
  const where = (col: string, id: number | null) =>
    id === null ? "" : ` WHERE ${col} = ${Number(id)}`;
  const none = project !== null;
  const q = <T>(sql: string) => db.query(sql).all() as T[];
  return {
    tasks: none
      ? []
      : q(
          `SELECT id, thread_key, url, created_at FROM tasks${where("id", task)}`,
        ),
    threads: none
      ? []
      : q(
          `SELECT task_id, thread_key, linked_at FROM task_threads${where("task_id", task)}`,
        ),
    taskLinks: none
      ? []
      : q(
          `SELECT task_id, url, title, added_by, created_at FROM task_links${where("task_id", task)}`,
        ),
    projectLinks:
      task !== null
        ? []
        : q(
            `SELECT project_id, url, title, added_by, created_at FROM project_links${where("project_id", project)}`,
          ),
  };
}

// The kinds the legacy rows say. Messages say the rest.
const MIRRORED: readonly EdgeKind[] = [
  EdgeKind.worksOn,
  EdgeKind.reviews,
  EdgeKind.cameFrom,
  EdgeKind.follows,
  EdgeKind.refs,
];

// The edges of the mirrored kinds from one task or project, or every one.
function mirroredEdges(
  db: Database,
  only?: { task: number } | { project: number },
): { from_key: string; kind: string; to_key: string }[] {
  const marks = MIRRORED.map(() => "?").join(", ");
  const scope =
    only && "task" in only
      ? { sql: "from_key = ?", args: [taskNode(only.task)] }
      : only && "project" in only
        ? { sql: "from_key = ?", args: [projectNode(only.project)] }
        : {
            sql: "(from_key LIKE 'task:%' OR from_key LIKE 'project:%')",
            args: [],
          };
  return db
    .query(
      `SELECT from_key, kind, to_key FROM edges WHERE ${scope.sql} AND kind IN (${marks})`,
    )
    .all(...scope.args, ...MIRRORED) as {
    from_key: string;
    kind: string;
    to_key: string;
  }[];
}

// Makes the edges from one task or project (or every one) what its legacy
// rows say: missing edges are added, edges no row says any more go, and an
// edge that stays keeps its time. The Subjects they reach are made as
// needed and never taken away.
export function syncEdges(
  db: Database,
  only?: { task: number } | { project: number },
): void {
  const want = legacyEdges(readLegacy(db, only));
  const have = mirroredEdges(db, only);
  const wanted = new Set(want.map((e) => edgeId(e.from, e.kind, e.to.key)));
  const drop = db.query(
    "DELETE FROM edges WHERE from_key = ? AND kind = ? AND to_key = ?",
  );
  for (const e of have) {
    if (!wanted.has(edgeId(e.from_key, e.kind, e.to_key))) {
      drop.run(e.from_key, e.kind, e.to_key);
    }
  }
  const put = db.query(
    `INSERT INTO edges (from_key, kind, to_key, by, note, at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (from_key, kind, to_key) DO UPDATE SET note = excluded.note
     WHERE note IS NOT excluded.note`,
  );
  for (const e of want) {
    upsertSubject(db, e.to, e.at);
    put.run(e.from, e.kind, e.to.key, e.by, e.note, e.at);
  }
}

// A Subject seen again keeps what it had; a PR or issue known only from a
// thread key learns which it is, and an address to open, when told. A title
// is the one last seen.
export function upsertSubject(
  db: Database,
  ref: SubjectRef,
  at: string,
  title: string | null = null,
): void {
  db.query(
    `INSERT INTO subjects (key, source, type, url, first_seen, title) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET
       type = CASE WHEN type = '${SubjectType.issueOrPr}' THEN excluded.type ELSE type END,
       url = CASE
         WHEN url IS NULL OR type = '${SubjectType.issueOrPr}' THEN COALESCE(excluded.url, url)
         ELSE url END,
       first_seen = MIN(first_seen, excluded.first_seen),
       title = COALESCE(excluded.title, title)
     WHERE (type = '${SubjectType.issueOrPr}' AND excluded.type != type)
        OR (url IS NULL AND excluded.url IS NOT NULL)
        OR excluded.first_seen < first_seen
        OR (excluded.title IS NOT NULL AND excluded.title IS NOT title)`,
  ).run(ref.key, ref.source, ref.type, ref.url, at, title);
}

// ── mentions ─────────────────────────────────────────────────────────────

export interface MentionSource {
  id: number;
  thread_key: string;
  body: string;
  received_at: string;
}

// Pictures and uploads in a PR body or a Slack message are not things work
// is about.
const MEDIA = /\.(?:png|jpe?g|gif|svg|webp|mp4|mov)$/i;
const UPLOADS =
  /^https?:\/\/(?:github\.com\/user-attachments|[a-z-]*user-images\.githubusercontent\.com|files\.slack\.com)\//i;

// The Subjects a text links, but `self` (a thread naming itself).
export function mentionsIn(text: string, self: string | null): SubjectRef[] {
  const out = new Map<string, SubjectRef>();
  for (const url of urlsIn(text)) {
    if (UPLOADS.test(url) || MEDIA.test(url.split(/[?#]/)[0]!)) {
      continue;
    }
    const ref = parseSubject(url);
    if (ref && ref.key !== self && !out.has(ref.key)) {
      out.set(ref.key, ref);
    }
  }
  return [...out.values()];
}

interface Evidence {
  messages?: number[];
}

// A message's thread becomes a Subject, and each thing its text links a
// `mentions` edge from it: parsing only, nothing fetched. An edge keeps
// the messages that said it (evidence.messages), so a rule can ask what
// one message linked, and its time is the first of them.
export function writeMentions(
  db: Database,
  m: MentionSource,
  title: string | null = null,
): void {
  const from = parseSubject(m.thread_key);
  if (!from) {
    return;
  }
  upsertSubject(db, from, m.received_at, title);
  const had = db.query(
    "SELECT evidence, at FROM edges WHERE from_key = ? AND kind = ? AND to_key = ?",
  );
  const put = db.query(
    `INSERT OR REPLACE INTO edges (from_key, kind, to_key, by, note, at, evidence)
     VALUES (?, ?, ?, 'ingest', NULL, ?, ?)`,
  );
  for (const to of mentionsIn(m.body, from.key)) {
    upsertSubject(db, to, m.received_at);
    const row = had.get(from.key, EdgeKind.mentions, to.key) as {
      evidence: string | null;
      at: string;
    } | null;
    const said = (JSON.parse(row?.evidence ?? "{}") as Evidence).messages;
    const messages = [...new Set([...(said ?? []), m.id])];
    const at = row && row.at < m.received_at ? row.at : m.received_at;
    put.run(
      from.key,
      EdgeKind.mentions,
      to.key,
      at,
      JSON.stringify({ messages }),
    );
  }
}

// Once per database: every stored message's thread and links.
export const MENTIONS_BACKFILLED = "mentions.backfilled";

export function backfillMentions(db: Database): void {
  const done = db
    .query("SELECT 1 FROM kv WHERE key = ?")
    .get(MENTIONS_BACKFILLED);
  if (done) {
    return;
  }
  db.transaction(() => {
    const rows = db
      .query(
        "SELECT id, thread_key, body, received_at FROM messages ORDER BY id",
      )
      .all() as MentionSource[];
    for (const m of rows) {
      writeMentions(db, m);
    }
    db.query("INSERT INTO kv (key, value) VALUES (?, ?)").run(
      MENTIONS_BACKFILLED,
      new Date().toISOString(),
    );
  })();
}

// Where the edges and the legacy rows disagree, for one task or project or
// every one: an edge no row says, or a row's edge that is missing. Empty
// while every write goes through the store, which is what dropping the
// legacy tables waits on.
export function edgeDrift(
  db: Database,
  only?: { task: number } | { project: number },
): {
  extra: string[];
  missing: string[];
} {
  const want = new Set(
    legacyEdges(readLegacy(db, only)).map((e) =>
      edgeId(e.from, e.kind, e.to.key),
    ),
  );
  const have = new Set(
    mirroredEdges(db, only).map((e) => edgeId(e.from_key, e.kind, e.to_key)),
  );
  return {
    extra: [...have].filter((id) => !want.has(id)).sort(),
    missing: [...want].filter((id) => !have.has(id)).sort(),
  };
}

// The edges' schema, beside the rest in db.ts.
export const EDGES_SCHEMA = `
-- Things outside Riker that work is about (core/subjects.ts names them):
-- a PR, an issue, a Slack thread, a Notion page, a doc, a file.
CREATE TABLE IF NOT EXISTS subjects (
  key TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  type TEXT NOT NULL,
  -- As last seen or given; never fetched for url: and file: Subjects.
  title TEXT,
  url TEXT,
  -- The one word a row shows: open, draft, merged, closed.
  state TEXT,
  meta TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta)),
  first_seen TEXT NOT NULL,
  fetched_at TEXT,
  error TEXT
);

-- Typed ties from a task (task:<id>), project (project:<id>) or Subject
-- to a Subject (core/edges.ts).
CREATE TABLE IF NOT EXISTS edges (
  from_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  to_key TEXT NOT NULL,
  by TEXT NOT NULL,
  note TEXT,
  state TEXT NOT NULL DEFAULT 'confirmed',
  evidence TEXT CHECK (evidence IS NULL OR json_valid(evidence)),
  at TEXT NOT NULL,
  PRIMARY KEY (from_key, kind, to_key)
);
CREATE INDEX IF NOT EXISTS edges_to ON edges(to_key, kind);
`;

// What the last engine start found out of step and repaired (store.healEdges).
export const EDGES_DRIFT_KEY = "edges.drift";

// Once per database: the edges every legacy row already says.
export const EDGES_BACKFILLED = "edges.backfilled";

export function backfillEdges(db: Database): void {
  const done = db.query("SELECT 1 FROM kv WHERE key = ?").get(EDGES_BACKFILLED);
  if (done) {
    return;
  }
  db.transaction(() => {
    syncEdges(db);
    db.query("INSERT INTO kv (key, value) VALUES (?, ?)").run(
      EDGES_BACKFILLED,
      new Date().toISOString(),
    );
  })();
}
