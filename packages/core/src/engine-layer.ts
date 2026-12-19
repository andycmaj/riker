// The engine as an Effect layer. Config, Db and the seams (Brain, Mux,
// Sender, Embedder, StraySource; core/seams.ts) are services. A seam's
// `live` layer is the real one and `layer(impl)` a stand-in; engineLayer
// gathers them into the Seams it hands the engine, so a layer missing one
// does not type-check and nothing reads a seam from a module global. Db
// owns the database: it opens and migrates riker.db, makes the store over
// it, which the engine hands down, and closes it after; the store stays
// synchronous and Effect calls it through Db.useSync and Db.batch.
// engineLayer builds
// the Engine with a runner whose loops, timeouts and spawned work are fibers
// in the layer's scope: under TestClock a test steps time, `idle` waits for
// the work it fired, and closing the scope stops the engine and interrupts
// what is left. AGENTS.md, Effect, says which idioms Riker uses.

import {
  Cause,
  Clock,
  Context,
  Data,
  Effect,
  Fiber,
  FiberSet,
  Layer,
  ManagedRuntime,
  Schedule,
} from "effect";
import { claudeBrain, type Brain as BrainFn } from "./brain";
import type { ConfigSource } from "./config";
import { isBusy, isPrHeld, openDb } from "./db";
import { jobEffect } from "./engine-jobs";
import { modelEmbedder, type LoadEmbedder } from "./embed";
import { Engine as RikerEngine, type EngineOptions } from "./engine";
import type { Jobs } from "./jobs";
import { errorMessage, logger } from "./log";
import { timedMux, TmuxMux, type Mux as MuxImpl } from "./mux";
import type { Sender as SenderFn } from "./outbound";
import type { Runner } from "./runner";
import type { Seams as SeamsObject } from "./seams";
import { makeStore, type Store } from "./store";
import { realSource, type StrayFinder } from "./strays";

const log = logger("engine");

export class Config extends Context.Service<Config, ConfigSource>()(
  "riker/Config",
) {
  static readonly layer = (source: ConfigSource) =>
    Layer.succeed(Config, source);
}

// Another process (a hook, riker-tools) held the write lock past
// busy_timeout.
export class DbLocked extends Data.TaggedError("DbLocked")<{
  readonly cause: unknown;
}> {}

// A write would have given a PR a second open holder. The store answers a
// caller with the holder first ({ heldBy }), so this one means a write that
// skipped that check; the database refused it and nothing changed.
export class PrHeld extends Data.TaggedError("PrHeld")<{
  readonly cause: unknown;
}> {}

export class Db extends Context.Service<Db, Store>()("riker/Db") {
  // The store over riker.db under RIKER_HOME, or `file`: opened and
  // migrated when the layer is built (a newer schema is refused there),
  // closed when its scope ends.
  static readonly open = (file?: string): Layer.Layer<Db> =>
    Layer.effect(
      Db,
      Effect.acquireRelease(
        Effect.sync(() => openDb(file)),
        (handle) => Effect.sync(() => handle.close()),
      ).pipe(Effect.map(makeStore)),
    );
  static readonly live: Layer.Layer<Db> = Db.open();
  // A store the caller made and closes (freshHome's).
  static readonly layer = (store: Store): Layer.Layer<Db> =>
    Layer.succeed(Db, store);

  // store.batch: one IMMEDIATE transaction. A busy database fails with
  // DbLocked, a second holder of a PR with PrHeld; any other throw is a
  // defect. A single store call goes through
  // Db.useSync. Either way a read and the write it guards stay in one
  // synchronous run, never split by an await.
  static readonly batch = <T>(
    fn: (store: Store) => T,
  ): Effect.Effect<T, DbLocked | PrHeld, Db> =>
    Db.use((store) =>
      Effect.try({
        try: () => store.batch(() => fn(store)),
        catch: (cause) => {
          if (isBusy(cause)) {
            return new DbLocked({ cause });
          }
          if (isPrHeld(cause)) {
            return new PrHeld({ cause });
          }
          throw cause;
        },
      }),
    );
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

// Every seam the engine reaches: a layer missing one does not type-check.
export type Seams = Brain | Mux | Sender | Embedder | StraySource;

// Every seam the real one.
export const liveSeams: Layer.Layer<Seams, never, Config> = Layer.mergeAll(
  Brain.live,
  Mux.live,
  Sender.live,
  Embedder.live,
  StraySource.live,
);

export interface EngineService {
  readonly engine: RikerEngine;
  // Done when no spawned or tracked work is running, work it started
  // included. Loops and timeouts are not work: they never end, so they are
  // not counted.
  readonly idle: Effect.Effect<void>;
  // Work the caller does not await, tracked like the engine's own.
  readonly spawn: (label: string, work: () => Promise<unknown> | null) => void;
  // Work the caller awaits, in the engine's work set: idle waits for it and
  // closing the scope interrupts it.
  readonly track: <T>(work: () => Promise<T>) => Effect.Effect<T>;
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
  options: Omit<
    EngineOptions,
    "config" | "seams" | "store" | "runner" | "jobs"
  > = {},
): Layer.Layer<Engine, never, Config | Db | Seams> =>
  Layer.effect(
    Engine,
    Effect.gen(function* () {
      const config = yield* Config;
      const store = yield* Db;
      const seams: SeamsObject = {
        brain: yield* Brain,
        mux: yield* Mux,
        sender: yield* Sender,
        embedder: yield* Embedder,
        strays: yield* StraySource,
      };
      // Two sets: `idle` waits on work, never on a loop or a timeout.
      const loops = yield* FiberSet.make();
      const work = yield* FiberSet.make();
      const forkLoop = yield* FiberSet.runtime(loops)();
      const forkWork = yield* FiberSet.runtime(work)();
      const awaitWork = yield* FiberSet.runtimePromise(work)();
      const clock = yield* Clock.Clock;
      // A rejection stays the caller's to handle: it comes back as is.
      const tracked = <T>(run: () => Promise<T>) =>
        Effect.tryPromise({ try: run, catch: (cause) => cause });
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
          const step = Effect.sync(fn).pipe(Effect.catchCause(logged(label)));
          forkLoop(
            Effect.sleep(ms).pipe(
              Effect.andThen(Effect.repeat(step, Schedule.spaced(ms))),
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
        track: (run) => awaitWork(tracked(run)),
        idle: () => Effect.runPromise(FiberSet.awaitEmpty(work)),
        stop() {
          Effect.runFork(FiberSet.clear(loops));
        },
        now: () => clock.currentTimeMillisUnsafe(),
      };
      // A door job's failure is handled per tag (engine-jobs.ts), as the
      // engine's work.
      const jobs: Jobs = {
        spawn(job, run) {
          forkWork(jobEffect(job, run));
        },
        run: (job, run) => awaitWork(jobEffect(job, run)),
      };
      const engine = new RikerEngine({
        ...options,
        config,
        seams,
        store,
        runner,
        jobs,
      });
      // Released before the sets: the scope closes in reverse order.
      yield* Effect.acquireRelease(
        Effect.sync(() => engine.start()),
        () => Effect.sync(() => engine.stop()),
      );
      const track = <T>(run: () => Promise<T>) =>
        FiberSet.run(work, tracked(run)).pipe(
          Effect.flatMap(Fiber.join),
          Effect.orDie,
        );
      return { engine, idle: FiberSet.awaitEmpty(work), spawn, track };
    }),
  );

// What an entry point builds an engine from: everything but the runner and
// the jobs, which the layer makes.
export type EngineSetup = Omit<EngineOptions, "runner" | "jobs">;

// The engine's layer over services that hold what `setup` names. The store
// stays the caller's to close, after the layer's scope.
export const engineFrom = (setup: EngineSetup): Layer.Layer<Engine> => {
  const { config, store, seams, ...options } = setup;
  return engineLayer(options).pipe(
    Layer.provide(
      Layer.mergeAll(
        Config.layer(config),
        Db.layer(store),
        Brain.layer(seams.brain),
        Mux.layer(seams.mux),
        Sender.layer(seams.sender),
        Embedder.layer(seams.embedder),
        StraySource.layer(seams.strays),
      ),
    ),
  );
};

// What the TUI holds: the engine's layer built once, disposed at exit,
// which closes its scope.
export type EngineRuntime = ManagedRuntime.ManagedRuntime<Engine, never>;

export const engineRuntime = (setup: EngineSetup): EngineRuntime =>
  ManagedRuntime.make(engineFrom(setup));

// A runtime over an engine something else built and started (a test's
// `new Engine`): its work runs on that engine's own runner, and disposing
// the runtime leaves the engine as it is.
export const runtimeOf = (engine: RikerEngine): EngineRuntime =>
  ManagedRuntime.make(
    Layer.succeed(Engine, {
      engine,
      idle: Effect.promise(() => engine.idle()),
      spawn: (label, work) => engine.spawn(label, work),
      track: (work) => Effect.promise(() => engine.track(work)),
    }),
  );
