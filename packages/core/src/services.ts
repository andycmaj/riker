// Core's services: what the engine's layer and a plugin's layer take from
// context. Config, Db and the seams (Brain, Mux, Sender, Embedder,
// StraySource; core/seams.ts) each have a `live` layer, the real one, and
// `layer(impl)`, a stand-in. Log needs none: unless a layer says otherwise
// it is core's riker.log. A plugin package names these to require them,
// and never imports the module state behind them.

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { AgentRuntime } from "./brain";
import type { ConfigSource } from "./config";
import { isBusy, isPrHeld, openDb } from "./db";
import { modelEmbedder, type LoadEmbedder } from "./embed";
import { logger, type Logger } from "./log";
import { timedMux, TmuxMux, type Mux as MuxImpl } from "./mux";
import type { Sender as SenderFn } from "./outbound";
import { makeStore, type Store } from "./store";
import { realSource, type StrayFinder } from "./strays";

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
  // closed when its scope ends. It stamps rows with the layer's Clock, the
  // one the engine's runner reads.
  static readonly open = (file?: string): Layer.Layer<Db> =>
    Layer.effect(
      Db,
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const handle = yield* Effect.acquireRelease(
          Effect.sync(() => openDb(file)),
          (h) => Effect.sync(() => h.close()),
        );
        return makeStore(handle, {
          now: () => clock.currentTimeMillisUnsafe(),
        });
      }),
    );
  static readonly live: Layer.Layer<Db> = Db.open();
  // A store the caller made and closes (freshHome's), on the clock it was
  // made with.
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

export class Brain extends Context.Service<Brain, AgentRuntime>()(
  "riker/Brain",
) {
  static readonly layer = (impl: AgentRuntime) => Layer.succeed(Brain, impl);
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

// Every seam the real one, with the brain an entry point hands in (core
// knows no runtime).
export const liveSeams = (
  brain: AgentRuntime,
): Layer.Layer<Seams, never, Config> =>
  Layer.mergeAll(
    Brain.layer(brain),
    Mux.live,
    Sender.live,
    Embedder.live,
    StraySource.live,
  );

// A logger for a scope: riker.log unless a layer gives another.
export const Log = Context.Reference<(scope: string) => Logger>("riker/Log", {
  defaultValue: () => logger,
});
