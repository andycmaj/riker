// The engine's jobs that reach a door (the brain, tmux): what each one does
// when its call fails is decided per job and per kind of failure, not by a
// catch-all in the engine. The engine names the job and hands the work;
// its failure goes to whoever runs the jobs. engine-jobs.ts is the layer's:
// each job handles every tag of its door's error union (catchTags), the
// type proving none is left, and anything else is a defect, logged. A plain
// engine (no layer, most tests) logs any failure under the job's name.
// Either way a job never rejects: the loop that fired it goes on.

import { errorMessage, logger } from "./log";
import type { Runner } from "./runner";

const log = logger("engine");

export const Job = {
  triage: "triage",
  nextSteps: "next steps",
  journals: "journals",
  docPass: "doc pass",
  reconcile: "reconcile",
  tmuxTags: "tmux tags",
  merges: "merges",
  sync: "sync",
} as const;
export type Job = (typeof Job)[keyof typeof Job];

// What a job's work came to: its value, or failed (and handled).
export type JobOutcome<T> = { ok: true; value: T } | { ok: false };

export interface Jobs {
  // Fired and forgotten, as the engine's work: idle waits for it.
  spawn(job: Job, work: () => Promise<unknown>): void;
  // Awaited, as the engine's work; resolves failed rather than rejecting.
  run<T>(job: Job, work: () => Promise<T>): Promise<JobOutcome<T>>;
}

export function plainJobs(runner: Runner): Jobs {
  const run = <T>(job: Job, work: () => Promise<T>) =>
    runner.track(work).then(
      (value): JobOutcome<T> => ({ ok: true, value }),
      (err: unknown): JobOutcome<T> => {
        log.error(`${job} failed`, { error: errorMessage(err) });
        return { ok: false };
      },
    );
  return {
    spawn(job, work) {
      runner.spawn(job, () => run(job, work));
    },
    run,
  };
}
