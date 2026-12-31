// The doors' failures as an Effect's error. Code an Effect calls still
// awaits Promise ports (projects.ts, the doors themselves), so the Effect
// names the doors whose failures it passes on: a rejection that is one of
// their tagged errors fails it with that error, by name in its type, and
// anything else is a defect. A door left out is not unsound, only quieter:
// its failure is a defect too.

import * as Effect from "effect/Effect";
import { BrainExited, BrainFailed, BrainStopped } from "./brain";
import { MuxFailed } from "./mux";
import { ProcFailed } from "./proc";

// A door: the tagged error classes it fails with.
export type Door = readonly (abstract new (...args: never[]) => Error)[];

export const Door = {
  // tmux, and git, gh and wt behind the mux.
  mux: [MuxFailed],
  // A child process run to its end (core/proc.ts).
  proc: [ProcFailed],
  brain: [BrainStopped, BrainExited, BrainFailed],
} as const satisfies Record<string, Door>;

export type DoorFailure<D extends readonly Door[]> = InstanceType<
  D[number][number]
>;

export function through<const D extends readonly Door[]>(...doors: D) {
  const classes = doors.flat();
  return <T>(work: () => Promise<T>): Effect.Effect<T, DoorFailure<D>> =>
    Effect.tryPromise({
      try: work,
      catch: (cause) => {
        if (classes.some((c) => cause instanceof c)) {
          return cause as DoorFailure<D>;
        }
        throw cause;
      },
    });
}
