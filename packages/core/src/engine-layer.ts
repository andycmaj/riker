// The engine as an Effect layer. Config, Db and the seams (Brain, Mux,
// Sender, Embedder, StraySource, ToolsEntry) are services; a seam's layer
// sets today's module global (useDb, setBrain, setMux, ...) and puts back
// what was there when its scope closes, so code that reads the globals runs
// unchanged. `live` reads the global as it is. EngineLive builds today's
// Engine with a runner whose loops, timeouts and spawned work are fibers in
// the layer's scope: under TestClock a test steps time, `idle` waits for the
// work it fired, and closing the scope stops the engine and interrupts what
// is left. AGENTS.md, Effect, says which idioms Riker uses.

import type { Database } from "bun:sqlite";
import { Cause, Clock, Context, Effect, FiberSet, Layer } from "effect";
import { claudeBrain, type Brain as BrainFn } from "./brain";
import type { ConfigSource } from "./config";
import { db, useDb } from "./db";
import { modelEmbedder, type LoadEmbedder } from "./embed";
import { Engine as RikerEngine, type EngineOptions } from "./engine";
import { errorMessage, logger } from "./log";
import { timedMux, TmuxMux, type Mux as MuxImpl } from "./mux";
import type { Sender as SenderFn } from "./outbound";
import type { Runner } from "./runner";
import type { Seams as SeamsObject } from "./seams";
import { currentToolsEntry, setToolsEntry } from "./self";
import { realSource, type StrayFinder } from "./strays";

const log = logger("engine");

export class Config extends Context.Service<Config, ConfigSource>()(
  "riker/Config",
) {
  static readonly layer = (source: ConfigSource) =>
    Layer.succeed(Config, source);
}

// A layer that puts impl in the global for its scope and the one it found
// back after.
// `get` may say "none set" (W) where the service always holds one (S).
function swapping<I, S, W = S>(
  key: Context.Key<I, S>,
  get: () => S | W,
  set: (value: S | W) => void,
) {
  return (impl: S): Layer.Layer<I> =>
    Layer.effect(
      key,
      Effect.acquireRelease(
        Effect.sync(() => {
          const was = get();
          set(impl);
          return was;
        }),
        (was) => Effect.sync(() => set(was)),
      ).pipe(Effect.as(impl)),
    );
}

// The global handle stays the one the store reads.
export class Db extends Context.Service<Db, Database>()("riker/Db") {
  static readonly live = Layer.sync(Db, () => db());
  static readonly layer = swapping(Db, db, useDb);
}

export class Brain extends Context.Service<Brain, BrainFn>()("riker/Brain") {
  static readonly live = Layer.succeed(Brain, claudeBrain);
  static readonly layer = (impl: BrainFn) => Layer.succeed(Brain, impl);
}

// The live tmux is the server config names, timed like every real call.
export class Mux extends Context.Service<Mux, MuxImpl>()("riker/Mux") {
  static readonly live = Layer.effect(
    Mux,
    Effect.map(Config, (config) =>
      timedMux(new TmuxMux(config.get().tmuxSocket)),
    ),
  );
  static readonly layer = (impl: MuxImpl) => Layer.succeed(Mux, impl);
}

// null: each draft goes out through the plugin whose kind it is.
export class Sender extends Context.Service<Sender, SenderFn | null>()(
  "riker/Sender",
) {
  static readonly live = Layer.succeed(Sender, null);
  static readonly layer = (impl: SenderFn | null) =>
    Layer.succeed(Sender, impl);
}

export class Embedder extends Context.Service<Embedder, LoadEmbedder>()(
  "riker/Embedder",
) {
  static readonly live = Layer.succeed(Embedder, modelEmbedder);
  static readonly layer = (impl: LoadEmbedder) => Layer.succeed(Embedder, impl);
}

export class StraySource extends Context.Service<StraySource, StrayFinder>()(
  "riker/StraySource",
) {
  static readonly live = Layer.succeed(StraySource, realSource);
  static readonly layer = (impl: StrayFinder) =>
    Layer.succeed(StraySource, impl);
}

// Where riker-tools is (core/self.ts). Its live layer fails to build when
// the entry point has not said, as toolsEntry() would on first use.
export class ToolsEntry extends Context.Service<ToolsEntry, string>()(
  "riker/ToolsEntry",
) {
  static readonly live = Layer.effect(
    ToolsEntry,
    Effect.sync(() => currentToolsEntry()).pipe(
      Effect.flatMap((entry) =>
        entry === null
          ? Effect.die(
              new Error(
                "riker-tools entry not set: the entry point calls setToolsEntry",
              ),
            )
          : Effect.succeed(entry),
      ),
    ),
  );
  static readonly layer = swapping(
    ToolsEntry,
    currentToolsEntry,
    setToolsEntry,
  );
}

// Every seam the engine reaches: a layer missing one does not type-check.
export type Seams = Brain | Mux | Sender | Embedder | StraySource | ToolsEntry;

// Every seam as it is in the globals now.
export const liveSeams: Layer.Layer<Seams, never, Config> = Layer.mergeAll(
  Brain.live,
  Mux.live,
  Sender.live,
  Embedder.live,
  StraySource.live,
  ToolsEntry.live,
);

export interface EngineService {
  readonly engine: RikerEngine;
  // Done when no spawned work is running, work it spawned included. Loops
  // and timeouts are not work: they never end, so they are not counted.
  readonly idle: Effect.Effect<void>;
  // Work the caller does not await, tracked like the engine's own.
  readonly spawn: (label: string, work: () => Promise<unknown> | null) => void;
}

export class Engine extends Context.Service<Engine, EngineService>()(
  "riker/Engine",
) {}

// A failure in a loop's step or in spawned work is logged and the loop goes
// on, as an exception in a setInterval callback does.
const logged =
  (what: string) =>
  (cause: Cause.Cause<unknown>): Effect.Effect<void> =>
    Effect.sync(() => {
      if (!Cause.hasInterruptsOnly(cause)) {
        log.error(`${what} failed`, {
          error: errorMessage(Cause.squash(cause)),
        });
      }
    });

export const engineLayer = (
  options: Omit<EngineOptions, "config" | "seams" | "runner"> = {},
): Layer.Layer<Engine, never, Config | Db | Seams> =>
  Layer.effect(
    Engine,
    Effect.gen(function* () {
      const config = yield* Config;
      yield* Db;
      const seams: SeamsObject = {
        brain: yield* Brain,
        mux: yield* Mux,
        sender: yield* Sender,
        embedder: yield* Embedder,
        strays: yield* StraySource,
        toolsEntry: yield* ToolsEntry,
      };
      // Two sets: `idle` waits on work, never on a loop or a timeout.
      const loops = yield* FiberSet.make();
      const work = yield* FiberSet.make();
      const forkLoop = yield* FiberSet.runtime(loops)();
      const forkWork = yield* FiberSet.runtime(work)();
      const clock = yield* Clock.Clock;
      const spawn = (label: string, run: () => Promise<unknown> | null) => {
        forkWork(
          Effect.tryPromise(async () => run()).pipe(
            Effect.asVoid,
            Effect.catchCause(logged(label)),
          ),
        );
      };
      const runner: Runner = {
        every(label, ms, fn) {
          forkLoop(
            Effect.sync(fn).pipe(
              Effect.catchCause(logged(label)),
              Effect.delay(ms),
              Effect.forever,
            ),
          );
        },
        after(ms, fn) {
          const fiber = forkLoop(
            Effect.sync(fn).pipe(
              Effect.catchCause(logged("timeout")),
              Effect.delay(ms),
            ),
          );
          return () => fiber.interruptUnsafe();
        },
        spawn,
        stop() {
          Effect.runFork(FiberSet.clear(loops));
        },
        now: () => clock.currentTimeMillisUnsafe(),
      };
      const engine = new RikerEngine({ ...options, config, seams, runner });
      // Released before the sets: the scope closes in reverse order.
      yield* Effect.acquireRelease(
        Effect.sync(() => engine.start()),
        () => Effect.sync(() => engine.stop()),
      );
      return { engine, idle: FiberSet.awaitEmpty(work), spawn };
    }),
  );
