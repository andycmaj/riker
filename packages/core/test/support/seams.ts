// The seams a test starts from (core/engine-layer.ts, Seams): none reaches
// the world. Before each test the preload puts back a brain, a mux and a
// stray source that refuse, no sender of its own (drafts go through the
// test's plugins), no embedder (keyword search) and the real riker-tools
// path. A test hands in its fakes with the use* helpers here, never a
// set* from src (seams.test.ts holds that); fakeBrain() is one. A call into
// a refusing seam throws, and the preload fails the test that made it,
// since the code under test may have swallowed the throw.

import { fileURLToPath } from "node:url";
import { setBrain, type Brain } from "../../src/brain";
import {
  fixedEmbedder,
  setEmbedderLoad,
  type Embedder as EmbedderImpl,
  type LoadEmbedder,
} from "../../src/embed";
import { setMux, type Mux } from "../../src/mux";
import type { Sender as SenderFn } from "../../src/outbound";
import type { Seams } from "../../src/seams";
import { setToolsEntry } from "../../src/self";
import {
  setStrayFinder,
  setStraySource,
  type StraySource as Source,
} from "../../src/strays";

export const TOOLS_ENTRY = fileURLToPath(
  new URL("../../../cli/src/riker-tools.ts", import.meta.url),
);

const refused: string[] = [];

function refuse(what: string, helper: string): never {
  const message = `this test gave no ${what}: ${helper}`;
  refused.push(message);
  throw new Error(message);
}

const noBrain: Brain = () =>
  Promise.resolve(refuse("brain", "fakeBrain() or useBrain()"));

// Any property is a method that refuses; `then` is left off so an awaited
// mux is not taken for a promise.
const noMux = new Proxy({} as Mux, {
  get(_target, prop) {
    if (typeof prop !== "string" || prop === "then") {
      return undefined;
    }
    return () => refuse(`mux (mux.${prop})`, "useMux(new FakeMux())");
  },
});

const noStrays = (): Source => refuse("stray source", "useStrays()");

// One object for the whole run, its fields put back before each test: an
// engine a file made earlier still reads this test's fakes.
const seams: { -readonly [K in keyof Seams]: Seams[K] } = {
  brain: noBrain,
  mux: noMux,
  sender: null,
  embedder: fixedEmbedder(null),
  strays: noStrays,
  toolsEntry: TOOLS_ENTRY,
};

// What an engine, a pool or a function under test is handed: the seams as
// this test set them.
export function testSeams(): Seams {
  return seams;
}

export function resetSeams(): void {
  refused.length = 0;
  seams.brain = noBrain;
  seams.mux = noMux;
  seams.sender = null;
  seams.embedder = fixedEmbedder(null);
  seams.strays = noStrays;
  seams.toolsEntry = TOOLS_ENTRY;
  setBrain(noBrain);
  setMux(noMux);
  setEmbedderLoad(fixedEmbedder(null));
  setStrayFinder(noStrays);
  setToolsEntry(TOOLS_ENTRY);
}

// What refused since the last reset: the preload fails the test on any.
export function refusedCalls(): readonly string[] {
  return refused;
}

export function useBrain(brain: Brain): Brain {
  seams.brain = brain;
  setBrain(brain);
  return brain;
}

export function useMux<M extends Mux>(mux: M): M {
  seams.mux = mux;
  setMux(mux);
  return mux;
}

// null: drafts go out through the plugin whose kind they are.
export function useSender(sender: SenderFn | null): void {
  seams.sender = sender;
}

// null: no model, keyword search only.
export function useEmbedder(embedder: EmbedderImpl | null): void {
  useEmbedderLoad(fixedEmbedder(embedder));
}

export function useEmbedderLoad(load: LoadEmbedder): void {
  seams.embedder = load;
  setEmbedderLoad(load);
}

export function useStrays(source: Source): Source {
  seams.strays = () => source;
  setStraySource(source);
  return source;
}

export function useToolsEntry(path: string | null): void {
  seams.toolsEntry = path ?? "";
  setToolsEntry(path);
}
