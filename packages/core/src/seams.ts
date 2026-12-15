// What Riker reaches outside itself through, handed down from the entry
// point: the brain (claude -p), the mux (tmux and wt), the sender a fixture
// puts in front of every draft, the embedder, the claudes started outside
// Riker and where riker-tools is. The engine gets one Seams and hands it to
// its pool, drivers, desk and plugins; nothing reads a seam from a module
// global, so two engines in one process (tests, the sim) never share one.
// Code that holds a Seams reads a field when it uses it, never at
// construction: a test may swap a fake in after the engine is made.

import { claudeBrain, type Brain } from "./brain";
import { modelEmbedder, type LoadEmbedder } from "./embed";
import type { Mux } from "./mux";
import type { Sender } from "./outbound";
import { realSource, type StrayFinder } from "./strays";

export interface Seams {
  readonly brain: Brain;
  readonly mux: Mux;
  // null: each draft goes out through the plugin whose kind it is.
  readonly sender: Sender | null;
  readonly embedder: LoadEmbedder;
  readonly strays: StrayFinder;
  // The riker-tools script an agent, a hook or a brief runs.
  readonly toolsEntry: string;
}

// The real ones but for what only the entry point knows: which tmux
// server, and where riker-tools is.
export function liveSeams(
  given: Pick<Seams, "mux" | "toolsEntry"> & Partial<Seams>,
): Seams {
  return {
    brain: claudeBrain,
    sender: null,
    embedder: modelEmbedder,
    strays: realSource,
    ...given,
  };
}
