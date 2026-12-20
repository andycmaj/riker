// The engine's door jobs (core/jobs.ts) as the layer runs them: each job's
// work is called through its door's error union, every tag of which the job
// handles by name with catchTags. A job's Effect has no error left in its
// type, so a tag added to a door does not type-check until each job that
// reaches it says what it does with it. Whatever else a job throws is a
// defect: logged as the job's failure, never swallowed.

import { Cause, Effect } from "effect";
import { isBrainError, type BrainError } from "./brain";
import { Job, type JobOutcome } from "./jobs";
import { errorMessage, logger } from "./log";
import { MuxFailed, type MuxError } from "./mux";

const log = logger("engine");

type Work<T> = () => Promise<T>;
type Handled<T> = Effect.Effect<JobOutcome<T>>;

const failed = { ok: false } as const;

// The work's rejection as the door's error when it is one, else a defect.
function through<E>(is: (err: unknown) => err is E) {
  return <T>(work: Work<T>): Effect.Effect<JobOutcome<T>, E> =>
    Effect.tryPromise({
      try: work,
      catch: (cause) => {
        if (is(cause)) {
          return cause;
        }
        throw cause;
      },
    }).pipe(Effect.map((value) => ({ ok: true, value }) as const));
}

const brain = through((err): err is BrainError => isBrainError(err));
const mux = through((err): err is MuxError => err instanceof MuxFailed);

const note = (
  level: "debug" | "warn" | "error",
  what: string,
  fields: Record<string, unknown>,
) =>
  Effect.sync(() => {
    log[level](what, fields);
    return failed;
  });

// A model call that failed: stopped is quiet, an exit or an error answer is
// the job's failure. `quiet` jobs work on digests, which are never logged,
// so only the kind and code are.
const brainJob =
  (what: string, quiet = false) =>
  <T>(work: Work<T>): Handled<T> =>
    brain(work).pipe(
      Effect.catchTags({
        BrainStopped: () => note("debug", `${what} stopped`, {}),
        BrainExited: (e) =>
          note(
            "error",
            `${what} failed`,
            quiet ? { error: e._tag, code: e.code } : { error: e.message },
          ),
        BrainFailed: (e) =>
          note(
            "error",
            `${what} failed`,
            quiet ? { error: e._tag } : { error: e.message },
          ),
      }),
    );

// tmux or a tool behind it failed: the next tick looks again.
const muxJob =
  (what: string) =>
  <T>(work: Work<T>): Handled<T> =>
    mux(work).pipe(
      Effect.catchTags({
        MuxFailed: (e) =>
          note("warn", `${what} failed`, { op: e.op, error: e.detail }),
      }),
    );

const JOBS: { readonly [J in Job]: <T>(work: Work<T>) => Handled<T> } = {
  // Its messages wait for their retry (the worker marked them).
  [Job.triage]: brainJob("triage"),
  [Job.nextSteps]: brainJob("next steps"),
  [Job.journals]: brainJob("journal tick", true),
  [Job.docPass]: brainJob("doc pass"),
  [Job.reconcile]: muxJob("reconcile"),
  [Job.tmuxTags]: muxJob("copying aug's tmux tags"),
  [Job.merges]: muxJob("merge check"),
};

export function jobEffect<T>(job: Job, work: Work<T>): Handled<T> {
  return JOBS[job](work).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.sync(() => {
            log.error(`${job} failed`, {
              error: errorMessage(Cause.squash(cause)),
            });
            return failed;
          }),
    ),
  );
}
