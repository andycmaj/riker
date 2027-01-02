import { mkdtempSync } from "node:fs";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentPool } from "../../src/agents";
import { openDb } from "../../src/db";
import { taskPrStatus } from "../../src/pr";
import { type Clock, systemClock } from "../../src/runner";
import { makeStore, type Store } from "../../src/store";
import type { PrStatusRow } from "../../src/types";
import type { Thought, ThoughtResult } from "../../src/brain";
import {
  DEFAULT_CONFIG,
  fixedConfig,
  type RikerConfig,
  type ConfigSource,
} from "../../src/config";
import { ensureDocs } from "../../src/docs";
import { configureLog } from "../../src/log";
import { useBrain } from "./seams";

let current: ConfigSource = fixedConfig();

// What each freshHome store stamps its rows with: Date, which frozenClock
// freezes, until an engine layer binds the store to its own Clock
// (bindStoreClock), so one TestClock.adjust moves the rows with the engine.
const storeClocks = new WeakMap<Store, { bound: Clock | null }>();

// Puts a freshHome store on `clock` until the function returned is called.
export function bindStoreClock(store: Store, clock: Clock): () => void {
  const slot = storeClocks.get(store);
  if (!slot) {
    throw new Error("only a freshHome() store can be bound to a clock");
  }
  if (slot.bound) {
    throw new Error("this store is already on another engine's clock");
  }
  slot.bound = clock;
  return () => {
    slot.bound = null;
  };
}

// A new home, the config its engine is handed (in memory, never a file),
// and the test's store over an in-memory database.
export function freshHome(config: Partial<RikerConfig> = {}): Store {
  process.env.RIKER_HOME = mkdtempSync(join(tmpdir(), "riker-test-"));
  const slot: { bound: Clock | null } = { bound: null };
  const store = makeStore(openDb(":memory:"), {
    now: () => (slot.bound ?? systemClock).now(),
  });
  storeClocks.set(store, slot);
  const source = fixedConfig({ ...DEFAULT_CONFIG, ...config });
  current = source;
  configureLog(() => source.get().log);
  ensureDocs();
  return store;
}

// The last freshHome's config: the source to hand an Engine or a pool, and
// the value a function takes.
export function testConfig(): ConfigSource {
  return current;
}

export function config(): RikerConfig {
  return current.get();
}

// costUsd: what each call reports it cost (none by default, so no spend row);
// a function gives each call its own, as a resumed session's growing total.
export function fakeBrain(
  answer: (call: Thought) => unknown,
  opts: { costUsd?: number | ((call: Thought) => number) } = {},
): Thought[] {
  const calls: Thought[] = [];
  useBrain(async (call): Promise<ThoughtResult> => {
    calls.push(call);
    const structured = answer(call);
    return {
      text: "",
      structured,
      sessionId: call.sessionId ?? call.resume ?? null,
      durationMs: 1,
      isError: false,
      ...(opts.costUsd === undefined
        ? {}
        : {
            costUsd:
              typeof opts.costUsd === "function"
                ? opts.costUsd(call)
                : opts.costUsd,
            usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 0 },
          }),
    };
  });
  return calls;
}

// The test's config with room for this many agents at once.
export function withLimit(maxActiveAgents: number): ConfigSource {
  return fixedConfig({ ...current.get(), maxActiveAgents });
}

// The last read of a task's PR, as its rail row and Canvas show it.
export function prStatusOf(store: Store, taskId: number): PrStatusRow | null {
  const task = store.getTask(taskId);
  return task ? (taskPrStatus(store, task)?.status ?? null) : null;
}

// A turn that runs on the task until the function returned ends it, as
// though its agent were mid-turn.
export function holdTurn(pool: AgentPool, taskId: number): () => void {
  const turns = (pool as unknown as { turns: FiberMap.FiberMap<number> }).turns;
  const fiber = Effect.runSync(FiberMap.run(turns, taskId, Effect.never));
  return () => fiber.interruptUnsafe();
}
