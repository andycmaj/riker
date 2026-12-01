// Identities: one account on one source (github:@octo, slack:@U02ABC, a
// team github:@org/team) as a Subject, and the edges sources state about
// them: who opened a thread (`authored_by`), whom a PR asks to review and
// who has (`review_requested`, `reviewed_by`), and which teams an account
// is in (`member_of`). Only what a source already said is written; nothing
// here decides that two accounts are one human (core/people.ts does, by
// fixed rules). No store import: db.ts backfills with it.
// docs/subjects-design.md, People.

import type { Database } from "bun:sqlite";
import { EdgeKind, upsertSubject } from "./edges";
import {
  githubIdentity,
  githubTeam,
  isSlackUser,
  parseSubject,
  slackIdentity,
  type SubjectRef,
} from "./subjects";

export const PEOPLE_SCHEMA = `
-- Humans (core/people.ts): identities are identity_of one, through edges.
-- me marks the owner's row.
CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  me INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS people_me ON people(me) WHERE me = 1;
CREATE INDEX IF NOT EXISTS edges_from ON edges(from_key, kind);
`;

// An edge a source stated: kept as first seen.
export function putEdge(
  db: Database,
  from: string,
  kind: EdgeKind,
  to: string,
  by: string,
  at: string,
  evidence: Record<string, unknown> | null = null,
): void {
  db.query(
    `INSERT OR IGNORE INTO edges (from_key, kind, to_key, by, note, at, evidence)
     VALUES (?, ?, ?, ?, NULL, ?, ?)`,
  ).run(from, kind, to, by, at, evidence ? JSON.stringify(evidence) : null);
}

// A person's login: an app's ("dependabot[bot]") is not one.
export function isGithubUser(login: string): boolean {
  return /^[a-z0-9-]+$/i.test(login);
}

// A GitHub account's title is its login; its profile's name is meta.name.
export function seeGithub(db: Database, login: string, at: string): string {
  const ref = githubIdentity(login);
  upsertSubject(db, ref, at);
  db.query("UPDATE subjects SET title = ? WHERE key = ? AND title IS NULL").run(
    login,
    ref.key,
  );
  return ref.key;
}

export function seeTeam(db: Database, orgSlug: string, at: string): string {
  const ref = githubTeam(orgSlug);
  upsertSubject(db, ref, at, orgSlug);
  return ref.key;
}

// A Slack account's title is the name it last went by.
export function seeSlack(
  db: Database,
  userId: string,
  name: string | null,
  at: string,
): string {
  const ref = slackIdentity(userId);
  const clean = name && name !== userId ? name : null;
  upsertSubject(db, ref, at, clean);
  return ref.key;
}

export interface IdentitySource {
  channel: string;
  thread_key: string;
  author: string;
  author_name: string;
  // The message's meta column, or its object.
  meta: string | Record<string, unknown>;
  received_at: string;
}

function metaOf(m: IdentitySource): Record<string, unknown> {
  if (typeof m.meta !== "string") {
    return m.meta;
  }
  try {
    return JSON.parse(m.meta) as Record<string, unknown>;
  } catch {
    return {};
  }
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

// The identities one message names, and the edges it states. GitHub's
// stand-in author "github" names nobody; a Slack bot is not a person.
export function writeIdentities(db: Database, m: IdentitySource): void {
  const meta = metaOf(m);
  const at = m.received_at;
  const thread: SubjectRef | null = parseSubject(m.thread_key);
  if (m.channel === "github") {
    if (isGithubUser(m.author) && m.author !== "github") {
      seeGithub(db, m.author, at);
    }
    if (!thread) {
      return;
    }
    upsertSubject(db, thread, at);
    if (typeof meta.openedBy === "string" && isGithubUser(meta.openedBy)) {
      const who = seeGithub(db, meta.openedBy, at);
      putEdge(db, thread.key, EdgeKind.authoredBy, who, "ingest", at);
    }
    const asked = meta.requested as Record<string, unknown> | undefined;
    if (asked && typeof asked === "object") {
      for (const login of strings(asked.users).filter(isGithubUser)) {
        const who = seeGithub(db, login, at);
        putEdge(db, thread.key, EdgeKind.reviewRequested, who, "ingest", at);
      }
      for (const team of strings(asked.teams)) {
        const key = seeTeam(db, team, at);
        putEdge(db, thread.key, EdgeKind.reviewRequested, key, "ingest", at);
      }
    }
    return;
  }
  if (m.channel === "slack" && isSlackUser(m.author)) {
    const who = seeSlack(db, m.author, m.author_name, at);
    // A thread is its root message: its author opened it. A DM has none.
    const ts = typeof meta.ts === "string" ? meta.ts : null;
    const root =
      typeof meta.thread_ts === "string" && meta.thread_ts
        ? meta.thread_ts
        : ts;
    if (thread && ts && root === ts && thread.key.endsWith(`:${ts}`)) {
      upsertSubject(db, thread, at);
      putEdge(db, thread.key, EdgeKind.authoredBy, who, "ingest", at);
    }
  }
}

// Who a PR's own read says it is by, has reviewed it and is asked: the asks
// are replaced by what it asks now (a review given takes its ask off).
export interface PrPeople {
  author: string | null;
  reviewers: string[];
  requestedUsers: string[];
  requestedTeams: string[];
}

export function writePrPeople(
  db: Database,
  prKey: string,
  people: PrPeople,
  at: string,
): void {
  db.transaction(() => {
    if (people.author && isGithubUser(people.author)) {
      const who = seeGithub(db, people.author, at);
      putEdge(db, prKey, EdgeKind.authoredBy, who, "github", at);
    }
    for (const login of people.reviewers.filter(isGithubUser)) {
      const who = seeGithub(db, login, at);
      putEdge(db, prKey, EdgeKind.reviewedBy, who, "github", at);
    }
    const asked = new Set([
      ...people.requestedUsers
        .filter(isGithubUser)
        .map((l) => seeGithub(db, l, at)),
      ...people.requestedTeams.map((t) => seeTeam(db, t, at)),
    ]);
    const had = db
      .query("SELECT to_key FROM edges WHERE from_key = ? AND kind = ?")
      .all(prKey, EdgeKind.reviewRequested) as { to_key: string }[];
    const drop = db.query(
      "DELETE FROM edges WHERE from_key = ? AND kind = ? AND to_key = ?",
    );
    for (const h of had) {
      if (!asked.has(h.to_key)) {
        drop.run(prKey, EdgeKind.reviewRequested, h.to_key);
      }
    }
    for (const key of asked) {
      putEdge(db, prKey, EdgeKind.reviewRequested, key, "github", at);
    }
  })();
}

// The teams an account is in, as its source says now: the set is replaced.
export function writeMembership(
  db: Database,
  identityKey: string,
  teams: string[],
  at: string,
): void {
  db.transaction(() => {
    const keep = new Set(teams.map((t) => seeTeam(db, t, at)));
    const had = db
      .query("SELECT to_key FROM edges WHERE from_key = ? AND kind = ?")
      .all(identityKey, EdgeKind.memberOf) as { to_key: string }[];
    for (const h of had) {
      if (!keep.has(h.to_key)) {
        db.query(
          "DELETE FROM edges WHERE from_key = ? AND kind = ? AND to_key = ?",
        ).run(identityKey, EdgeKind.memberOf, h.to_key);
      }
    }
    for (const key of keep) {
      putEdge(db, identityKey, EdgeKind.memberOf, key, "github", at);
    }
  })();
}

// Once per database: the identities every stored message names.
export const IDENTITIES_BACKFILLED = "identities.backfilled";

export function backfillIdentities(db: Database): void {
  if (db.query("SELECT 1 FROM kv WHERE key = ?").get(IDENTITIES_BACKFILLED)) {
    return;
  }
  db.transaction(() => {
    const rows = db
      .query(
        "SELECT channel, thread_key, author, author_name, meta, received_at FROM messages ORDER BY id",
      )
      .all() as IdentitySource[];
    for (const m of rows) {
      writeIdentities(db, m);
    }
    db.query("INSERT INTO kv (key, value) VALUES (?, ?)").run(
      IDENTITIES_BACKFILLED,
      new Date().toISOString(),
    );
  })();
}
