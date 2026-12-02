// The Slack threads each task follows, as the rail nests them under it:
// what each is about and whether a reply waits on the owner.

import type { RailThread } from "./rail";
import * as store from "./store";

// A thread's first words, on one line.
function about(text: string | null): string | null {
  const line = text?.replace(/\s+/g, " ").trim();
  return line ? line : null;
}

export function threadsByTask(): Map<number, RailThread[]> {
  const out = new Map<number, RailThread[]>();
  for (const r of store.taskFollowedThreads()) {
    const thread: RailThread = {
      key: r.key,
      url: r.url,
      title:
        about(r.title) ??
        about(r.first_body) ??
        (r.first_author ? `thread from ${r.first_author}` : "Slack thread"),
      // A Slack message's title is where it was said (#channel, a DM).
      where: about(r.first_title),
      lastAuthor: r.last_author,
      lastAt: r.last_at,
      reply: r.last_from_me === 0,
    };
    out.set(r.task_id, [...(out.get(r.task_id) ?? []), thread]);
  }
  return out;
}
