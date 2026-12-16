// The owner's open PRs and the rail's PR lens over them. @riker/github
// lists them on its clock (a search for the owner's open PRs) and writes
// each one's read to pr_status, so a PR no task has still has its CI and
// review state; the list is kept whole in kv, replaced by each search, so
// a PR merged or closed leaves it. The lens is one heading per repo, rows
// oldest first: a PR an open task has is a row of that task (its keys and
// Canvas are the task's), any other PR a row of its own. Under it, and
// under the reviews lens, every other task on the rail that works on or
// reviews a PR (withPrTasks).

import { Lane } from "./lanes";
import { prChip } from "./pr";
import {
  baseKey,
  Section,
  taskKey,
  type RailItem,
  type RailMinePr,
  type RailSection,
} from "./rail";
import type { Store } from "./store";
import {
  PrChecks,
  PrMergeable,
  PrQueue,
  PrReview,
  PrState,
  type PrStatusRow,
} from "./types";

// The lens the rail shows: the work, the Code Reviews asked of the owner
// (lensSections), or the owner's open PRs.
export const RailLens = {
  tasks: "tasks",
  reviews: "reviews",
  prs: "prs",
} as const;
export type RailLens = (typeof RailLens)[keyof typeof RailLens];

export interface MyPr {
  key: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  createdAt: string;
  branch: string | null;
}

export interface MyPrList {
  // When the search last answered; null before it ever has.
  at: string | null;
  prs: MyPr[];
}

const KV_KEY = "github.my-open-prs";

export function setMyOpenPrs(store: Store, prs: MyPr[], at: string): void {
  store.kvSet(KV_KEY, JSON.stringify({ at, prs }));
}

export function myOpenPrs(store: Store): MyPrList {
  const raw = store.kvGet(KV_KEY);
  if (!raw) {
    return { at: null, prs: [] };
  }
  try {
    const got = JSON.parse(raw) as Partial<MyPrList>;
    return {
      at: typeof got.at === "string" ? got.at : null,
      prs: Array.isArray(got.prs) ? got.prs : [],
    };
  } catch {
    return { at: null, prs: [] };
  }
}

// Each listed PR with its last read and the open task that has it.
export function lensPrs(store: Store): RailMinePr[] {
  return myOpenPrs(store).prs.map((pr) => ({
    ...pr,
    status: store.prStatus(pr.key),
    task: store.openTaskWith(pr.key),
  }));
}

// A lens row's key: under its task's when one has it, so selecting the row
// selects the task.
export function lensKey(pr: RailMinePr): string {
  return pr.task ? `${taskKey(pr.task.id)}@mine/${pr.key}` : `m/${pr.key}`;
}

// The lens: a heading per repo (by name), its PRs oldest first. A PR a
// read has since found merged or closed is gone already, though the search
// has not said so yet.
export function buildPrLens(prs: RailMinePr[]): RailSection[] {
  const byRepo = new Map<string, RailMinePr[]>();
  for (const pr of prs) {
    const s = pr.status?.state;
    if (s === PrState.merged || s === PrState.closed) {
      continue;
    }
    byRepo.set(pr.repo, [...(byRepo.get(pr.repo) ?? []), pr]);
  }
  return [...byRepo.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((repo): RailSection => {
      const rows = [...byRepo.get(repo)!].sort((a, b) =>
        a.createdAt === b.createdAt
          ? a.number - b.number
          : a.createdAt < b.createdAt
            ? -1
            : 1,
      );
      const items = rows.map((pr) => lensRow(pr));
      return { section: Section.mine, title: repo, items, count: items.length };
    });
}

function lensRow(pr: RailMinePr): RailItem {
  const key = lensKey(pr);
  if (!pr.task) {
    return { type: "pr", key, at: pr.createdAt, mine: pr };
  }
  const task = pr.task;
  return {
    type: "task",
    key,
    task,
    lane: Lane.yours,
    priority: task.priority,
    slipped: false,
    at: pr.createdAt,
    group: null,
    copy: true,
    tags: [],
    pr: {
      key: pr.key,
      repo: pr.repo,
      number: pr.number,
      url: pr.url,
      status: pr.status,
    },
    prStatus: pr.status,
    mine: pr,
  };
}

// What a lens row says of its PR: CI, then review, each a word and its
// tone, then what else stands in the way (the merge queue, a conflict), and
// that it is old news when the last read failed.
export type LensTone = "success" | "error" | "warning" | "info" | "muted";
export interface LensWord {
  text: string;
  tone: LensTone;
}

export function lensWords(status: PrStatusRow | null): LensWord[] {
  if (!status) {
    return [{ text: "not read yet", tone: "muted" }];
  }
  const ci: LensWord =
    status.checks === PrChecks.fail
      ? { text: "✗ ci", tone: "error" }
      : status.checks === PrChecks.pending
        ? { text: "● ci", tone: "warning" }
        : status.checks === PrChecks.pass
          ? { text: "✓ ci", tone: "success" }
          : { text: "no ci", tone: "muted" };
  const review: LensWord =
    status.state === PrState.draft
      ? { text: "draft", tone: "muted" }
      : status.review === PrReview.approved
        ? { text: "✓ approved", tone: "success" }
        : status.review === PrReview.changes
          ? { text: "✗ changes", tone: "error" }
          : { text: "● waiting", tone: "warning" };
  // The chip's own short words for the merge queue (the row is narrow).
  const chip = prChip(status)
    .text.replace(/^#\d+ /, "")
    .replace(/ · stale$/, "");
  const queue: LensWord | null =
    status.queue === PrQueue.queued
      ? { text: chip, tone: "info" }
      : status.queue === PrQueue.failing || status.queue === PrQueue.removed
        ? { text: chip, tone: "error" }
        : null;
  const extra: LensWord[] = [
    ...(queue ? [queue] : []),
    ...(status.mergeable === PrMergeable.conflict
      ? [{ text: "✗ conflict", tone: "error" } as LensWord]
      : []),
    ...(status.error ? [{ text: "stale", tone: "muted" } as LensWord] : []),
  ];
  return [ci, review, ...extra];
}

// What the tasks and reviews lenses show of the rail: Code Reviews is a
// lens of its own, so the tasks lens is every section but it. A review
// task listed again under Wins or Due stays there.
export function lensSections(
  sections: RailSection[],
  lens: RailLens,
): RailSection[] {
  return sections.filter((s) =>
    lens === RailLens.reviews
      ? s.section === Section.reviews
      : s.section !== Section.reviews,
  );
}

// The tasks on the rail that work on or review a PR and that the lens does
// not list already, after the lens's own sections: each task's own row
// with its nested rows, out of its project, in the rail's order. Copies
// (a Win, a Due task) are left out; the task's own row is the one. With
// liveOnly, a task whose PRs all merged or closed is left out too.
export function withPrTasks(
  lens: RailSection[],
  rail: RailSection[],
  liveOnly = false,
): RailSection[] {
  const listed = new Set(
    lens.flatMap((s) => s.items.map((i) => baseKey(i.key))),
  );
  const items: RailItem[] = [];
  for (const section of rail) {
    for (const item of section.items) {
      if (item.type !== "task" || !item.onPr || (liveOnly && !item.livePr)) {
        continue;
      }
      const own = taskKey(item.task.id);
      const nested = item.key.startsWith(`${own}/`);
      if ((item.key !== own && !nested) || listed.has(own)) {
        continue;
      }
      items.push({ ...item, group: null });
    }
  }
  if (items.length === 0) {
    return lens;
  }
  const count = items.filter(
    (i) => i.type === "task" && i.key === taskKey(i.task.id),
  ).length;
  return [...lens, { section: Section.onPrs, items, count }];
}
