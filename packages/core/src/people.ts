// People: humans, each with any number of identities (core/identities.ts)
// tied by `identity_of` edges, and the owner's own row (`me`).
//
// Linking is deterministic and no model decides it. Exact rules link on
// their own, keeping their evidence on the edge: the owner's own accounts
// (the gh login, the Slack self id) and one Slack and one GitHub account
// with the same email. Fuzzy rules (the same name on two sources) only
// propose, one pair to a System task; the owner's y links them, x keeps a
// `not_identity_of` edge so no rule pairs them again. No move verb writes
// here: only the owner's keys and the connectors' rules do.
// docs/subjects-design.md, People.

import { EdgeKind } from "./edges";
import { putEdge, seeGithub, seeSlack } from "./identities";
import { logger } from "./log";
import type { Store } from "./store";
import {
  githubIdentity,
  parseSubject,
  personNode,
  personOf,
  SubjectSource,
  SubjectType,
  taskNode,
} from "./subjects";
import {
  Kind,
  ProposalSource,
  ProposalStatus,
  type DocProposalRow,
} from "./types";

const log = logger("people");

export interface PersonRow {
  id: number;
  name: string;
  me: number;
  note: string;
  created_at: string;
}

export interface IdentityRow {
  key: string;
  source: string;
  type: string;
  title: string | null;
  url: string | null;
  meta: string;
  first_seen: string;
  fetched_at: string | null;
}

// The proposals' `doc`: a pair of accounts, not a brain doc.
export const PEOPLE_DOC = "People";

function identityRow(store: Store, key: string): IdentityRow | null {
  return store.db
    .query("SELECT * FROM subjects WHERE key = ?")
    .get(key) as IdentityRow | null;
}

function metaOf(row: IdentityRow): Record<string, unknown> {
  try {
    return JSON.parse(row.meta) as Record<string, unknown>;
  } catch {
    return {};
  }
}

// What to call one account: its profile's name, else its title or handle.
export function identityName(row: IdentityRow): string {
  const name = metaOf(row).name;
  if (typeof name === "string" && name) {
    return name;
  }
  return row.title ?? handleOf(row.key);
}

// github:@octo -> octo, slack:@U02ABC -> U02ABC.
export function handleOf(key: string): string {
  return key.slice(key.indexOf("@") + 1);
}

// "github @octo", "slack Jane Doe": where an account lives, and who.
export function identityLabel(row: IdentityRow): string {
  const source = row.source;
  if (source === SubjectSource.github) {
    const name = identityName(row);
    const login = handleOf(row.key);
    return name.toLowerCase() === login
      ? `github @${login}`
      : `github @${login} (${name})`;
  }
  return `${source} ${identityName(row)}`;
}

// ── people rows ─────────────────────────────────────────────────────────

export function getPerson(store: Store, id: number): PersonRow | null {
  return store.db
    .query("SELECT * FROM people WHERE id = ?")
    .get(id) as PersonRow | null;
}

export function listPeople(store: Store): PersonRow[] {
  return store.db
    .query("SELECT * FROM people ORDER BY me DESC, name COLLATE NOCASE")
    .all() as PersonRow[];
}

export function mePerson(store: Store): PersonRow | null {
  return store.db
    .query("SELECT * FROM people WHERE me = 1")
    .get() as PersonRow | null;
}

function createPerson(store: Store, name: string, me = false): PersonRow {
  const { lastInsertRowid } = store.db
    .query("INSERT INTO people (name, me, created_at) VALUES (?, ?, ?)")
    .run(name, me ? 1 : 0, store.now());
  return getPerson(store, Number(lastInsertRowid))!;
}

// The person an identity belongs to, if any.
export function personFor(store: Store, identityKey: string): number | null {
  const row = store.db
    .query(
      "SELECT to_key FROM edges WHERE from_key = ? AND kind = ? AND state = 'confirmed'",
    )
    .get(identityKey, EdgeKind.identityOf) as { to_key: string } | null;
  return row ? personOf(row.to_key) : null;
}

export function identitiesOf(store: Store, personId: number): IdentityRow[] {
  return store.db
    .query(
      `SELECT s.* FROM edges e JOIN subjects s ON s.key = e.from_key
       WHERE e.kind = ? AND e.to_key = ? AND e.state = 'confirmed'
       ORDER BY s.source, s.key`,
    )
    .all(EdgeKind.identityOf, personNode(personId)) as IdentityRow[];
}

// One identity to one person. An identity another person holds is left
// where it is, and that person is returned.
function link(
  store: Store,
  identityKey: string,
  personId: number,
  by: string,
  evidence: Record<string, unknown>,
): number | null {
  const held = personFor(store, identityKey);
  if (held !== null) {
    return held === personId ? null : held;
  }
  putEdge(
    store.db,
    identityKey,
    EdgeKind.identityOf,
    personNode(personId),
    by,
    store.now(),
    evidence,
  );
  return null;
}

function unlink(store: Store, identityKey: string): void {
  store.db
    .query("DELETE FROM edges WHERE from_key = ? AND kind = ?")
    .run(identityKey, EdgeKind.identityOf);
}

// ── the owner ───────────────────────────────────────────────────────────

// An account a source says is the owner's (the gh login, the Slack self
// id) is person:me, whoever held it before: the source is the authority.
export function claimMine(
  store: Store,
  identityKey: string,
  rule: string,
): void {
  const row = identityRow(store, identityKey);
  if (!row) {
    return;
  }
  store.batch(() => {
    const me = mePerson(store) ?? createPerson(store, identityName(row), true);
    const held = personFor(store, identityKey);
    if (held === me.id) {
      return;
    }
    if (held !== null) {
      unlink(store, identityKey);
    }
    link(store, identityKey, me.id, `rule:${rule}`, { rule });
  });
}

export function claimGithubLogin(store: Store, login: string): void {
  claimMine(store, seeGithub(store.db, login, store.now()), "gh-login");
}

export function claimSlackSelf(
  store: Store,
  userId: string,
  name: string | null,
): void {
  claimMine(store, seeSlack(store.db, userId, name, store.now()), "slack-self");
}

// The owner's identity keys.
export function myIdentities(store: Store): string[] {
  const me = mePerson(store);
  return me ? identitiesOf(store, me.id).map((r) => r.key) : [];
}

// The teams, as org/slug, the owner's accounts are member_of.
export function myTeams(store: Store): string[] {
  const mine = myIdentities(store);
  if (mine.length === 0) {
    return [];
  }
  const rows = store.db
    .query(
      `SELECT DISTINCT to_key FROM edges WHERE kind = ?
       AND from_key IN (SELECT value FROM json_each(?))`,
    )
    .all(EdgeKind.memberOf, JSON.stringify(mine)) as { to_key: string }[];
  return rows.map((r) => handleOf(r.to_key));
}

// ── profiles (what the exact rules read) ────────────────────────────────

function setMeta(
  store: Store,
  key: string,
  fields: Record<string, string | null>,
): void {
  const row = identityRow(store, key);
  if (!row) {
    return;
  }
  const meta = metaOf(row);
  for (const [k, v] of Object.entries(fields)) {
    if (v) {
      meta[k] = v;
    } else {
      delete meta[k];
    }
  }
  store.db
    .query("UPDATE subjects SET meta = ?, fetched_at = ? WHERE key = ?")
    .run(JSON.stringify(meta), store.now(), key);
}

// A Slack profile read: its name, and its email when the token may read it.
export function seeSlackProfile(
  store: Store,
  userId: string,
  name: string | null,
  email: string | null,
): void {
  const key = seeSlack(store.db, userId, name, store.now());
  setMeta(store, key, { email: email?.toLowerCase() ?? null });
}

// A GitHub profile read: its name, and its public email (GitHub shows only
// a verified address there).
export function seeGithubProfile(
  store: Store,
  login: string,
  name: string | null,
  email: string | null,
): void {
  const key = seeGithub(store.db, login, store.now());
  setMeta(store, key, { name, email: email?.toLowerCase() ?? null });
}

// GitHub accounts whose profile is worth one read each: never read, and
// only while some Slack account has an email to match (without one, as when
// the token cannot read emails, nothing is read).
export function githubToProfile(store: Store, limit: number): string[] {
  const any = store.db
    .query(
      `SELECT 1 FROM subjects WHERE source = 'slack' AND type = ?
       AND json_extract(meta, '$.email') IS NOT NULL LIMIT 1`,
    )
    .get(SubjectType.identity);
  if (!any) {
    return [];
  }
  const rows = store.db
    .query(
      `SELECT key FROM subjects WHERE source = 'github' AND type = ?
       AND fetched_at IS NULL ORDER BY first_seen DESC LIMIT ?`,
    )
    .all(SubjectType.identity, limit) as { key: string }[];
  return rows.map((r) => handleOf(r.key));
}

// ── rules ───────────────────────────────────────────────────────────────

interface Seen {
  row: IdentityRow;
  email: string | null;
  names: string[];
}

// Letters and digits only, so "Jane Doe" and "janedoe" are one name.
function squash(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Short names say too little to pair on.
const NAME_MIN = 5;

function seenIdentities(store: Store): Seen[] {
  const rows = store.db
    .query(
      "SELECT * FROM subjects WHERE type = ? AND source IN ('github', 'slack')",
    )
    .all(SubjectType.identity) as IdentityRow[];
  return rows.map((row) => {
    const meta = metaOf(row);
    const email = typeof meta.email === "string" ? meta.email : null;
    const names = [identityName(row), row.title ?? "", handleOf(row.key)]
      .filter((n) => row.source === "github" || n !== handleOf(row.key))
      .map(squash)
      .filter((n) => n.length >= NAME_MIN);
    return { row, email, names: [...new Set(names)] };
  });
}

// One person for two accounts: the one either already is, or a new one.
// Two different people already: nothing, since merging people waits on
// the owner.
function joinPair(
  store: Store,
  a: IdentityRow,
  b: IdentityRow,
  by: string,
  evidence: Record<string, unknown>,
): "linked" | "same" | "conflict" {
  const pa = personFor(store, a.key);
  const pb = personFor(store, b.key);
  if (pa !== null && pa === pb) {
    return "same";
  }
  if (pa !== null && pb !== null) {
    return "conflict";
  }
  store.batch(() => {
    const slack = a.source === "slack" ? a : b;
    const id = pa ?? pb ?? createPerson(store, identityName(slack)).id;
    link(store, a.key, id, by, evidence);
    link(store, b.key, id, by, evidence);
  });
  return "linked";
}

export interface RulesRun {
  linked: number;
  proposed: number;
}

// Every rule over every account, idempotent: the connectors run it after
// they learn something (a poll, a profile). GitHub accounts are indexed by
// email and name, so only pairs that share one are looked at.
export function runRules(store: Store): RulesRun {
  const seen = seenIdentities(store);
  const byEmail = new Map<string, Seen[]>();
  const byName = new Map<string, Seen[]>();
  const index = (map: Map<string, Seen[]>, k: string, v: Seen) =>
    map.set(k, [...(map.get(k) ?? []), v]);
  for (const g of seen.filter((x) => x.row.source === "github")) {
    if (g.email) {
      index(byEmail, g.email, g);
    }
    for (const n of g.names) {
      index(byName, n, g);
    }
  }
  const apart = new Set(
    (
      store.db
        .query("SELECT from_key, to_key FROM edges WHERE kind = ?")
        .all(EdgeKind.notIdentityOf) as { from_key: string; to_key: string }[]
    ).flatMap((e) => [
      pairId(e.from_key, e.to_key),
      pairId(e.to_key, e.from_key),
    ]),
  );
  const asked = openPairs(store);
  const out: RulesRun = { linked: 0, proposed: 0 };
  for (const s of seen.filter((x) => x.row.source === "slack")) {
    const sameEmail = s.email ? (byEmail.get(s.email) ?? []) : [];
    for (const g of sameEmail) {
      if (apart.has(pairId(g.row.key, s.row.key))) {
        continue;
      }
      const r = joinPair(store, g.row, s.row, "rule:email", { rule: "email" });
      if (r === "linked") {
        out.linked++;
      } else if (r === "conflict") {
        log.warn("email rule: two people already", {
          a: g.row.key,
          b: s.row.key,
        });
      }
    }
    const emailed = new Set(sameEmail.map((g) => g.row.key));
    const sameName = new Map<string, Seen>();
    for (const n of s.names) {
      for (const g of byName.get(n) ?? []) {
        sameName.set(g.row.key, g);
      }
    }
    for (const g of sameName.values()) {
      const id = pairId(g.row.key, s.row.key);
      if (emailed.has(g.row.key) || apart.has(id) || asked.has(id)) {
        continue;
      }
      const pg = personFor(store, g.row.key);
      const ps = personFor(store, s.row.key);
      if (pg !== null && (pg === ps || ps !== null)) {
        continue;
      }
      proposePair(store, g.row, s.row, "same-name");
      asked.add(id);
      out.proposed++;
    }
  }
  return out;
}

// ── proposals ───────────────────────────────────────────────────────────

export interface Pair {
  github: string;
  slack: string;
  rule: string;
}

function pairId(github: string, slack: string): string {
  return `${github} ${slack}`;
}

export function parsePair(text: string): Pair | null {
  try {
    const v = JSON.parse(text) as Partial<Pair>;
    return typeof v.github === "string" && typeof v.slack === "string"
      ? { github: v.github, slack: v.slack, rule: v.rule ?? "" }
      : null;
  } catch {
    return null;
  }
}

// Pairs asked about and not yet answered no: open ones and accepted ones.
function openPairs(store: Store): Set<string> {
  const rows = store.db
    .query("SELECT proposed FROM doc_proposals WHERE doc = ? AND status != ?")
    .all(PEOPLE_DOC, ProposalStatus.rejected) as { proposed: string }[];
  const out = new Set<string>();
  for (const r of rows) {
    const p = parsePair(r.proposed);
    if (p) {
      out.add(pairId(p.github, p.slack));
    }
  }
  return out;
}

const RULE_WORDS: Record<string, string> = {
  "same-name": "they go by the same name",
};

const KEYS = "y: they are one person. x: they are not.";

export function pairText(store: Store, pair: Pair): string {
  const g = identityRow(store, pair.github);
  const s = identityRow(store, pair.slack);
  const said = (r: IdentityRow | null, key: string) =>
    r ? identityLabel(r) : key;
  return `${said(s, pair.slack)} and ${said(g, pair.github)} may be one person: ${RULE_WORDS[pair.rule] ?? pair.rule}.`;
}

function proposePair(
  store: Store,
  g: IdentityRow,
  s: IdentityRow,
  rule: string,
): void {
  const pair: Pair = { github: g.key, slack: s.key, rule };
  const reason = pairText(store, pair);
  store.batch(() => {
    const task = store.createTask({
      title: `Same person? ${identityName(s)} on Slack, @${handleOf(g.key)} on GitHub`,
      summary: `${reason}\n\n${KEYS}`,
      kind: Kind.system,
      channel: "owner",
    });
    store.addProposal({
      taskId: task.id,
      doc: PEOPLE_DOC,
      source: ProposalSource.rule,
      base: "",
      proposed: JSON.stringify(pair),
      reason,
    });
  });
}

// The owner's y on a pair: one person, by their word.
export function acceptPair(store: Store, p: DocProposalRow): string {
  const pair = parsePair(p.proposed);
  const g = pair ? identityRow(store, pair.github) : null;
  const s = pair ? identityRow(store, pair.slack) : null;
  if (!pair || !g || !s) {
    return "that pair is gone";
  }
  const r = joinPair(store, g, s, "owner", { rule: pair.rule, said: "yes" });
  if (r === "conflict") {
    return `${identityLabel(g)} and ${identityLabel(s)} are two people already`;
  }
  const id = personFor(store, g.key);
  const person = id === null ? null : getPerson(store, id);
  return `linked ${identityLabel(g)} and ${identityLabel(s)}${person ? ` as ${person.name}` : ""}`;
}

// The owner's x: these two are not one person, for good.
export function rejectPair(store: Store, p: DocProposalRow): string {
  const pair = parsePair(p.proposed);
  if (!pair) {
    return "";
  }
  putEdge(
    store.db,
    pair.github,
    EdgeKind.notIdentityOf,
    pair.slack,
    "owner",
    store.now(),
  );
  return "kept apart";
}

// ── readers ─────────────────────────────────────────────────────────────

export interface PersonView {
  person: PersonRow | null;
  // Every account of the person, or the one account with no person.
  identities: IdentityRow[];
}

// Each identity's person and every name that person goes by, for search:
// an @name finds a row through any of a person's accounts.
export function namesByIdentity(
  store: Store,
): Map<string, { who: string; names: string[] }> {
  const rows = store.db
    .query(
      `SELECT e.from_key, e.to_key, s.title, s.meta, s.source, s.type, s.key,
              s.url, s.first_seen, s.fetched_at, p.name AS person
       FROM edges e JOIN subjects s ON s.key = e.from_key
       JOIN people p ON 'person:' || p.id = e.to_key
       WHERE e.kind = ? AND e.state = 'confirmed'`,
    )
    .all(EdgeKind.identityOf) as (IdentityRow & {
    from_key: string;
    to_key: string;
    person: string;
  })[];
  const byPerson = new Map<string, Set<string>>();
  for (const r of rows) {
    const set = byPerson.get(r.to_key) ?? new Set([r.person]);
    set.add(identityName(r));
    set.add(handleOf(r.key));
    byPerson.set(r.to_key, set);
  }
  const out = new Map<string, { who: string; names: string[] }>();
  for (const r of rows) {
    out.set(r.from_key, {
      who: r.person,
      names: [...(byPerson.get(r.to_key) ?? [])],
    });
  }
  return out;
}

// The identity key a message's author is, if it is one.
export function authorIdentity(channel: string, author: string): string | null {
  if (channel === "github") {
    return author && author !== "github" ? githubIdentity(author).key : null;
  }
  if (channel === "slack") {
    return parseSubject(`slack:@${author}`)?.key ?? null;
  }
  return null;
}

// The people on one task: who opened, asked about or reviewed its
// Subjects, and who wrote what was filed on it. Grouped by person; an
// account with no person stands alone. The owner is left out.
export function peopleOnTask(store: Store, taskId: number): PersonView[] {
  const subjects = (
    store.db
      .query("SELECT DISTINCT to_key FROM edges WHERE from_key = ?")
      .all(taskNode(taskId)) as { to_key: string }[]
  ).map((r) => r.to_key);
  const keys = new Set<string>();
  if (subjects.length) {
    const rows = store.db
      .query(
        `SELECT DISTINCT to_key FROM edges
         WHERE from_key IN (SELECT value FROM json_each(?))
         AND kind IN (?, ?, ?)`,
      )
      .all(
        JSON.stringify(subjects),
        EdgeKind.authoredBy,
        EdgeKind.reviewRequested,
        EdgeKind.reviewedBy,
      ) as { to_key: string }[];
    for (const r of rows) {
      keys.add(r.to_key);
    }
  }
  for (const m of store.messagesForTask(taskId)) {
    const key = m.from_me ? null : authorIdentity(m.channel, m.author);
    if (key) {
      keys.add(key);
    }
  }
  const mine = new Set(myIdentities(store));
  const groups = new Map<string, PersonView>();
  for (const key of keys) {
    if (mine.has(key)) {
      continue;
    }
    const row = identityRow(store, key);
    if (!row || row.type !== SubjectType.identity) {
      continue;
    }
    const id = personFor(store, key);
    const group = id === null ? `i:${key}` : `p:${id}`;
    if (!groups.has(group)) {
      groups.set(group, {
        person: id === null ? null : getPerson(store, id),
        identities: id === null ? [row] : identitiesOf(store, id),
      });
    }
  }
  return [...groups.values()];
}

export function personLine(v: PersonView): string {
  const accounts = v.identities.map(identityLabel).join(", ");
  if (!v.person) {
    return `- ${accounts}`;
  }
  const note = v.person.note ? `: ${v.person.note}` : "";
  return `- ${v.person.name} (p${v.person.id}; ${accounts})${note}`;
}

// The brief's People section: names and notes only for people on the
// task's own Subjects.
export function peopleBlock(
  store: Store,
  taskId: number,
  limit = 12,
): string | null {
  const views = peopleOnTask(store, taskId).slice(0, limit);
  if (views.length === 0) {
    return null;
  }
  return ["## People on this task", ...views.map(personLine)].join("\n");
}

// p12, an identity key, or a name or handle one person (or one unlinked
// account) goes by.
export function findPeople(store: Store, who: string): PersonView[] {
  const want = who.trim().replace(/^@/, "");
  const ref = want.match(/^p(\d+)$/i);
  if (ref) {
    const person = getPerson(store, Number(ref[1]));
    return person
      ? [{ person, identities: identitiesOf(store, person.id) }]
      : [];
  }
  const asKey = parseSubject(want);
  if (asKey?.type === SubjectType.identity) {
    const row = identityRow(store, asKey.key);
    if (!row) {
      return [];
    }
    const id = personFor(store, row.key);
    const person = id === null ? null : getPerson(store, id);
    return [
      { person, identities: person ? identitiesOf(store, person.id) : [row] },
    ];
  }
  const word = squash(want);
  if (!word) {
    return [];
  }
  const out = new Map<string, PersonView>();
  for (const p of listPeople(store)) {
    const ids = identitiesOf(store, p.id);
    const names = [
      p.name,
      ...ids.map(identityName),
      ...ids.map((r) => handleOf(r.key)),
    ];
    if (names.some((n) => squash(n).includes(word))) {
      out.set(`p:${p.id}`, { person: p, identities: ids });
    }
  }
  for (const s of seenIdentities(store)) {
    const handle = handleOf(s.row.key).toLowerCase();
    if (
      personFor(store, s.row.key) === null &&
      (s.names.some((n) => n.includes(word)) || handle.includes(word))
    ) {
      out.set(`i:${s.row.key}`, { person: null, identities: [s.row] });
    }
  }
  return [...out.values()];
}

// ── what riker-tools says ───────────────────────────────────────────────

// Everyone with a person row, the owner first, and how many accounts are
// still no one's.
export function peopleText(store: Store): string {
  const lines = listPeople(store).map((p) =>
    personLine({ person: p, identities: identitiesOf(store, p.id) }).replace(
      /^- /,
      p.me ? "- (you) " : "- ",
    ),
  );
  const loose = seenIdentities(store).filter(
    (s) => personFor(store, s.row.key) === null,
  ).length;
  return [
    lines.length ? lines.join("\n") : "no people yet",
    loose
      ? `${loose} account${loose === 1 ? "" : "s"} not linked to anyone (riker-tools person <name> finds one)`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

const KIND_WORDS: Partial<Record<EdgeKind, string>> = {
  [EdgeKind.authoredBy]: "opened",
  [EdgeKind.reviewRequested]: "asked to review",
  [EdgeKind.reviewedBy]: "reviewed",
};

// One person (or account) in full: their accounts, the Subjects they
// opened, are asked to review or reviewed, and the open tasks on those.
export function personText(store: Store, who: string): string {
  const found = findPeople(store, who);
  if (found.length === 0) {
    return `no one goes by ${who}`;
  }
  if (found.length > 1) {
    return [
      `${found.length} match ${who}; say which:`,
      ...found.map(personLine),
    ].join("\n");
  }
  const view = found[0]!;
  const keys = view.identities.map((r) => r.key);
  const rows = store.db
    .query(
      `SELECT e.kind, s.key, s.title, s.state FROM edges e JOIN subjects s ON s.key = e.from_key
       WHERE e.to_key IN (SELECT value FROM json_each(?)) AND e.kind IN (?, ?, ?)
       ORDER BY e.at DESC LIMIT 40`,
    )
    .all(
      JSON.stringify(keys),
      EdgeKind.authoredBy,
      EdgeKind.reviewRequested,
      EdgeKind.reviewedBy,
    ) as {
    kind: EdgeKind;
    key: string;
    title: string | null;
    state: string | null;
  }[];
  const subjects = rows.map(
    (r) =>
      `- ${KIND_WORDS[r.kind] ?? r.kind} ${r.key}${r.title ? ` "${r.title}"` : ""}${r.state ? ` (${r.state})` : ""}`,
  );
  const teams = (
    store.db
      .query(
        `SELECT DISTINCT to_key FROM edges WHERE kind = ?
         AND from_key IN (SELECT value FROM json_each(?))`,
      )
      .all(EdgeKind.memberOf, JSON.stringify(keys)) as { to_key: string }[]
  ).map((r) => handleOf(r.to_key));
  return [
    personLine(view),
    teams.length ? `Teams: ${teams.join(", ")}` : "",
    subjects.length ? ["Subjects:", ...subjects].join("\n") : "",
  ]
    .filter(Boolean)
    .join("\n");
}
