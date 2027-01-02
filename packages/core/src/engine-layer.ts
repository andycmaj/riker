// The engine as an Effect layer. Config, Db and the seams (Brain, Mux,
// Sender, Embedder, StraySource) are services (core/services.ts);
// engineLayer gathers them into the Seams it hands the engine, so a layer
// missing one does not type-check and nothing reads a seam from a module
// global. Db owns the database: it opens and migrates riker.db, makes the
// store over it, which the engine hands down, and closes it after; the
// store stays synchronous and Effect calls it through Db.useSync and
// Db.batch. Each plugin's layer is built in the engine's scope from the
// same services (core/plugins.ts). engineLayer builds
// the Engine with a runner whose loops, timeouts and spawned work are fibers
// in the layer's scope: under TestClock a test steps time, `idle` waits for
// the work it fired, and closing the scope stops the engine and interrupts
// what is left. docs/agents/effect.md says which idioms Riker uses.

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import { jobEffect } from "./engine-jobs";
import { Engine as RikerEngine, type EngineOptions } from "./engine";
import type { Jobs } from "./jobs";
import { errorMessage, logger } from "./log";
import { buildPlugins } from "./plugins";
import type { Runner } from "./runner";
import type { Seams as SeamsObject } from "./seams";
import {
  Brain,
  Config,
  Db,
  Embedder,
  Mux,
  Sender,
  type Seams,
  StraySource,
} from "./services";

export {
  Brain,
  Config,
  Db,
  DbLocked,
  Embedder,
  Mux,
  Sender,
  StraySource,
} from "./services";

const log = logger("engine");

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
  // An Effect run in the same work set, on track's terms.
  readonly run: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  // The label of each piece of work still running, loops left out: what a
  // test that ends now leaves behind.
  readonly running: () => ReadonlyArray<string>;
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
    "config" | "seams" | "store" | "runner" | "jobs" | "pluginContributions"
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
      const forkRaw = yield* FiberSet.runtime(work)();
      // Each work fiber's label while it runs.
      const labels = new Map<Fiber.Fiber<unknown, unknown>, string>();
      const named = <A, E>(label: string, fiber: Fiber.Fiber<A, E>) => {
        labels.set(fiber, label);
        fiber.addObserver(() => labels.delete(fiber));
        return fiber;
      };
      const forkWork = <A, E>(label: string, effect: Effect.Effect<A, E>) =>
        named(label, forkRaw(effect));
      // Settles as FiberSet.runtimePromise does: the value, or the cause
      // squashed.
      const awaitWork = <A, E>(label: string, effect: Effect.Effect<A, E>) =>
        new Promise<A>((resolve, reject) => {
          forkWork(label, effect).addObserver((exit) => {
            if (Exit.isSuccess(exit)) {
              resolve(exit.value);
            } else {
              reject(Cause.squash(exit.cause));
            }
          });
        });
      const clock = yield* Clock.Clock;
      const scope = yield* Effect.scope;
      // A rejection stays the caller's to handle: it comes back as is.
      const tracked = <T>(run: () => Promise<T>) =>
        Effect.tryPromise({ try: run, catch: (cause) => cause });
      const spawn = (label: string, run: () => Promise<unknown> | null) => {
        forkWork(
          label,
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
        repeat(label, schedule, fn) {
          const step = Effect.sync(fn).pipe(Effect.catchCause(logged(label)));
          forkLoop(Effect.repeat(step, schedule));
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
        track: (run) => awaitWork("track", tracked(run)),
        run: (effect) => awaitWork("run", effect),
        fork(label, effect) {
          forkWork(
            label,
            effect.pipe(Effect.asVoid, Effect.catchCause(logged(label))),
          );
        },
        // Made in the layer's scope, after the sets, so it closes first:
        // its fibers are interrupted before the work that awaits them.
        fibers: <K>() =>
          Effect.runSync(Scope.provide(FiberMap.make<K>(), scope)),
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
          forkWork(job, jobEffect(job, run));
        },
        run: (job, run) => awaitWork(job, jobEffect(job, run)),
      };
      const pluginContributions = yield* buildPlugins(options.plugins ?? []);
      const engine = new RikerEngine({
        ...options,
        pluginContributions,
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
          Effect.map((fiber) => named("track", fiber)),
          Effect.flatMap(Fiber.join),
          Effect.orDie,
        );
      const run = <A, E>(effect: Effect.Effect<A, E>) =>
        FiberSet.run(work, effect).pipe(
          Effect.map((fiber) => named("run", fiber)),
          Effect.flatMap(Fiber.join),
        );
      return {
        engine,
        idle: FiberSet.awaitEmpty(work),
        spawn,
        track,
        run,
        running: () => [...labels.values()],
      };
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
      run: (effect) => Effect.promise(() => engine.run(effect)),
      // That engine's runner keeps its work; a plain one's is named by
      // plainWorkRunning.
      running: () => [],
    }),
  );
