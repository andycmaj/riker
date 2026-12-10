// l then a digit opens one of the links on the row the keys act on: a
// task's or a project's (its `refs` edges, in the order they were added).
// The digits number them 1 to 9, then 0 for the tenth; past ten, l,m picks
// from all of them. The keymap binds these; the popup that names each link
// by its title is components/link-keys-popup.tsx, since which-key's own
// popup only knows a binding's fixed words.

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

export interface LinkEntry {
  key: string;
  label: string;
}

// The popup's lines: one per link a digit reaches, then how many more
// l,m picks from.
export function linkEntries(links: LinkRow[]): {
  entries: LinkEntry[];
  more: number;
} {
  const reached = links.slice(0, LINK_COMMANDS.length);
  return {
    entries: reached.map((l, i) => ({
      key: linkDigit(i),
      label: linkLabel(l),
    })),
    more: links.length - reached.length,
  };
}
