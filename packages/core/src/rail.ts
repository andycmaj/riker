// The work rail: what still wants something from you, never a history. Rows
// sit oldest first inside each heading and never move; urgency shades a row
// in its place rather than lifting it. Tasks and projects only: messages
// and Advisor ideas live on the Board's Inbox, and the header's badge says
// when one needs you.

import { Lane, LANE_META, laneOf, type Tone } from "./lanes";
import type { ReviewState } from "./reviews";
import { SubjectSource } from "./subjects";
import {
  AgentState,
  Kind,
  PrState,
  TaskStatus,
  type Priority,
  type ProjectRow,
  type PrStatusRow,
  type TaskRow,
} from "./types";

// One PR a task works on, as its child row shows it.
export interface RailPr {
  key: string;
  repo: string;
  number: number;
  url: string;
  status: PrStatusRow | null;
  // Its reviews not handled yet (core/reviews.ts), each a row under it.
  reviews?: RailReview[];
}

// A review on a PR the task works on, as its row under the PR's shows it.
export interface RailReview {
  key: string;
  url: string | null;
  // The PR it was submitted for.
  pr: { key: string; repo: string; number: number; url: string };
  state: ReviewState;
  author: string;
  submittedAt: string;
  comments: number;
  // Its inline threads not resolved yet.
  open: number;
}

// One of the owner's open PRs, as the PR lens lists it (core/my-prs.ts):
// what GitHub's search last said of it, and the open task that has it.
export interface RailMinePr {
  key: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  // When it was opened: the row's age.
  createdAt: string;
  // Its head branch, for a task made from it.
  branch: string | null;
  status: PrStatusRow | null;
  task: TaskRow | null;
}

// A Slack thread a task follows, as its child row shows it. The rail nests
// a Subject only when it can change under the owner and may want a glance:
// a PR the task works on or reviews, and a thread it follows. What a task
// came from, what it refs and Notion pages (no message reaches Riker from
// one, so nothing says it changed) stay in the task's detail.
export interface RailThread {
  key: string;
  url: string | null;
  // What the thread is about: its first message, else its Subject title.
  title: string;
  // Where it is (#channel, a DM), when a message has said.
  where: string | null;
  // Who spoke last on it, and when; null before any message reached it.
  lastAuthor: string | null;
  lastAt: string | null;
  // Someone other than the owner spoke last: a reply waits on them.
  reply: boolean;
}

// Each Subject source's mark on a nested row, plain and in a Nerd Font:
// the source's own logo from Nerd Fonts' devicons (3.3 and later carry
// Slack and Notion). Single-cell glyphs only (lanes.ts says why).
export const SOURCE_MARK: Record<
  SubjectSource,
  { mark: string; nerdMark: string; word: string }
> = {
  // nf-dev-github
  github: { mark: "⎇", nerdMark: "\ue709", word: "GitHub" },
  // nf-dev-slack
  slack: { mark: "#", nerdMark: "\ue8a4", word: "Slack" },
  // nf-dev-notion
  notion: { mark: "¶", nerdMark: "\ue848", word: "Notion" },
  // nf-fa-link
  url: { mark: "↗", nerdMark: "\uf0c1", word: "link" },
  // nf-fa-file
  file: { mark: "▪", nerdMark: "\uf15b", word: "file" },
};

export function sourceMark(source: string, nerdFont: boolean): string {
  const m = SOURCE_MARK[source as SubjectSource] ?? SOURCE_MARK.url;
  return nerdFont ? m.nerdMark : m.mark;
}

// A task with more nested Subjects than this shows only the ones that want
// a glance, and one row saying how many more are quiet.
export const MAX_NESTED = 3;

// A task's PRs as the rail lists them: each is a child row under the
// task's own, so the task's row keeps its width for its title and ref.
// The last read of its one PR, when it has one, still words its lane.
export interface RailPrs {
  chip: PrStatusRow | null;
  rows: RailPr[];
  // The PR it reviews, when it has one: a Code Review task wears it.
  review?: RailPr;
  // It works on or reviews one not merged or closed, not only links it:
  // the PR and review lenses list it.
  onPr: boolean;
  // One of those PRs is not merged or closed: the reviews lens lists only
  // these.
  livePr: boolean;
}

// A project as the rail shows it: what is open in it and what is running.
export interface RailProject {
  project: ProjectRow;
  open: number;
  working: number;
  repos: string[];
  // Its manager (core/manager.ts), once the owner has talked to it.
  manager: ManagerInfo | null;
}

// What the project's row says of its manager. Active is a session a next
// line would resume (within the prompt cache's idle hour, config.chat);
// asleep is one past it, which starts over reading the chat back.
export const ManagerMark = {
  working: "working",
  waiting: "waiting",
  active: "active",
  asleep: "asleep",
} as const;
export type ManagerMark = (typeof ManagerMark)[keyof typeof ManagerMark];

// Beside the project's name; working shows the spinner instead. Apart from
// every lane mark (◆ is a task waiting on you, ◇ an idle agent).
export const MANAGER_GLYPH: Record<ManagerMark, string> = {
  working: "✦",
  waiting: "✦",
  active: "✦",
  asleep: "✧",
};

export const MANAGER_WORD: Record<ManagerMark, string> = {
  working: "manager working",
  waiting: "manager asks",
  active: "manager on",
  asleep: "manager asleep",
};

export interface ManagerInfo {
  id: number;
  state: AgentState;
  // When its task last changed: its last turn's end, or the start of the
  // one it is in.
  lastAt: string | null;
}

export function managerMark(
  info: ManagerInfo | null,
  now: Date,
  idleMinutes: number,
): ManagerMark | null {
  if (!info) {
    return null;
  }
  if (info.state === AgentState.working || info.state === AgentState.queued) {
    return ManagerMark.working;
  }
  // Never run as a manager yet (just made or promoted), or stopped.
  if (
    !info.lastAt ||
    info.state === AgentState.none ||
    info.state === AgentState.stopped
  ) {
    return ManagerMark.asleep;
  }
  const idle = now.getTime() - Date.parse(info.lastAt);
  const warm = idleMinutes <= 0 || idle <= idleMinutes * 60_000;
  if (!warm) {
    return ManagerMark.asleep;
  }
  return info.state === AgentState.waiting
    ? ManagerMark.waiting
    : ManagerMark.active;
}

export const Section = {
  home: "home",
  // Tasks a timer fired on that you have not opened since: first, so a
  // follow-up or schedule coming due is never below the fold.
  due: "due",
  wins: "wins",
  system: "system",
  tasks: "tasks",
  reviews: "reviews",
  later: "later",
  // The PR lens: one heading per repo, its title the repo's name.
  mine: "mine",
  // Under the PR and review lenses: the tasks on a PR the lens does not
  // list already (prTaskSection).
  onPrs: "onPrs",
} as const;
export type Section = (typeof Section)[keyof typeof Section];

export const SECTION_TITLES: Record<Section, string> = {
  home: "Home",
  due: "Due",
  wins: "Wins",
  system: "System",
  tasks: "Tasks",
  reviews: "Code Reviews",
  later: "For later",
  mine: "My open PRs",
  onPrs: "Tasks on PRs",
};

// The walk visits these in order; For later is never offered by Next, nor is
// a project row.
export const WALKED: Section[] = [
  "due",
  "wins",
  "system",
  "tasks",
  "reviews",
  "onPrs",
];

// A tag a row wears beside its mark: pinned as today's Win.
export const Tag = { win: "win" } as const;
export type Tag = (typeof Tag)[keyof typeof Tag];
export const TAG_MARK: Record<Tag, string> = { win: "★" };

export type RailItem =
  | {
      type: "task";
      key: string;
      task: TaskRow;
      lane: Lane;
      priority: Priority;
      slipped: boolean;
      at: string;
      // The project whose row it sits under in Tasks, folding with it.
      group: number | null;
      // The second row of a task that is also listed under Wins or Due:
      // the task sits in its project too, and that row is the
      // one counted, searched and gone to. Its key is `t<id>@<section>`.
      copy: boolean;
      // Tags the row's place does not already say (no ★ under Wins).
      tags: Tag[];
      // One of the task's PRs, as a row under the task's own: a copy whose
      // key is `t<id>/<the PR's Subject key>`.
      pr?: RailPr;
      // One of the Slack threads it follows, as a row under it the same way.
      thread?: RailThread;
      // A review on one of its PRs, as a row under that PR's.
      prReview?: RailReview;
      // What unhandled reviews on its PRs say, while its lane is feedback.
      feedback?: string;
      // A nested PR or thread that changed since the owner last looked at
      // the task (seen_at): a new reply, a new read of the PR.
      fresh?: boolean;
      // Its quiet nested Subjects, past MAX_NESTED, as one row (`t<id>/+`):
      // how many the rail left out. The task's detail lists them, and the
      // row opens to show them (expandRail).
      more?: number;
      // The +N row's left-out rows, in the order they would have shown.
      hidden?: RailItem[];
      // The +N row of a task opened to show all its nested Subjects.
      expanded?: boolean;
      // The last read of the PR whose chip the row wears.
      prStatus?: PrStatusRow | null;
      // A Code Review task (filed by a review request): the rail draws it
      // with its own compact row.
      review?: boolean;
      // The one PR a Code Review task reviews, worn on the task's own row
      // instead of as a child row under it.
      reviewPr?: RailPr;
      // A row of the PR lens for a PR this task has (key
      // `t<id>@mine/<PR key>`, `pr` set too, so the PR's keys reach it).
      mine?: RailMinePr;
      // The task works on or reviews a PR (RailPrs.onPr), one not merged
      // or closed (RailPrs.livePr).
      onPr?: boolean;
      livePr?: boolean;
    }
  | ({ type: "project"; key: string; at: string } & RailProject)
  // A row of the PR lens for a PR no open task has (key `m/<PR key>`).
  | { type: "pr"; key: string; at: string; mine: RailMinePr };

type TaskItem = Extract<RailItem, { type: "task" }>;

// A task's own key: what the selection, history and go-to hold. A copy's
// row key carries the section after an @.
export const taskKey = (taskId: number) => `t${taskId}`;
export function baseKey(key: string): string;
export function baseKey(key: string | null): string | null;
export function baseKey(key: string | null): string | null {
  if (key === null) {
    return null;
  }
  const m = key.match(/^t\d+(?=[@/])/);
  return m ? m[0] : key;
}

export const prRowKey = (taskId: number, prKey: string) =>
  `${taskKey(taskId)}/${prKey}`;

// A task's PR child row: listed, never counted.
export const isPrRow = (item: RailItem) =>
  item.type === "task" && item.pr !== undefined;

// Any row nested under a task's own (a PR, a thread, the +N row): listed,
// never counted. A PR lens row stands alone.
export const isChildRow = (item: RailItem) =>
  item.type === "task" &&
  item.mine === undefined &&
  (item.pr !== undefined ||
    item.thread !== undefined ||
    item.prReview !== undefined ||
    item.more !== undefined);

// How far a row sits in from its task's: a review under its PR is two.
export function childDepth(item: RailItem): number {
  if (item.type !== "task") {
    return 0;
  }
  return item.prReview ? 2 : isChildRow(item) ? 1 : 0;
}

// Whether a nested Subject changed since the owner last looked at its task
// (`seen`, null before they ever have): a thread whose last word is someone
// else's and came after, a PR a read said something new of after, or one
// not read yet (nobody knows).
export function changedSince(
  child: { pr?: RailPr; thread?: RailThread; prReview?: RailReview },
  seen: string | null | undefined,
): boolean {
  const after = (at: string | null | undefined) =>
    Boolean(at) && (!seen || at! > seen);
  if (child.prReview) {
    return after(child.prReview.submittedAt);
  }
  if (child.thread) {
    return child.thread.reply && after(child.thread.lastAt);
  }
  const s = child.pr?.status;
  return !s || after(s.changed_at);
}

// The row a key stands for: that row, else its task's own row, else the
// first copy of it (a done Win sits only under Wins).
export function rowFor(items: RailItem[], key: string | null): RailItem | null {
  if (key === null) {
    return null;
  }
  const exact = items.find((i) => i.key === key);
  if (exact) {
    return exact;
  }
  const base = baseKey(key);
  return (
    items.find((i) => i.key === base) ??
    items.find((i) => baseKey(i.key) === base) ??
    null
  );
}

export interface RailSection {
  section: Section;
  // Said instead of the section's own title (a repo in the PR lens).
  title?: string;
  items: RailItem[];
  // Tasks in it, folded ones included; project rows are not counted.
  count: number;
  // Wins only: how many of the day's are done.
  done?: number;
}

// The most Wins a day holds: few enough to stay a focus.
export const MAX_WINS = 5;

// A pinned task holds one of the day's MAX_WINS slots while the rail lists
// it under Wins. A done one does, because the box shows how the day went.
// A dropped one does not: its pin stays for the Wins tab's history, but
// the owner cannot see it to unpin it. Pinning, undo, the rail and the
// Wins tab all count by this one rule, so they never disagree.
export function holdsWinSlot(task: Pick<TaskRow, "kind" | "status">): boolean {
  return task.kind !== Kind.system && task.status !== TaskStatus.dropped;
}

// How many of a day's pins hold a slot. A dropped Win reopened after its
// slot was taken counts again, so a day can go past MAX_WINS: pinning then
// waits until the owner unpins enough to come back under.
export function winSlotsHeld(
  wins: readonly number[],
  taskOf: (id: number) => Pick<TaskRow, "kind" | "status"> | null,
): number {
  return wins.filter((id) => {
    const task = taskOf(id);
    return task !== null && holdsWinSlot(task);
  }).length;
}

// Wins belong to the owner's day, not UTC's.
export function localDay(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export interface RailInput {
  // The Home thread, first on the rail and never walked.
  home?: TaskRow | null;
  // Active projects: each a row in Tasks with its tasks under it.
  projects?: RailProject[];
  tasks: TaskRow[];
  pendingActions: Set<number>;
  // Tasks a review request filed; they sit under Code Reviews, not Tasks.
  reviews?: Set<number>;
  // Review task id -> when someone last asked or wrote on it: the oldest
  // ask leads Code Reviews.
  asked?: Map<number, string>;
  // Task id -> when the last message from somebody else arrived, for slipped.
  lastHeard: Map<number, string>;
  now: Date;
  // Task id -> its PR's last read state.
  prStates?: Map<number, string>;
  // Task id -> its PRs.
  prs?: Map<number, RailPrs>;
  // Task id -> what unhandled reviews on its open PRs say.
  feedback?: Map<number, string>;
  // Task id -> the Slack threads it follows.
  threads?: Map<number, RailThread[]>;
  // Task id -> the open tasks it waits on.
  blockers?: Map<number, number[]>;
  // Today's Wins, in the order they were pinned.
  wins?: number[];
  // Task id -> when a timer fired on it that you have not opened since.
  due?: Map<number, string>;
}

// A thread waiting on somebody else goes quiet past this, and it is slipped.
const SLIPPED_AFTER_MS = 3 * 24 * 3600 * 1000;

export function isSlipped(
  task: TaskRow,
  lastHeard: string | undefined,
  now: Date,
  blocked = false,
): boolean {
  // A task waiting on another task: that task's own row says how it goes.
  if (blocked) {
    return false;
  }
  if (!task.waiting_on || task.status !== TaskStatus.open) {
    return false;
  }
  const since = lastHeard ?? task.updated_at;
  return now.getTime() - Date.parse(since) > SLIPPED_AFTER_MS;
}

// A Code Review task's PR on its own row: the one it reviews, else its
// only PR.
function reviewFields(
  prs: RailPrs | undefined,
): Pick<TaskItem, "review" | "reviewPr" | "prStatus"> {
  const one = prs?.review ?? (prs?.rows.length === 1 ? prs.rows[0] : undefined);
  return one
    ? { review: true, reviewPr: one, prStatus: one.status }
    : { review: true };
}

// How a Code Review task's row is titled: the PR it reviews and the PR's
// subject, "ledger#12345: subject", with the "Review ..." wording and any
// second mention of the PR left out. The stored title is not changed. With
// no PR known, the first repo#N the title names stands for it; with none,
// the title less its leading "Review".
export function reviewTitle(
  title: string,
  pr?: { repo: string; number: number } | null,
): string {
  const named = title.match(/([\w.-]+(?:\/[\w.-]+)?)#(\d+)\b/);
  const ref = pr
    ? { repo: pr.repo, number: pr.number }
    : named
      ? { repo: named[1], number: Number(named[2]) }
      : null;
  const unprefixed = (t: string) =>
    t.replace(/^\s*(?:re-?)?review(?:ing)?\b\s*(?:of\s+)?[:\-–—]?\s*/i, "");
  if (!ref) {
    return unprefixed(title).trim() || title;
  }
  const short = `${ref.repo.split("/").pop()}#${ref.number}`;
  // Any spelling of this PR's ref: owner/repo#N, repo#N, #N.
  const mention = `(?:[\\w.-]+(?:/[\\w.-]+)?)?#${ref.number}(?!\\d)`;
  const subject = unprefixed(title)
    .replace(/^\s*PR\b\s*/i, "")
    .replace(new RegExp(`\\s*\\(\\s*${mention}\\s*\\)`, "g"), "")
    .replace(new RegExp(`${mention}\\s*(?:PR\\b)?\\s*[:\\-–—]?\\s*`, "g"), "")
    .replace(/^\s*PR\b\s*[:\-–—]?\s*/i, "")
    .replace(/^[\s:\-–—·,]+|[\s:\-–—·,]+$/g, "");
  return subject ? `${short}: ${subject}` : short;
}

// Where a task sits on the rail, Wins and Due aside: they list it
// again (buildRail). Null: off the rail.
function placeOf(task: TaskRow, lane: Lane, onYou: Section): Section | null {
  // Riker asking about its own docs: on you until answered, never later.
  if (task.kind === Kind.system) {
    return task.status === TaskStatus.open || task.status === TaskStatus.later
      ? Section.system
      : null;
  }
  // An agent-closed task stays until you have read its result.
  if (task.status === TaskStatus.done) {
    return lane === Lane.ready ? onYou : null;
  }
  if (task.status === TaskStatus.dropped) {
    return null;
  }
  // Unless its agent asks you something: then it is back on you.
  if (task.status === TaskStatus.later) {
    return task.agent_state === AgentState.waiting ? onYou : Section.later;
  }
  return onYou;
}

export function buildRail(input: RailInput): RailSection[] {
  const sections: Record<Section, RailItem[]> = {
    home: [],
    due: [],
    wins: [],
    system: [],
    tasks: [],
    reviews: [],
    later: [],
    mine: [],
    onPrs: [],
  };

  if (input.home) {
    sections.home.push({
      type: "task",
      key: `t${input.home.id}`,
      task: input.home,
      lane: laneOf(input.home, { hasPendingAction: false }),
      priority: input.home.priority,
      slipped: false,
      at: input.home.created_at,
      group: null,
      copy: false,
      tags: [],
    });
  }

  const projectIds = new Set((input.projects ?? []).map((p) => p.project.id));

  const reviews = input.reviews ?? new Set<number>();
  const wins = new Map((input.wins ?? []).map((id, i) => [id, i]));
  const winItems: TaskItem[] = [];
  for (const task of input.tasks) {
    const onYou = reviews.has(task.id) ? Section.reviews : Section.tasks;
    const blockers = input.blockers?.get(task.id)?.length ?? 0;
    const lane = laneOf(task, {
      hasPendingAction: input.pendingActions.has(task.id),
      // A PR you were asked to review is on you, not in its review loop.
      prState: reviews.has(task.id)
        ? null
        : (input.prStates?.get(task.id) ?? null),
      blockers,
      feedback: reviews.has(task.id)
        ? null
        : (input.feedback?.get(task.id) ?? null),
    });
    // The rail's clock ticks by the minute: an ask newer than it is now.
    const asked = reviews.has(task.id)
      ? [
          input.asked?.get(task.id) ?? task.created_at,
          input.now.toISOString(),
        ].sort()[0]
      : undefined;
    const review = reviews.has(task.id)
      ? reviewFields(input.prs?.get(task.id))
      : {};
    const item: TaskItem = {
      type: "task",
      key: taskKey(task.id),
      task,
      lane,
      priority: task.priority,
      slipped: isSlipped(
        task,
        input.lastHeard.get(task.id),
        input.now,
        blockers > 0,
      ),
      // A review's age is how long the ask has waited on you.
      at: asked ?? task.created_at,
      group: null,
      copy: false,
      tags: [],
      prStatus: input.prs?.get(task.id)?.chip ?? null,
      ...(input.prs?.get(task.id)?.onPr ? { onPr: true } : {}),
      ...(input.prs?.get(task.id)?.livePr ? { livePr: true } : {}),
      ...(lane === Lane.feedback
        ? { feedback: input.feedback?.get(task.id) }
        : {}),
      ...review,
    };
    // A Win is listed under Wins for the day, done ones too (the box shows
    // how the day went), as well as where it sits.
    const win = wins.has(task.id) && holdsWinSlot(task);
    // A review whose PR merged or closed has nothing left to review: off
    // the rail, still reachable as a task.
    const over =
      review.reviewPr?.status?.state === PrState.merged ||
      review.reviewPr?.status?.state === PrState.closed;
    const place = over ? null : placeOf(task, lane, onYou);
    const tagsFor = (section: Section | null): Tag[] =>
      win && section !== Section.wins ? [Tag.win] : [];
    if (place === Section.later) {
      sections.later.push({
        ...item,
        at: task.remind_at ?? item.at,
        tags: tagsFor(place),
      });
    } else if (place) {
      sections[place].push({ ...item, tags: tagsFor(place) });
    }
    const copy = (section: Section): TaskItem => ({
      ...item,
      // A task with no row of its own (a done Win) is not a copy: its row
      // under Wins is the one.
      key: place ? `${item.key}@${section}` : item.key,
      copy: place !== null,
      tags: tagsFor(section),
    });
    if (win) {
      winItems[wins.get(task.id)!] = copy(Section.wins);
    }
    // Due lists an open task a timer fired on; it stays where it sits too.
    const fired = input.due?.get(task.id);
    if (fired && place && task.status === TaskStatus.open) {
      sections.due.push({ ...copy(Section.due), at: fired });
    }
  }

  const byAt = (a: RailItem, b: RailItem) =>
    a.at < b.at ? -1 : a.at > b.at ? 1 : a.key < b.key ? -1 : 1;
  const sorted = (items: RailItem[]) => [...items].sort(byAt);
  const groupOf = (item: RailItem) =>
    item.type === "task" &&
    item.task.project_id !== null &&
    projectIds.has(item.task.project_id)
      ? item.task.project_id
      : null;

  // Tasks: each project's row with its tasks under it, then the tasks in no
  // project.
  const loose = sections.tasks.filter((i) => groupOf(i) === null);
  const grouped: RailItem[] = [];
  // The onboarding interview's window needs a project of one; it is not
  // the owner's work, and its task already shows under System.
  const systemOnly = (projectId: number) => {
    const own = input.tasks.filter((t) => t.project_id === projectId);
    return own.length > 0 && own.every((t) => t.kind === Kind.system);
  };
  for (const p of input.projects ?? []) {
    if (p.project.solo && systemOnly(p.project.id)) {
      continue;
    }
    grouped.push({
      type: "project",
      key: `p${p.project.id}`,
      at: p.project.created_at,
      ...p,
    });
    for (const item of sorted(
      sections.tasks.filter((i) => groupOf(i) === p.project.id),
    )) {
      if (item.type === "task") {
        grouped.push({ ...item, group: p.project.id });
      }
    }
  }

  sections.wins = winItems.filter(Boolean);
  // A task's own row has its PRs and followed threads under it, and so
  // does its row under Wins (keyed under that row, so the two never share
  // a key); a Code Review task wears the PR it reviews on its own row.
  // Past MAX_NESTED, only the ones changed since the owner last looked,
  // and one row for the rest.
  const withPrs = (items: RailItem[], section: Section): RailItem[] =>
    items.flatMap((item) => {
      if (item.type !== "task" || (item.copy && section !== Section.wins)) {
        return [item];
      }
      const under = (key: string) =>
        item.copy ? `${item.key}/${key}` : prRowKey(item.task.id, key);
      const prs = (input.prs?.get(item.task.id)?.rows ?? []).filter(
        (pr) => pr.key !== item.reviewPr?.key,
      );
      const threads = input.threads?.get(item.task.id) ?? [];
      const children: RailItem[] = [
        ...prs.flatMap((pr): TaskItem[] => [
          {
            ...item,
            key: under(pr.key),
            copy: true,
            tags: [],
            pr,
            prStatus: pr.status,
            fresh: changedSince({ pr }, item.task.seen_at),
          },
          ...(pr.reviews ?? []).map((prReview): TaskItem => ({
            ...item,
            key: under(prReview.key),
            copy: true,
            tags: [],
            prReview,
            fresh: changedSince({ prReview }, item.task.seen_at),
          })),
        ]),
        ...threads.map((thread): TaskItem => ({
          ...item,
          key: under(thread.key),
          copy: true,
          tags: [],
          thread,
          fresh: changedSince({ thread }, item.task.seen_at),
        })),
      ];
      if (children.length <= MAX_NESTED) {
        return [item, ...children];
      }
      const shown = children.filter((c) => c.type === "task" && c.fresh);
      const hidden = children.filter((c) => !shown.includes(c));
      const more = hidden.length;
      return [
        item,
        ...shown,
        ...(more > 0
          ? [
              {
                ...item,
                key: under("+"),
                copy: true,
                tags: [],
                more,
                hidden,
              },
            ]
          : []),
      ];
    });
  return (Object.keys(sections) as Section[])
    .map((section): RailSection => {
      const items = withPrs(
        section === Section.tasks
          ? [...grouped, ...sorted(loose)]
          : section === Section.wins
            ? sections.wins
            : sorted(sections[section]),
        section,
      );
      return {
        section,
        items,
        count: items.filter((i) => i.type !== "project" && !isChildRow(i))
          .length,
        ...(section === Section.wins
          ? {
              done: items.filter(
                (i) => i.type === "task" && i.task.status === TaskStatus.done,
              ).length,
            }
          : {}),
      };
    })
    .filter((s) => s.items.length > 0);
}

// The folded projects as kept in kv, read back against the projects that
// are still active: one archived or deleted since drops out, and a new one
// is not in the list, so it opens unfolded. Ids survive a rename.
export function readFolds(saved: string | null, active: number[]): Set<number> {
  if (!saved) {
    return new Set();
  }
  let ids: unknown;
  try {
    ids = JSON.parse(saved);
  } catch {
    return new Set();
  }
  if (!Array.isArray(ids)) {
    return new Set();
  }
  const live = new Set(active);
  return new Set(ids.filter((id): id is number => live.has(id)));
}

export function writeFolds(folded: Iterable<number>): string {
  return JSON.stringify([...folded].sort((a, b) => a - b));
}

// What the rail shows: a folded project keeps its row and hides its tasks.
export function foldRail(
  sections: RailSection[],
  folded: Set<number>,
): RailSection[] {
  if (folded.size === 0) {
    return sections;
  }
  return sections.map((s) => ({
    ...s,
    items: s.items.filter(
      (i) => i.type !== "task" || i.group === null || !folded.has(i.group),
    ),
  }));
}

// What the rail shows of tasks opened past MAX_NESTED (`expanded`, task
// ids): the +N row's left-out rows above it, and the row then says it
// closes them. The row keeps its key either way, so the cursor stays on it.
export function expandRail(
  sections: RailSection[],
  expanded: Set<number>,
): RailSection[] {
  if (expanded.size === 0) {
    return sections;
  }
  return sections.map((s) => ({
    ...s,
    items: s.items.flatMap((i) =>
      i.type === "task" && i.hidden && expanded.has(i.task.id)
        ? [...i.hidden, { ...i, expanded: true }]
        : [i],
    ),
  }));
}

// The +N row's task, when the row is one.
export function moreRowTask(item: RailItem | null | undefined): number | null {
  return item?.type === "task" && item.more !== undefined ? item.task.id : null;
}

// The rail's status filter (tilt-tui's filter bar): each one a pill over the
// rail that a digit toggles. Lanes the owner reads as one thing share a pill.
export const RailFilter = {
  asks: "asks",
  ready: "ready",
  send: "send",
  working: "working",
  idle: "idle",
  stopped: "stopped",
  review: "review",
  open: "open",
  waiting: "waiting",
} as const;
export type RailFilter = (typeof RailFilter)[keyof typeof RailFilter];

export const RAIL_FILTERS: {
  filter: RailFilter;
  lanes: Lane[];
  mark: string;
  tone: Tone;
  word: string;
}[] = [
  { filter: "asks", lanes: [Lane.waiting], ...pill(Lane.waiting) },
  // On you too, next to asks: its agent is finished and the result waits
  // for your review, or the branch landed and only closing is left.
  {
    filter: "ready",
    lanes: [Lane.ready, Lane.merged],
    ...pill(Lane.ready),
    word: "ready for review, or merged and ready to close",
  },
  { filter: "send", lanes: [Lane.approve], ...pill(Lane.approve) },
  { filter: "working", lanes: [Lane.working], ...pill(Lane.working) },
  // Idle either way; the row's mark says whether it will wake on its own.
  {
    filter: "idle",
    lanes: [Lane.idle, Lane.background],
    ...pill(Lane.idle),
    word: "agent idle, or waiting on background",
  },
  // Not running either way: Start or Continue gets it going.
  {
    filter: "stopped",
    lanes: [Lane.stopped, Lane.queued],
    ...pill(Lane.stopped),
    word: "stopped, or waiting to start",
  },
  // The PR loop: a reviewer answered, or it waits on review and checks.
  {
    filter: "review",
    lanes: [Lane.feedback, Lane.review],
    ...pill(Lane.review),
    word: "feedback on your PR, or PR in review",
  },
  {
    filter: "open",
    lanes: [Lane.yours, Lane.asked],
    ...pill(Lane.yours),
    word: "open, on you",
  },
  {
    filter: "waiting",
    lanes: [Lane.blocked, Lane.theirs, Lane.later],
    ...pill(Lane.theirs),
    word: "blocked, waiting on them, later",
  },
];

// Lanes with no pill, on purpose: done never reaches the rail except as an
// agent-closed task whose result is unread, which is in ready.
export const UNFILTERED_LANES: Lane[] = [Lane.done];

function pill(lane: Lane) {
  const { mark, tone, word } = LANE_META[lane];
  return { mark, tone, word };
}

const FILTER_OF = new Map<Lane, RailFilter>(
  RAIL_FILTERS.flatMap((f) => f.lanes.map((l) => [l, f.filter] as const)),
);

export function filterOf(lane: Lane): RailFilter | null {
  return FILTER_OF.get(lane) ?? null;
}

const isHome = (item: RailItem) =>
  item.type === "task" && item.task.kind === Kind.home;

// Tasks under each pill, Home left out: it is not work. Each task once: a
// Win or a Due task listed twice is one task.
export function filterCounts(
  sections: RailSection[],
): Record<RailFilter, number> {
  const counts = Object.fromEntries(
    RAIL_FILTERS.map((f) => [f.filter, 0]),
  ) as Record<RailFilter, number>;
  for (const item of flattenRail(sections)) {
    if (item.type !== "task" || isHome(item) || item.copy) {
      continue;
    }
    const f = filterOf(item.lane);
    if (f) {
      counts[f]++;
    }
  }
  return counts;
}

// What a status filter leaves: Home, the tasks in its lanes, and the project
// rows they sit under. Advisor ideas and FYIs have no status, so they go.
export function filterRail(
  sections: RailSection[],
  active: Set<RailFilter>,
): RailSection[] {
  if (active.size === 0) {
    return sections;
  }
  return keepTasks(sections, (item) => {
    const f = filterOf(item.lane);
    return f !== null && active.has(f);
  });
}

// What the started filter leaves (F): Home, the tasks whose agent has ever
// run (`started`, store.startedTaskIds), and the project rows they sit
// under. A task never started (queued, or nobody's agent) goes, and so do
// ideas and FYIs. Off (null), everything stays.
export function startedRail(
  sections: RailSection[],
  started: Set<number> | null,
): RailSection[] {
  if (!started) {
    return sections;
  }
  return keepTasks(sections, (item) => started.has(item.task.id));
}

function keepTasks(
  sections: RailSection[],
  keepTask: (item: TaskItem) => boolean,
): RailSection[] {
  const keep = (item: RailItem) =>
    item.type === "task" && (isHome(item) || keepTask(item));
  return sections
    .map((s) => {
      const tasks = s.items.filter(keep);
      const groups = new Set(
        tasks.map((i) => (i.type === "task" ? i.group : null)),
      );
      const items = s.items.filter(
        (i) => keep(i) || (i.type === "project" && groups.has(i.project.id)),
      );
      const count = tasks.filter((i) => !isChildRow(i)).length;
      return { ...s, items, count };
    })
    .filter((s) => s.items.length > 0);
}

// f on the rail: one status at a time, through the ones that have tasks, then
// back to everything.
export function cycleFilter(
  active: Set<RailFilter>,
  counts: Record<RailFilter, number>,
): Set<RailFilter> {
  const order = RAIL_FILTERS.map((f) => f.filter);
  const from = active.size === 1 ? order.indexOf([...active][0]) : -1;
  for (let i = from + 1; i < order.length; i++) {
    if (counts[order[i]] > 0) {
      return new Set([order[i]]);
    }
  }
  return new Set();
}

export function flattenRail(sections: RailSection[]): RailItem[] {
  return sections.flatMap((s) => s.items);
}

// The rows Next may land on: tasks in walked sections, each task at its
// first row in walk order (a Win under Wins, not again in its project),
// and never the selected task's other row.
export function walkableKeys(
  sections: RailSection[],
  selected: string | null,
): Set<string> {
  const seen = new Set<string>(selected ? [baseKey(selected)] : []);
  const keys = new Set<string>();
  for (const s of sections) {
    if (!WALKED.includes(s.section)) {
      continue;
    }
    for (const item of s.items) {
      if (item.type !== "task") {
        continue;
      }
      const base = baseKey(item.key);
      if (seen.has(base)) {
        continue;
      }
      seen.add(base);
      keys.add(item.key);
    }
  }
  return keys;
}

// Next on a walk: the row after this one in walked sections. A key that left
// the rail (marked done) resumes from where it stood in the previous order.
export function nextKey(
  order: string[],
  walkable: Set<string>,
  current: string | null,
  direction: 1 | -1,
): string | null {
  if (order.length === 0) {
    return null;
  }
  const start = current ? order.indexOf(current) : -1;
  for (let i = start + direction; i >= 0 && i < order.length; i += direction) {
    if (walkable.has(order[i])) {
      return order[i];
    }
  }
  return null;
}

export function ageLabel(iso: string, now: Date): string {
  const ms = now.getTime() - Date.parse(iso);
  const future = ms < 0;
  const abs = Math.abs(ms);
  const min = Math.floor(abs / 60000);
  let text: string;
  if (min < 5) {
    text = "<5m";
  } else if (min < 60) {
    text = `${min}m`;
  } else if (min < 60 * 24) {
    text = `${Math.floor(min / 60)}h`;
  } else {
    text = `${Math.floor(min / (60 * 24))}d`;
  }
  return future ? `in ${text}` : text;
}

// Where the rail cursor goes when its row leaves: the row below, else above.
export function neighborKey(order: string[], key: string): string | null {
  const at = order.indexOf(key);
  if (at === -1) {
    return order[0] ?? null;
  }
  return order[at + 1] ?? order[at - 1] ?? null;
}
