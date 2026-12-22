// What Riker reaches outside itself through, handed down from the entry
// point: the brain (a harness package's runtime), the mux (tmux and wt), the sender a fixture
// puts in front of every draft, the embedder and the claudes started
// outside Riker. Where riker-tools is is not a seam: it calls nothing, and
// every engine in a process names the same file (setToolsCliPath,
// core/self.ts). The engine gets one Seams and hands it to
// its pool, drivers, desk and plugins; nothing reads a seam from a module
// global, so two engines in one process (tests, the sim) never share one.
// Code that holds a Seams reads a field when it uses it, never at
// construction: a test may swap a fake in after the engine is made.

import type { AgentRuntime } from "./brain";
import { modelEmbedder, type LoadEmbedder } from "./embed";
import type { Mux } from "./mux";
import type { Sender } from "./outbound";
import { realSource, type StrayFinder } from "./strays";

export interface Seams {
  readonly brain: AgentRuntime;
  readonly mux: Mux;
  // null: each draft goes out through the plugin whose kind it is.
  readonly sender: Sender | null;
  readonly embedder: LoadEmbedder;
  readonly strays: StrayFinder;
}

// The real ones but for what only the entry point knows: which tmux
// server, and the brain (a harness package's runtime; core knows none).
export function liveSeams(
  given: Pick<Seams, "mux" | "brain"> & Partial<Seams>,
): Seams {
  return {
    sender: null,
    embedder: modelEmbedder,
    strays: realSource,
    ...given,
  };
}
