// How the engine and its desk reach time: a loop, a timeout, work fired
// and forgotten, and the time now. The plain runner is setInterval,
// setTimeout, `void` and Date.now, which is what Riker runs today.
// engine-layer.ts gives the engine an Effect runner instead: each becomes
// a fiber in the engine's scope and `now` reads Effect's Clock, so a test
// steps one clock and waits for the engine's work to finish. This is the
// one file in src that may touch the raw timers and clock
// (riker/no-raw-timer, riker/no-raw-clock).

// `every` and `after` take a body that returns nothing, so one that returns
// a Promise, an Effect or a value is a type error at the call: a returned
// Promise or Effect would be dropped unrun. Async work goes through
// `spawn`; a repeating Effect stays inside engine-layer.ts (Effect.repeat,
// forkScoped, FiberSet.run) and never comes through this file.
export interface Runner {
  // fn every `ms`, the first run `ms` after the call.
  every(label: string, ms: number, fn: () => undefined): void;
  // fn once after `ms`; the function returned cancels it.
  after(ms: number, fn: () => undefined): () => void;
  // Work nobody awaits (null: there was none to start). Its rejection is
  // the runner's to report.
  spawn(label: string, work: () => Promise<unknown> | null): void;
  // Stops every loop. Work already spawned runs on.
  stop(): void;
  // Epoch milliseconds, on the same clock as every, after and spawn.
  now(): number;
}

export function plainRunner(): Runner {
  let loops: ReturnType<typeof setInterval>[] = [];
  return {
    every(_label, ms, fn) {
      loops.push(setInterval(fn, ms));
    },
    after(ms, fn) {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
    spawn(_label, work) {
      void work();
    },
    stop() {
      for (const t of loops) {
        clearInterval(t);
      }
      loops = [];
    },
    now() {
      return Date.now();
    },
  };
}
