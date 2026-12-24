// What the owner can do on a row nested under a task's (core/rail.ts): its
// own Subject's keys, by what the row is. The keymap binds these on the
// rail and the footer lists them.
// Every other key on a nested row acts on its task.

import { Commands } from "./commands";
import type { RailItem } from "@riker/core/rail";

export const ChildKind = {
  pr: "pr",
  review: "review",
  thread: "thread",
  more: "more",
} as const;
export type ChildKind = (typeof ChildKind)[keyof typeof ChildKind];

export interface ChildAction {
  key: string;
  cmd: string;
  // The word the row and the footer say beside the key.
  word: string;
  // What ? help says it does.
  desc: string;
}

export function childKind(item: RailItem | null | undefined): ChildKind | null {
  if (item?.type !== "task") {
    return null;
  }
  if (item.pr) {
    return ChildKind.pr;
  }
  if (item.prReview) {
    return ChildKind.review;
  }
  if (item.thread) {
    return ChildKind.thread;
  }
  return item.more !== undefined ? ChildKind.more : null;
}

export const CHILD_ACTIONS: Record<ChildKind, ChildAction[]> = {
  pr: [
    {
      key: "o,p",
      cmd: Commands.PR_DASH,
      word: "ghdash",
      desc: "this PR in ghdash, on the Canvas (again closes)",
    },
    {
      key: "o,o",
      cmd: Commands.OPEN_URL,
      word: "open",
      desc: "open this PR in the browser",
    },
    {
      key: "t,c",
      cmd: Commands.REVIEW_PR,
      word: "review",
      desc: "make a Code Review task for this PR (one per PR; this task stays)",
    },
  ],
  review: [
    {
      key: "o,p",
      cmd: Commands.PR_DASH,
      word: "ghdash",
      desc: "the review's PR in ghdash, on the Canvas (again closes)",
    },
    {
      key: "o,o",
      cmd: Commands.OPEN_URL,
      word: "open",
      desc: "open this review in the browser",
    },
    {
      key: "a,f",
      cmd: Commands.SEND_FEEDBACK,
      word: "send to agent",
      desc: "send this review to the agent of the task that works on the PR (starts one that stopped)",
    },
  ],
  thread: [
    {
      key: "o,o",
      cmd: Commands.OPEN_URL,
      word: "open",
      desc: "open this Slack thread in the browser",
    },
  ],
  more: [
    {
      key: "space",
      cmd: Commands.FOLD,
      word: "show all",
      desc: "show the task's other nested PRs and threads, or hide them again",
    },
  ],
};

// The keys a nested row offers, as it stands: an opened +N row hides.
export function childActions(item: RailItem | null | undefined): ChildAction[] {
  const kind = childKind(item);
  if (!kind) {
    return [];
  }
  const open = item?.type === "task" && item.expanded;
  return CHILD_ACTIONS[kind].map((a) =>
    kind === ChildKind.more && open ? { ...a, word: "hide" } : a,
  );
}

export interface NestedLink {
  key: string;
  kind: "pr" | "thread";
  label: string;
  url: string;
}

// Every PR and thread the rail nests under a task, the ones a +N row hides
// too, each once: what o on the task's own row offers to open.
export function nestedLinks(items: RailItem[], taskId: number): NestedLink[] {
  const out = new Map<string, NestedLink>();
  const add = (i: RailItem) => {
    if (i.type !== "task" || i.task.id !== taskId || out.has(i.key)) {
      return;
    }
    if (i.pr) {
      out.set(i.key, {
        key: i.key,
        kind: "pr",
        label: `${i.pr.repo}#${i.pr.number}`,
        url: i.pr.url,
      });
    } else if (i.thread?.url) {
      out.set(i.key, {
        key: i.key,
        kind: "thread",
        label: i.thread.title,
        url: i.thread.url,
      });
    }
  };
  for (const i of items) {
    add(i);
    if (i.type === "task" && i.hidden) {
      i.hidden.forEach(add);
    }
  }
  return [...out.values()];
}
