// l then a digit opens one of the links on the row the keys act on: a
// task's or a project's (its `refs` edges, in the order they were added).
// The digits number them 1 to 9, then 0 for the tenth; past ten, l,m picks
// from all of them. The keymap binds these, and which-key names each digit
// by its link's title (a binding's `label`, read from HelpCtx.linkTitles).

import type { LinkRow } from "@riker/core/types";
import type { RailItem } from "@riker/core/rail";
import { Commands } from "./commands";

export const LINK_COMMANDS = [
  Commands.LINK_1,
  Commands.LINK_2,
  Commands.LINK_3,
  Commands.LINK_4,
  Commands.LINK_5,
  Commands.LINK_6,
  Commands.LINK_7,
  Commands.LINK_8,
  Commands.LINK_9,
  Commands.LINK_10,
] as const;

export const LINK_PREFIX = "l";
export const LINK_MORE_KEY = "m";

// The digit for the link at this index: 1 to 9, then 0.
export function linkDigit(index: number): string {
  return String((index + 1) % 10);
}

// What the row the keys act on links to: a task's links or a project's.
// A row nested under a task (its PR, a thread) acts on the task.
export function rowLinks(
  item: RailItem | null,
  read: {
    taskLinks: (id: number) => LinkRow[];
    projectLinks: (id: number) => LinkRow[];
  },
): LinkRow[] {
  if (item?.type === "task") {
    return read.taskLinks(item.task.id);
  }
  if (item?.type === "project") {
    return read.projectLinks(item.project.id);
  }
  return [];
}

// A link as its key names it: its title, else its address without the
// scheme.
export function linkLabel(link: LinkRow): string {
  return link.title?.trim() || link.url.replace(/^https?:\/\//, "");
}

// A title past this is cut in which-key, so a long one never widens the
// popup past the Canvas.
const KEY_LABEL_MAX = 56;

export function keyLabel(title: string): string {
  return title.length > KEY_LABEL_MAX
    ? `${title.slice(0, KEY_LABEL_MAX - 1)}…`
    : title;
}

// What which-key says on l,m: how many links the digits leave out, or
// nothing (the key is hidden) while they reach every one.
export function moreLabel(count: number): string | null {
  const more = count - LINK_COMMANDS.length;
  return more > 0 ? `+${more} more: pick from all` : null;
}
