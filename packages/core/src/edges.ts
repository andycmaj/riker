// Edges: typed, directed ties from a task or project to a Subject, and
// between Subjects (docs/subjects-design.md). The store writes a task's and
// a project's; a message's links are `mentions` edges from its thread's
// Subject (`writeMentions`). No store import: db.ts makes the schema.

import type { Database } from "bun:sqlite";
import { urlsIn } from "./links";
import { parseSubject, SubjectType, type SubjectRef } from "./subjects";

export const EdgeKind = {
  // The PR a task's work is: at most one open task holds a PR.
  worksOn: "works_on",
  // Someone else's PR the owner was asked to review: holds it the same way.
  reviews: "reviews",
  // The owner's own PR, reviewed by a task of its own: routes nothing and
  // holds nothing, since the task that works on the PR keeps it.
  selfReviews: "self_reviews",
  // The thread or page a task was made from.
  cameFrom: "came_from",
  // A thread a task hears from besides the one it came from.
  follows: "follows",
  // A link attached to a task or a project: read by nothing, routes nothing.
  refs: "refs",
  // What a project's plan links (core/plan.ts): project to a task's node
  // (task:<id>) or a Subject, one per address in the plan as it is now.
  // Written whole with each version; routes nothing, holds nothing.
  plans: "plans",
  // A review to the PR it was submitted on (Subject to Subject, written by
  // the PR read): routes nothing, holds nothing.
  submittedFor: "submitted_for",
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

// What makes a task a Code Review task: a PR it reviews.
export const REVIEWING: readonly EdgeKind[] = [
  EdgeKind.reviews,
  EdgeKind.selfReviews,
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
