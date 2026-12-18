// Issues in the repos the owner watches (github.watch), which the
// participating notifications feed never carries: a new issue, and each new
// comment on one. Two REST calls a repo a poll (issues and comments updated
// since its cursor). An issue the owner takes part in (author, assignee, a
// mention, or a notification already on its thread) is left to the
// notifications, so one event is not in the inbox twice. Pull requests are
// the notifications' too. An edit or a close makes no message.

import { mapLimit } from "@riker/core/concurrent";
import type { NewMessage } from "@riker/core/store";
import type { GhApi, GhItem } from "./ingest";

export const WATCHED = "watched";

export interface GhIssue extends GhItem {
  number: number;
  title: string;
  pull_request?: unknown;
  assignees?: { login?: string }[] | null;
}

export interface GhIssueComment extends GhItem {
  id: number;
  issue_url: string;
}

// A page this full may have more behind it: the cursor stops at its last
// row instead of now, so the next poll reads on from there.
export const ISSUE_PAGE = 50;

export interface WatchedRead {
  messages: NewMessage[];
  // Where this repo's next read starts.
  cursor: string;
}

const issueNumber = (url: string): number | null => {
  const m = url.match(/\/issues\/(\d+)$/);
  return m ? Number(m[1]) : null;
};

function mentions(text: string | null | undefined, me: string): boolean {
  if (!text) {
    return false;
  }
  const at = new RegExp(`(^|[^\\w/])@${literal(me)}(?![\\w-])`, "i");
  return at.test(text);
}

function literal(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function same(a: string | undefined | null, b: string): boolean {
  return !!a && a.toLowerCase() === b.toLowerCase();
}

// The owner takes part: GitHub notifies them of this issue already.
function participates(issue: GhIssue, me: string): boolean {
  return (
    same(issue.user?.login, me) ||
    (issue.assignees ?? []).some((a) => same(a.login, me)) ||
    mentions(issue.body, me)
  );
}

export const threadOf = (repo: string, n: number) => `github:${repo}#${n}`;

function message(
  repo: string,
  issue: GhIssue,
  what: "opened" | "commented",
  item: GhItem,
  externalId: string,
  me: string,
): NewMessage {
  const author = item.user?.login ?? "github";
  return {
    channel: "github",
    externalId,
    threadKey: threadOf(repo, issue.number),
    author,
    authorName: author,
    title: `${repo}#${issue.number} issue: ${issue.title} (${what}, watched repo)`,
    body: (item.body ?? "").trim() || issue.title,
    url: item.html_url ?? issue.html_url,
    receivedAt: item.created_at ?? item.updated_at ?? new Date().toISOString(),
    fromMe: same(author, me),
    meta: {
      repo,
      number: issue.number,
      type: "Issue",
      reason: WATCHED,
    },
  };
}

// Issues a comment names that the issues page did not hold (a busy repo):
// read one by one, a few at a time.
const LOOKUP_CONCURRENCY = 4;

export async function pollWatchedRepo(
  repo: string,
  sinceIso: string,
  startedAt: string,
  api: GhApi,
  me: string,
  // A notification already brought a message on this thread.
  notified: (threadKey: string) => boolean,
): Promise<WatchedRead> {
  const query = (extra: Record<string, string>) =>
    new URLSearchParams({
      since: sinceIso,
      sort: "updated",
      direction: "asc",
      per_page: String(ISSUE_PAGE),
      ...extra,
    }).toString();
  const [issues, comments] = (await Promise.all([
    api(`repos/${repo}/issues?${query({ state: "all" })}`),
    api(`repos/${repo}/issues/comments?${query({})}`),
  ])) as [GhIssue[], GhIssueComment[]];

  const byNumber = new Map(issues.map((i) => [i.number, i]));
  const missing = [
    ...new Set(
      comments
        .map((c) => issueNumber(c.issue_url))
        .filter((n): n is number => n !== null && !byNumber.has(n)),
    ),
  ];
  const looked = await mapLimit(
    missing,
    LOOKUP_CONCURRENCY,
    (n) => api(`repos/${repo}/issues/${n}`) as Promise<GhIssue>,
  );
  for (const i of looked) {
    byNumber.set(i.number, i);
  }

  const theirs = (issue: GhIssue | undefined): issue is GhIssue =>
    !!issue &&
    !issue.pull_request &&
    !participates(issue, me) &&
    !notified(threadOf(repo, issue.number));

  const out: NewMessage[] = [];
  for (const issue of issues) {
    if (theirs(issue) && (issue.created_at ?? "") >= sinceIso) {
      out.push(
        message(
          repo,
          issue,
          "opened",
          issue,
          `ghi:${repo}#${issue.number}`,
          me,
        ),
      );
    }
  }
  for (const c of comments) {
    const n = issueNumber(c.issue_url);
    const issue = n === null ? undefined : byNumber.get(n);
    // An edited comment comes back with a new updated_at; only a new one
    // is news.
    if (
      theirs(issue) &&
      (c.created_at ?? "") >= sinceIso &&
      !mentions(c.body, me)
    ) {
      out.push(message(repo, issue, "commented", c, `ghc:${c.id}`, me));
    }
  }
  out.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));

  const full = (rows: GhItem[]) =>
    rows.length >= ISSUE_PAGE ? (rows.at(-1)?.updated_at ?? null) : null;
  const stops = [full(issues), full(comments)].filter((s): s is string => !!s);
  const cursor = stops.length ? stops.sort()[0]! : startedAt;
  return { messages: out, cursor };
}
