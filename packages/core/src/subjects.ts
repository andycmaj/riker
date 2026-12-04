// A Subject is a thing outside Riker that work is about (a PR, an issue, a
// Slack thread, a Notion page, a doc, a file), named by one key,
// `<source>:<id>`. This is the one door from a URL or a thread key to that
// key: every spelling a source has of one thing folds into the same key, or
// dedupe quietly breaks. Where a thread key exists, the key is that same
// string (GitHub's repo lowercased, since GitHub ignores its case). Parsing
// only: nothing here reads a store or fetches. docs/subjects-design.md.

import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

export const SubjectSource = {
  github: "github",
  slack: "slack",
  notion: "notion",
  url: "url",
  file: "file",
} as const;
export type SubjectSource = (typeof SubjectSource)[keyof typeof SubjectSource];

export const SubjectType = {
  pr: "pr",
  issue: "issue",
  // A GitHub number from a thread key: PRs and issues share the number
  // space, and the key alone cannot say which.
  issueOrPr: "issue-or-pr",
  repo: "repo",
  // A GitHub notification with no number (a release, a check suite).
  notification: "notification",
  thread: "thread",
  dm: "dm",
  page: "page",
  doc: "doc",
  file: "file",
  // One account on one source (github:@octo, slack:@U02ABC).
  identity: "identity",
  // A GitHub team (github:@org/team): identities are member_of it.
  team: "team",
  // A review submitted on a PR (github:owner/repo#N/review/<id>): it is
  // submitted_for the PR.
  review: "review",
} as const;
export type SubjectType = (typeof SubjectType)[keyof typeof SubjectType];

export interface SubjectRef {
  key: string;
  // One of SubjectSource, or another channel's thread key prefix.
  source: string;
  type: SubjectType;
  // What "open" opens; null when the key alone cannot say (a Slack thread
  // key carries no workspace).
  url: string | null;
}

// ── GitHub ──────────────────────────────────────────────────────────────

const GH_NUMBER_KEY = /^github:([^/#:@\s]+\/[^/#:\s]+)#(\d+)$/i;
const GH_NOTIFICATION_KEY = /^github:([^/#:@\s]+\/[^/#:\s]+):(\S+)$/i;
const GH_REPO_KEY = /^github:([^/#:@\s]+\/[^/#:\s]+)$/i;
const GH_REVIEW_KEY = /^github:([^/#:@\s]+\/[^/#:\s]+)#(\d+)\/review\/(\d+)$/i;
// /pull/N and every tab under it (/files, /commits, /checks), an issue,
// a repo's root.
const GH_PATH = /^\/([^/]+)\/([^/]+)(?:\/(pull|issues)\/(\d+))?(?:\/.*)?$/;
// Paths under a repo that are not one repo-level thing: a file, a tree.
const GH_REPO_ONLY = /^\/[^/]+\/[^/]+\/?$/;
// github.com/<first segment> that is never an owner.
const GH_RESERVED = new Set([
  "orgs",
  "settings",
  "notifications",
  "marketplace",
  "sponsors",
  "apps",
  "features",
  "topics",
  "search",
  "login",
  "pulls",
  "issues",
]);

function githubNumber(repo: string, n: number, type: SubjectType): SubjectRef {
  const r = repo.toLowerCase();
  const path = type === SubjectType.pr ? "pull" : "issues";
  return {
    key: `github:${r}#${n}`,
    source: SubjectSource.github,
    type,
    url: `https://github.com/${repo}/${path}/${n}`,
  };
}

// A review on a PR, by GitHub's number for it. Made by the PR read only:
// a link to a review (#pullrequestreview-<id>) is the PR.
export function githubReview(
  repo: string,
  number: number,
  id: number,
): SubjectRef {
  return {
    key: `github:${repo.toLowerCase()}#${number}/review/${id}`,
    source: SubjectSource.github,
    type: SubjectType.review,
    url: `https://github.com/${repo}/pull/${number}#pullrequestreview-${id}`,
  };
}

function githubRepo(repo: string): SubjectRef {
  return {
    key: `github:${repo.toLowerCase()}`,
    source: SubjectSource.github,
    type: SubjectType.repo,
    url: `https://github.com/${repo}`,
  };
}

function parseGithub(input: string): SubjectRef | null {
  if (input.startsWith("github:")) {
    const review = input.match(GH_REVIEW_KEY);
    if (review) {
      return githubReview(review[1], Number(review[2]), Number(review[3]));
    }
    const num = input.match(GH_NUMBER_KEY);
    if (num) {
      return githubNumber(num[1], Number(num[2]), SubjectType.issueOrPr);
    }
    const notif = input.match(GH_NOTIFICATION_KEY);
    if (notif) {
      return {
        key: `github:${notif[1].toLowerCase()}:${notif[2]}`,
        source: SubjectSource.github,
        type: SubjectType.notification,
        url: `https://github.com/${notif[1]}`,
      };
    }
    const repo = input.match(GH_REPO_KEY);
    return repo ? githubRepo(repo[1]) : null;
  }
  const u = webUrl(input);
  if (!u || hostOf(u) !== "github.com") {
    return null;
  }
  const m = u.pathname.match(GH_PATH);
  if (!m || GH_RESERVED.has(m[1].toLowerCase())) {
    return null;
  }
  const repo = `${m[1]}/${m[2].replace(/\.git$/, "")}`;
  if (m[3] && m[4]) {
    const type = m[3] === "issues" ? SubjectType.issue : SubjectType.pr;
    return githubNumber(repo, Number(m[4]), type);
  }
  return GH_REPO_ONLY.test(u.pathname) ? githubRepo(repo) : null;
}

// ── identities ──────────────────────────────────────────────────────────

const GH_IDENTITY_KEY = /^github:@([a-z0-9-]+)$/i;
const GH_TEAM_KEY = /^github:@([a-z0-9-]+)\/([a-z0-9._-]+)$/i;
const SLACK_IDENTITY_KEY = /^slack:@([UW][A-Z0-9]+)$/;

// A GitHub account, by login: GitHub ignores its case.
export function githubIdentity(login: string): SubjectRef {
  const l = login.toLowerCase();
  return {
    key: `github:@${l}`,
    source: SubjectSource.github,
    type: SubjectType.identity,
    url: `https://github.com/${l}`,
  };
}

// A GitHub team, as org/slug.
export function githubTeam(orgSlug: string): SubjectRef {
  const t = orgSlug.toLowerCase();
  const [org, slug] = t.split("/");
  return {
    key: `github:@${t}`,
    source: SubjectSource.github,
    type: SubjectType.team,
    url: `https://github.com/orgs/${org}/teams/${slug}`,
  };
}

// A Slack account, by its user id: the display name changes, the id not.
export function slackIdentity(userId: string): SubjectRef {
  return {
    key: `slack:@${userId}`,
    source: SubjectSource.slack,
    type: SubjectType.identity,
    url: null,
  };
}

// A Slack user id, not a bot's (B...) or a stand-in.
export function isSlackUser(id: string): boolean {
  return /^[UW][A-Z0-9]+$/.test(id);
}

function parseIdentity(input: string): SubjectRef | null {
  const team = input.match(GH_TEAM_KEY);
  if (team) {
    return githubTeam(`${team[1]}/${team[2]}`);
  }
  const gh = input.match(GH_IDENTITY_KEY);
  if (gh) {
    return githubIdentity(gh[1]);
  }
  const slack = input.match(SLACK_IDENTITY_KEY);
  return slack ? slackIdentity(slack[1]) : null;
}

// ── Slack ───────────────────────────────────────────────────────────────

// A ts, or dm; fixtures and old rows carry other words there.
const SLACK_KEY = /^slack:([A-Z0-9]+):(\S+)$/;
// /archives/<channel>/p<ts without its dot>
const SLACK_PATH = /^\/archives\/([A-Z0-9]+)(?:\/p(\d{7,}))?\/?$/;

// p1700000000123456 is ts 1700000000.123456.
function slackTs(p: string): string {
  return `${p.slice(0, -6)}.${p.slice(-6)}`;
}

// ts null: the DM itself, where a DM's messages outside any thread live.
function slackThread(
  channel: string,
  ts: string | null,
  url: string | null,
): SubjectRef {
  return {
    key: `slack:${channel}:${ts ?? "dm"}`,
    source: SubjectSource.slack,
    type: ts ? SubjectType.thread : SubjectType.dm,
    url,
  };
}

function parseSlack(input: string): SubjectRef | null {
  if (input.startsWith("slack:")) {
    const m = input.match(SLACK_KEY);
    return m ? slackThread(m[1], m[2] === "dm" ? null : m[2], null) : null;
  }
  const u = webUrl(input);
  if (!u || !hostOf(u).endsWith("slack.com")) {
    return null;
  }
  const m = u.pathname.match(SLACK_PATH);
  if (!m) {
    return null;
  }
  const [, channel, p] = m;
  const dm = channel.startsWith("D");
  // A reply's permalink names its thread: the thread is the node.
  const thread = u.searchParams.get("thread_ts");
  if (thread && /^\d+\.\d+$/.test(thread)) {
    const root = `${u.origin}/archives/${channel}/p${thread.replace(".", "")}`;
    return slackThread(channel, thread, root);
  }
  if (dm) {
    return slackThread(channel, null, `${u.origin}/archives/${channel}`);
  }
  if (!p) {
    return null;
  }
  return slackThread(
    channel,
    slackTs(p),
    `${u.origin}/archives/${channel}/p${p}`,
  );
}

// ── Notion ──────────────────────────────────────────────────────────────

const NOTION_KEY = /^notion:([0-9a-f]{32})$/;
// The page id ends the last path segment, after the slug and a dash, or is
// the whole segment, with or without its dashes; a ?p= names a page opened
// over another.
const NOTION_ID = /(?:^|-)([0-9a-f]{32})$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function notionPage(id: string): SubjectRef {
  const hex = id.replaceAll("-", "").toLowerCase();
  return {
    key: `notion:${hex}`,
    source: SubjectSource.notion,
    type: SubjectType.page,
    url: `https://www.notion.so/${hex}`,
  };
}

function notionIdIn(segment: string): string | null {
  if (UUID.test(segment)) {
    return segment;
  }
  return segment.match(NOTION_ID)?.[1] ?? null;
}

function parseNotion(input: string): SubjectRef | null {
  if (input.startsWith("notion:")) {
    const m = input.match(NOTION_KEY);
    return m ? notionPage(m[1]) : null;
  }
  const u = webUrl(input);
  if (!u) {
    return null;
  }
  const host = hostOf(u);
  if (host !== "notion.so" && !host.endsWith(".notion.site")) {
    return null;
  }
  const opened = u.searchParams.get("p");
  if (opened && notionIdIn(opened)) {
    return notionPage(notionIdIn(opened)!);
  }
  const last = u.pathname.split("/").filter(Boolean).pop() ?? "";
  const id = notionIdIn(last);
  return id ? notionPage(id) : null;
}

// ── files ───────────────────────────────────────────────────────────────

function parseFile(input: string): SubjectRef | null {
  let path: string | null = null;
  // A scheme is any case: FILE:///x is file:///x.
  const scheme = input.slice(0, "file://".length).toLowerCase();
  if (scheme.startsWith("file:") && scheme !== "file://") {
    path = input.slice("file:".length);
  } else if (isAbsolute(input)) {
    path = input;
  } else if (scheme === "file://") {
    try {
      const u = new URL(input);
      if (u.host && u.host !== "localhost") {
        return null;
      }
      path = fileURLToPath(u);
    } catch {
      return null;
    }
  }
  if (!path || !isAbsolute(path)) {
    return null;
  }
  return {
    key: `file:${path}`,
    source: SubjectSource.file,
    type: SubjectType.file,
    url: path,
  };
}

// ── any other web address ───────────────────────────────────────────────

// One address however it was written: a scheme or host in capitals, a
// trailing slash are the same doc.
export function canonicalUrl(u: URL): string {
  const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : "";
  return `${u.protocol}//${u.host}${path}${u.search}${u.hash}`;
}

function parseUrl(input: string): SubjectRef | null {
  if (input.startsWith("url:")) {
    const inner = webUrl(input.slice("url:".length));
    return inner ? parseUrl(inner.toString()) : null;
  }
  const u = webUrl(input);
  if (!u) {
    return null;
  }
  const url = canonicalUrl(u);
  return {
    key: `url:${url}`,
    source: SubjectSource.url,
    type: SubjectType.doc,
    url,
  };
}

function webUrl(input: string): URL | null {
  if (!URL.canParse(input)) {
    return null;
  }
  const u = new URL(input);
  return u.protocol === "http:" || u.protocol === "https:" ? u : null;
}

function hostOf(u: URL): string {
  return u.host.toLowerCase().replace(/^www\./, "");
}

// Another channel's thread key (timer:<id>) is a thread of that source,
// keyed as it is, so a message on it routes like any other. A source this
// file parses never falls through to here.
const OTHER_KEY = /^([a-z][a-z0-9-]*):(\S+)$/;
const PARSED: ReadonlySet<string> = new Set(Object.values(SubjectSource));

function parseOtherKey(input: string): SubjectRef | null {
  const m = input.match(OTHER_KEY);
  if (!m || PARSED.has(m[1]) || m[2].startsWith("//")) {
    return null;
  }
  return { key: input, source: m[1], type: SubjectType.thread, url: null };
}

// Most specific first: a URL no source knows is a plain url: Subject.
const PARSERS: ((input: string) => SubjectRef | null)[] = [
  parseIdentity,
  parseGithub,
  parseSlack,
  parseNotion,
  parseFile,
  parseUrl,
  parseOtherKey,
];

export function parseSubject(urlOrKey: string): SubjectRef | null {
  const input = urlOrKey.trim();
  if (!input) {
    return null;
  }
  for (const parse of PARSERS) {
    const ref = parse(input);
    if (ref) {
      return ref;
    }
  }
  return null;
}

export function subjectKey(urlOrKey: string): string | null {
  return parseSubject(urlOrKey)?.key ?? null;
}

// A GitHub PR or issue (or a thread key that may be either): its repo as
// written in the URL, and its number.
export function githubItem(
  ref: SubjectRef,
): { repo: string; number: number } | null {
  if (ref.source !== SubjectSource.github) {
    return null;
  }
  const m = ref.key.match(GH_NUMBER_KEY);
  if (!m) {
    return null;
  }
  const fromUrl = ref.url?.match(/github\.com\/([^/]+\/[^/]+)\//);
  return { repo: fromUrl?.[1] ?? m[1], number: Number(m[2]) };
}

// Whether a ref can be a PR: a /pull/ URL, or a thread key's bare number.
export function maybePr(ref: SubjectRef): boolean {
  return ref.type === SubjectType.pr || ref.type === SubjectType.issueOrPr;
}

// Endpoints that are Riker's own nodes, not Subjects.
export function taskNode(id: number): string {
  return `task:${id}`;
}

export function projectNode(id: number): string {
  return `project:${id}`;
}

// A human, Riker's own node (the people table): identities are identity_of
// one.
export function personNode(id: number): string {
  return `person:${id}`;
}

export function personOf(node: string): number | null {
  const m = node.match(/^person:(\d+)$/);
  return m ? Number(m[1]) : null;
}

// The task a `task:<id>` endpoint names.
export function taskOf(node: string): number | null {
  const m = node.match(/^task:(\d+)$/);
  return m ? Number(m[1]) : null;
}

export function projectOf(node: string): number | null {
  const m = node.match(/^project:(\d+)$/);
  return m ? Number(m[1]) : null;
}
