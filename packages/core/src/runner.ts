// How the engine and its desk run what nobody awaits: a loop, a timeout,
// and work fired and forgotten. The plain runner is setInterval, setTimeout
// and `void`, which is what Riker runs today. engine-layer.ts gives the
// engine an Effect runner instead: each becomes a fiber in the engine's
// scope, so a test steps its clock and waits for its work to finish.

export interface Runner {
  // fn every `ms`, the first run `ms` after the call.
  every(label: string, ms: number, fn: () => void): void;
  // fn once after `ms`; the function returned cancels it.
  after(ms: number, fn: () => void): () => void;
  // Work nobody awaits (null: there was none to start). Its rejection is
  // the runner's to report.
  spawn(label: string, work: () => Promise<unknown> | null): void;
  // Stops every loop. Work already spawned runs on.
  stop(): void;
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
  };
}
