// Code reviews on the owner's own PRs as Subjects (docs/subjects-design.md,
// Code review nodes): one node per review submitted on a PR an open task
// works on, `submitted_for` that PR. A PR read (@riker/github pr-status.ts)
// says what GitHub holds; this file says which reviews are nodes, what each
// one says, and whether it is handled. A task whose PR has an unhandled
// review is in phase feedback (lanes.ts) until GitHub says the PR is ready
// to merge. Nothing here reads the database.

export const ReviewState = {
  approved: "approved",
  changes: "changes",
  commented: "commented",
  dismissed: "dismissed",
} as const;
export type ReviewState = (typeof ReviewState)[keyof typeof ReviewState];

// One inline thread a review opened: its first comment, and whether it is
// resolved. Replies are the PR's, not new reviews.
export interface ReviewThread {
  // Its first comment's id on GitHub; missing on a review read before ids
  // were.
  id?: number | null;
  path: string | null;
  line: number | null;
  body: string;
  resolved: boolean;
}

export interface ReviewMeta {
  author: string;
  bot: boolean;
  // Its author has a role in the repo (owner, member, collaborator).
  trusted?: boolean;
  submittedAt: string;
  commit: string | null;
  body: string;
  // Inline comments it holds, replies to other threads too.
  comments: number;
  threads: ReviewThread[];
  handled: boolean;
  // What handled it: dismissed, superseded, threads resolved, approved,
  // pushed after.
  why: string | null;
}

// A review as a PR read gives it.
export interface ReadReview {
  id: number;
  // GitHub's PullRequestReviewState: APPROVED, CHANGES_REQUESTED,
  // COMMENTED, DISMISSED (PENDING is the author's unsent draft).
  state: string;
  body: string;
  submittedAt: string | null;
  author: string | null;
  bot: boolean;
  trusted?: boolean;
  commit: string | null;
  comments: number;
}

// An inline thread as a PR read gives it: the review its first comment
// belongs to.
export interface ReadThread {
  id?: number | null;
  reviewId: number | null;
  resolved: boolean;
  path: string | null;
  line: number | null;
  body: string;
}

export interface ReviewNode {
  id: number;
  state: ReviewState;
  title: string;
  meta: ReviewMeta;
}

export interface ReviewRules {
  // Reviews submitted at or before this are not nodes: the PR was watched
  // from then on.
  since: string;
  // When the PR's head commit was made, as the read says.
  headAt: string | null;
  // The owner's own logins, lowercased: their reviews are not news.
  me: ReadonlySet<string>;
  // Bot logins (without [bot]) whose reviews are CI, not feedback.
  ignoreBots: ReadonlySet<string>;
}

// Bots that review as CI or chores, not as a reviewer: their reviews are
// left out (config github.reviewBotsIgnore replaces the list).
export const REVIEW_BOTS_IGNORED = [
  "github-actions",
  "dependabot",
  "renovate",
  "codecov",
  "sonarcloud",
  "reviewdog",
];

const STATE_OF: Record<string, ReviewState> = {
  APPROVED: ReviewState.approved,
  CHANGES_REQUESTED: ReviewState.changes,
  COMMENTED: ReviewState.commented,
  DISMISSED: ReviewState.dismissed,
};

const STATE_WORD: Record<ReviewState, string> = {
  approved: "approved",
  changes: "changes requested",
  commented: "commented",
  dismissed: "dismissed",
};

export function reviewWord(state: ReviewState): string {
  return STATE_WORD[state];
}

const botLogin = (login: string) => login.toLowerCase().replace(/\[bot\]$/, "");

// A review's one line: its body's first line, else its verdict.
export function reviewHeadline(state: ReviewState, body: string): string {
  const first = body
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  return first ?? reviewWord(state);
}

// Which reviews of one PR are nodes, and whether each is handled:
// - left out: unsent drafts, the owner's own, ignored bots, one submitted
//   before the PR was watched, and a reply-only review (no body, and no
//   thread of its own: its comments answer other threads);
// - handled: dismissed; superseded by a later review from the same
//   reviewer; with threads, once all are resolved; with none, an approval
//   at once, and changes or a comment once a commit lands after it.
export function reviewNodes(
  reviews: ReadReview[],
  threads: ReadThread[],
  rules: ReviewRules,
): ReviewNode[] {
  const own = new Map<number, ReviewThread[]>();
  for (const t of threads) {
    if (t.reviewId === null) {
      continue;
    }
    own.set(t.reviewId, [
      ...(own.get(t.reviewId) ?? []),
      {
        id: t.id ?? null,
        path: t.path,
        line: t.line,
        body: t.body,
        resolved: t.resolved,
      },
    ]);
  }
  const kept = reviews.filter((r) => {
    const state = STATE_OF[r.state];
    if (!state || !r.submittedAt || !r.author) {
      return false;
    }
    const login = r.author.toLowerCase();
    if (rules.me.has(login)) {
      return false;
    }
    if (r.bot && rules.ignoreBots.has(botLogin(login))) {
      return false;
    }
    if (r.submittedAt <= rules.since) {
      return false;
    }
    const replyOnly =
      state === ReviewState.commented &&
      !r.body.trim() &&
      (own.get(r.id) ?? []).length === 0;
    return !replyOnly;
  });
  const latest = new Map<string, string>();
  for (const r of kept) {
    const who = r.author!.toLowerCase();
    if (!latest.has(who) || r.submittedAt! > latest.get(who)!) {
      latest.set(who, r.submittedAt!);
    }
  }
  return kept.map((r) => {
    const state = STATE_OF[r.state]!;
    const mine = own.get(r.id) ?? [];
    const why = handledBy(state, r, mine, latest, rules.headAt);
    return {
      id: r.id,
      state,
      title: reviewHeadline(state, r.body),
      meta: {
        author: r.author!,
        bot: r.bot,
        trusted: r.trusted ?? false,
        submittedAt: r.submittedAt!,
        commit: r.commit,
        body: r.body,
        comments: r.comments,
        threads: mine,
        handled: why !== null,
        why,
      },
    };
  });
}

function handledBy(
  state: ReviewState,
  r: ReadReview,
  threads: ReviewThread[],
  latest: Map<string, string>,
  headAt: string | null,
): string | null {
  if (state === ReviewState.dismissed) {
    return "dismissed";
  }
  if (latest.get(r.author!.toLowerCase())! > r.submittedAt!) {
    return "superseded";
  }
  if (threads.length > 0) {
    return threads.every((t) => t.resolved) ? "threads resolved" : null;
  }
  if (state === ReviewState.approved) {
    return "approved";
  }
  return headAt && headAt > r.submittedAt! ? "pushed after" : null;
}

// GitHub's mergeStateStatus, lowercased, that means ready to merge: no
// review, thread, check or conflict in the way.
export const READY_TO_MERGE = ["clean", "has_hooks"];

// What feedback waiting on a task's PRs is called, by the most pressing
// unhandled review: changes asked beat a comment, which beats an approval.
export function feedbackWord(states: ReviewState[]): string | null {
  if (states.includes(ReviewState.changes)) {
    return "changes requested";
  }
  if (states.includes(ReviewState.commented)) {
    return "review submitted";
  }
  return states.includes(ReviewState.approved) ? "approved, with notes" : null;
}

// The rail's mark for a review's verdict (single-cell glyphs, lanes.ts).
export const REVIEW_MARK: Record<ReviewState, string> = {
  approved: "✓",
  changes: "✗",
  commented: "○",
  dismissed: "–",
};
