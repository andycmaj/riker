// The engine as an Effect layer. Config, Db, Brain and Mux are services;
// their layers set today's module globals (useDb, setBrain, setMux) and put
// back what was there when their scope closes, so code that reads the
// globals runs unchanged. EngineLive builds today's Engine with a runner
// whose loops, timeouts and spawned work are fibers in the layer's scope:
// under TestClock a test steps time, `idle` waits for the work it fired,
// and closing the scope stops the engine and interrupts what is left.
// AGENTS.md, Effect, says which idioms Riker uses.

import type { Database } from "bun:sqlite";
import { Cause, Clock, Context, Effect, FiberSet, Layer } from "effect";
import { currentBrain, setBrain, type Brain as BrainFn } from "./brain";
import type { ConfigSource } from "./config";
import { db, useDb } from "./db";
import { Engine as RikerEngine, type EngineOptions } from "./engine";
import { errorMessage, logger } from "./log";
import { mux, setMux, type Mux as MuxImpl } from "./mux";
import type { Runner } from "./runner";

const log = logger("engine");

export class Config extends Context.Service<Config, ConfigSource>()(
  "riker/Config",
) {
  static readonly layer = (source: ConfigSource) =>
    Layer.succeed(Config, source);
}

// The global handle stays the one the store reads: a layer swaps it in and
// puts the previous one back.
export class Db extends Context.Service<Db, Database>()("riker/Db") {
  static readonly live = Layer.sync(Db, () => db());
  static readonly layer = (next: Database) =>
    Layer.effect(
      Db,
      Effect.acquireRelease(
        Effect.sync(() => {
          const was = db();
          useDb(next);
          return { next, was };
        }),
        ({ was }) => Effect.sync(() => useDb(was)),
      ).pipe(Effect.map(({ next }) => next)),
    );
}

export class Brain extends Context.Service<Brain, BrainFn>()("riker/Brain") {
  static readonly live = Layer.sync(Brain, () => currentBrain());
  static readonly layer = (impl: BrainFn) =>
    Layer.effect(
      Brain,
      Effect.acquireRelease(
        Effect.sync(() => {
          const was = currentBrain();
          setBrain(impl);
          return was;
        }),
        (was) => Effect.sync(() => setBrain(was)),
      ).pipe(Effect.as(impl)),
    );
}

export class Mux extends Context.Service<Mux, MuxImpl>()("riker/Mux") {
  static readonly live = Layer.sync(Mux, () => mux());
  static readonly layer = (impl: MuxImpl) =>
    Layer.effect(
      Mux,
      Effect.acquireRelease(
        Effect.sync(() => {
          const was = mux();
          setMux(impl);
          return was;
        }),
        (was) => Effect.sync(() => setMux(was)),
      ).pipe(Effect.as(impl)),
    );
}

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
  options: Omit<EngineOptions, "config" | "runner"> = {},
): Layer.Layer<Engine, never, Config | Db | Brain | Mux> =>
  Layer.effect(
    Engine,
    Effect.gen(function* () {
      const config = yield* Config;
      yield* Db;
      yield* Brain;
      yield* Mux;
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
      const engine = new RikerEngine({ ...options, config, runner });
      // Released before the sets: the scope closes in reverse order.
      yield* Effect.acquireRelease(
        Effect.sync(() => engine.start()),
        () => Effect.sync(() => engine.stop()),
      );
      return { engine, idle: FiberSet.awaitEmpty(work), spawn };
    }),
  );
