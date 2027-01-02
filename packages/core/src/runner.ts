// How the engine and its desk reach time: a loop, a timeout, work nobody
// awaits, work a caller awaits but the engine still answers for, and the
// time now; and the Effects the desk and the pool hand it, run the same
// ways. The plain runner is setInterval, setTimeout, promises it counts,
// Effect's default runtime and Date.now, for code that builds an Engine
// without its layer.
// engine-layer.ts gives the engine an Effect runner instead: each becomes
// a fiber in the engine's scope and `now` reads Effect's Clock, so a test
// steps one clock and waits for the engine's work to finish, and closing
// the scope interrupts what is left. This is the one file in src that may
// touch the raw timers and clock (riker/no-raw-timer, riker/no-raw-clock)
// or drop a promise (riker/no-raw-void).

import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Scope from "effect/Scope";
import type * as Schedule from "effect/Schedule";
import { errorMessage, logger } from "./log";
import { stepper } from "./schedule";

const log = logger("runner");

// `every` and `after` take a body that returns nothing, so one that returns
// a Promise, an Effect or a value is a type error at the call: a returned
// Promise or Effect would be dropped unrun. Async work goes through
// `spawn` or `track`; a repeating Effect stays inside engine-layer.ts
// (Effect.repeat, FiberSet.run) and never comes through this file.
export interface Runner {
  // fn every `ms`, the first run `ms` after the call.
  every(label: string, ms: number, fn: () => undefined): void;
  // fn now, then again after each wait `schedule` gives, until it is done.
  // A throw is logged and the schedule goes on.
  repeat(
    label: string,
    schedule: Schedule.Schedule<unknown>,
    fn: () => undefined,
  ): void;
  // fn once after `ms`; the function returned cancels it.
  after(ms: number, fn: () => undefined): () => void;
  // Work nobody awaits (null: there was none to start). Its rejection is
  // the runner's to report.
  spawn(label: string, work: () => Promise<unknown> | null): void;
  // Work the caller awaits, counted as the engine's: idle waits for it and
  // the engine's stop interrupts it, which rejects the promise returned.
  track<T>(work: () => Promise<T>): Promise<T>;
  // An Effect run to its end as work the caller awaits, on track's terms.
  // It rejects with what the Effect failed or died with.
  run<A, E>(effect: Effect.Effect<A, E>): Promise<A>;
  // An Effect nobody awaits, on spawn's terms.
  fork(label: string, effect: Effect.Effect<unknown, unknown>): void;
  // Fibers kept by key, for as long as the runner: a key's fiber ends when
  // its work does, or is interrupted by FiberMap.remove. The engine's stop
  // interrupts them under its layer; the plain runner's live on.
  fibers<K>(): FiberMap.FiberMap<K>;
  // Resolves once no spawned or tracked work runs, work it started
  // included. Loops and timeouts never end, so they are not counted.
  idle(): Promise<void>;
  // Stops every loop and timeout. Work already started runs on.
  stop(): void;
  // Epoch milliseconds, on the same clock as every, after and spawn.
  now(): number;
}

// The part of a Runner that is time alone, for code that waits or debounces
// without the engine. riker-tools and the TUI take the plain runner's; a test
// hands in a virtual clock's.
export type Timers = Pick<Runner, "after" | "now">;

// The time now alone: what the store stamps its rows with. Under the
// engine's layer it is the runner's clock, so one TestClock moves both.
export type Clock = Pick<Runner, "now">;

// The wall clock, for a store with no runner to read.
export const systemClock: Clock = {
  now: () => Date.now(),
};

export function sleep(timers: Timers, ms: number): Promise<void> {
  return new Promise((resolve) => {
    timers.after(ms, () => {
      resolve();
    });
  });
}

// One piece of a plain runner's work while it runs.
export interface PlainWork {
  readonly label: string;
}

// Every plain runner's work still running. A promise cannot be interrupted,
// so work a test leaves on a plain runner runs on into the next test; the
// test preload reads this to name it.
const plainWork = new Set<PlainWork>();

export function plainWorkRunning(): ReadonlyArray<PlainWork> {
  return [...plainWork];
}

export function plainRunner(): Runner {
  let loops: ReturnType<typeof setInterval>[] = [];
  let timeouts = new Set<ReturnType<typeof setTimeout>>();
  // Each counted promise's settling, which never rejects: the caller
  // handles the work's own rejection.
  const running = new Set<Promise<void>>();
  const count = <T>(label: string, work: Promise<T>): Promise<T> => {
    const entry: PlainWork = { label };
    const done = () => {
      running.delete(settled);
      plainWork.delete(entry);
    };
    const settled = work.then(done, done);
    running.add(settled);
    plainWork.add(entry);
    return work;
  };
  const scope = Scope.makeUnsafe();
  const spawn = (label: string, work: () => Promise<unknown> | null) => {
    const started = work();
    if (started) {
      count(label, started).catch((err: unknown) => {
        log.error(`${label} failed`, { error: errorMessage(err) });
      });
    }
  };
  const after = (ms: number, fn: () => undefined) => {
    const t = setTimeout(() => {
      timeouts.delete(t);
      fn();
    }, ms);
    timeouts.add(t);
    return () => {
      timeouts.delete(t);
      clearTimeout(t);
    };
  };
  return {
    every(_label, ms, fn) {
      loops.push(setInterval(fn, ms));
    },
    after,
    repeat(label, schedule, fn) {
      const step = stepper(schedule);
      const run = (): undefined => {
        try {
          fn();
        } catch (err) {
          log.error(`${label} failed`, { error: errorMessage(err) });
        }
        const wait = step(Date.now());
        if (wait !== null) {
          after(wait, run);
        }
      };
      run();
    },
    spawn,
    track(work) {
      return count("track", work());
    },
    run(effect) {
      return count("run", Effect.runPromise(effect));
    },
    fork(label, effect) {
      spawn(label, () => Effect.runPromise(effect));
    },
    fibers<K>() {
      return Effect.runSync(Scope.provide(FiberMap.make<K>(), scope));
    },
    async idle() {
      while (running.size) {
        await Promise.all(running);
      }
    },
    stop() {
      for (const t of loops) {
        clearInterval(t);
      }
      for (const t of timeouts) {
        clearTimeout(t);
      }
      loops = [];
      timeouts = new Set();
    },
    now: systemClock.now,
  };
}
