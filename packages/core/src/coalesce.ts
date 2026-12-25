// Many calls, one run: the first schedule() starts a short timer and later
// calls ride along, so a burst of store writes redraws the UI once. flush()
// runs a pending call now, for code that reads the redrawn state right after
// writing it.

import { plainRunner, type Timers } from "./runner";

export interface Coalesced {
  schedule(): void;
  flush(): void;
  cancel(): void;
}

export function coalesce(
  fn: () => void,
  ms = 16,
  timers: Timers = plainRunner(),
): Coalesced {
  // Cancels the pending run; null when none is.
  let pending: (() => void) | null = null;
  const flush = () => {
    if (pending === null) {
      return;
    }
    pending();
    pending = null;
    fn();
  };
  return {
    schedule() {
      pending ??= timers.after(ms, () => {
        pending = null;
        fn();
      });
    },
    flush,
    cancel() {
      pending?.();
      pending = null;
    },
  };
}
