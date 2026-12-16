// One-off notes to the owner about a change in Riker (the keys changed),
// each said once per home. A new home starts with every one already seen:
// they are about upgrading, and a new home has nothing to upgrade from.

import type { Store } from "./store";

export const Notice = {
  keysSequences: "keys-sequences",
  stopKey: "stop-key",
} as const;
export type Notice = (typeof Notice)[keyof typeof Notice];

const key = (notice: Notice) => `notice:${notice}`;

// True the first time it is asked in this home, false after.
export function firstTime(store: Store, notice: Notice): boolean {
  if (store.kvGet(key(notice)) !== null) {
    return false;
  }
  store.kvSet(key(notice), new Date().toISOString());
  return true;
}

export function markNoticesSeen(store: Store): void {
  for (const notice of Object.values(Notice)) {
    if (store.kvGet(key(notice)) === null) {
      store.kvSet(key(notice), new Date().toISOString());
    }
  }
}
