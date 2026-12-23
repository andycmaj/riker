// One seam for "the task's agent", whichever kind it is. A general task's
// agent is a chat: headless claude turns run by the AgentPool. A coding
// task's agent is interactive claude in a tmux window (projects.ts). The
// engine, the moves and the TUI ask the task's driver to start, stop, close
// or tell it, and never branch on the kind themselves. What reaches the
// agent (start, stop, close, deliver) is an Effect: nothing happens until
// it runs, and the desk hands it to whoever runs it.

import { Effect } from "effect";
import { Door, through } from "./doors";
import type { MuxError } from "./mux";
import type { ProcError } from "./proc";
import type { Store } from "./store";
import { SELF } from "./brand";
import type { AgentPool, CodingLaunch } from "./agents";
import { agentStarted } from "./auto-start";
import type { RikerConfig, ConfigSource } from "./config";
import { startCancelled } from "./lifecycle";
import { logger } from "./log";
import type { ReviewSource } from "./plugins";
import { reviewStart } from "./pr-head";
import * as projects from "./projects";
import type { Seams } from "./seams";
import { onboardingTask } from "./proposals";
import { checkMapped, pathNeed, repoChoices, type PathNeed } from "./repos";
import {
  Kind,
  SessionKind,
  TurnRole,
  type ProjectRow,
  type TaskRow,
} from "./types";
import { plainRunner, type Runner } from "./runner";

export interface StartOptions {
  // A line for the agent, typed with Start.
  note?: string;
  // Coding: the branch (new, existing, or pr:N). Left out, the driver asks.
  branch?: string;
  // Coding: work in a scratch folder with no worktree.
  noWorktree?: boolean;
  // Who or what asked for it, for its `started` event: `owner`, an asker or
  // a StartCause. Required, so a new way to start an agent has to say.
  by: string;
}

// What a coding start still needs from the owner before it can run. The
// TUI turns each into a dialog, a move into words; neither decides it.
export type StartNeed =
  | { what: "repo"; choices: string[] }
  | PathNeed
  | { what: "branch"; repo: string; suggested: string };

export type StartResult =
  | { type: "started"; project: ProjectRow | null; warning?: string }
  // Agents at once is reached: it starts by itself when a slot frees.
  | { type: "queued"; reason: string }
  | { type: "needs"; need: StartNeed }
  | { type: "failed"; error: string }
  // The desk's, never a driver's: a start for this task is still in flight,
  // so this one did nothing.
  | { type: "starting" };

// Why a start with no one waiting for its answer did not run, for the
// task's thread; null when it did, or will.
export function whyNotStarted(result: StartResult): string | null {
  return result.type === "failed"
    ? result.error
    : result.type === "needs"
      ? `it needs a ${result.need.what}`
      : null;
}

export type CloseResult = projects.CloseResult;

// A coding start fails as tmux, wt or git does (the mux), or as the git
// that brings a review's worktree to its PR's head does (a process).
export type StartError = MuxError | ProcError;

export interface AgentDriver {
  start(
    task: TaskRow,
    opts: StartOptions,
  ): Effect.Effect<StartResult, StartError>;
  // The owner's Stop: whatever is running ends, and Start resumes it.
  stop(task: TaskRow): Effect.Effect<void, MuxError>;
  // After the task is closed: its processes and their leavings go.
  close(task: TaskRow): Effect.Effect<CloseResult, MuxError>;
  // Hands the task's pending owner lines to the agent. True when it has
  // them now; false when they wait for the next start.
  deliver(task: TaskRow): Effect.Effect<boolean, MuxError>;
  // Something arrived on the thread: Riker runs the agent by itself, within
  // the pool's limit. A coding agent reads its thread when it asks to.
  wake(task: TaskRow, reason: string): void;
  // Whether an agent is at work on it right now, as far as Riker knows
  // without asking tmux.
  isLive(task: TaskRow): boolean;
  // The session a Start would continue, if there is one.
  resumes(task: TaskRow): string | undefined;
}

export interface DriverOptions {
  pool: AgentPool;
  seams: Seams;
  store: Store;
  // Read at each start, so a repo mapped mid-start is seen on the retry.
  config: ConfigSource;
  // Where the head of a PR under review is read before its agent starts;
  // undefined is said, never left out, or a review would read old code.
  reviews: ReviewSource | undefined;
  // Fixture mode has no checkouts: coding windows open in scratch.
  noWorktrees?: boolean;
  // Replaces the coding agent's command line (fixture mode's fake claude).
  launchOverride?: (task: TaskRow, launch: CodingLaunch) => CodingLaunch;
  // Runs the turns a chat start, deliver or wake fires and does not await.
  runner?: Runner;
}

// Whose agent is interactive claude in a tmux window: a coding task's, and
// the onboarding interview's on its System task (the owner answers it
// there, with their own settings, connectors and permission prompts).
// Asked of the session too, so a closed interview's window still closes.
export function inTmux(store: Store, task: TaskRow): boolean {
  if (task.kind === Kind.coding) {
    return true;
  }
  if (task.kind !== Kind.system) {
    return false;
  }
  return (
    onboardingTask(store)?.id === task.id ||
    store.latestSession(task.id)?.kind === SessionKind.tmux
  );
}

const NO_RESULT: CloseResult = { warnings: [], archived: false };
const log = logger("driver");

// Headless claude turns: general, reply, task, and Home (the Assistant).
export class ChatDriver implements AgentDriver {
  constructor(
    private pool: AgentPool,
    private runner: Runner = plainRunner(),
  ) {}

  private get store(): Store {
    return this.pool.store;
  }

  start(task: TaskRow, opts: StartOptions): Effect.Effect<StartResult> {
    return Effect.sync(() => this.startNow(task, opts));
  }

  private startNow(task: TaskRow, opts: StartOptions): StartResult {
    // Home's agent answers what the owner says; Start would run it with
    // nothing new to answer.
    if (task.kind === Kind.home) {
      return { type: "failed", error: "Home has nothing to start: type to it" };
    }
    const note = opts.note?.trim();
    if (note) {
      this.store.addTurn({
        taskId: task.id,
        role: TurnRole.you,
        author: "you",
        body: note,
      });
    }
    this.heard(task);
    if (!this.isLive(task)) {
      agentStarted(this.store, task.id, opts.by);
    }
    const reason = note
      ? "the owner sent it with a note"
      : "the owner pressed Start";
    this.runner.fork("chat start", this.pool.request(task.id, reason, "owner"));
    return { type: "started", project: null };
  }

  stop(task: TaskRow): Effect.Effect<void> {
    return this.pool
      .stop(task.id)
      .pipe(
        Effect.andThen(Effect.sync(() => startCancelled(this.store, task.id))),
      );
  }

  close(task: TaskRow): Effect.Effect<CloseResult> {
    return this.pool.stop(task.id).pipe(Effect.as(NO_RESULT));
  }

  // A chat turn reads the whole conversation, so a line is heard as soon as
  // the next turn runs; typing starts one.
  deliver(task: TaskRow): Effect.Effect<boolean> {
    return Effect.sync(() => {
      this.heard(task);
      this.runner.fork(
        "chat deliver",
        this.pool.request(task.id, "the owner typed in the chat", "owner"),
      );
      return true;
    });
  }

  wake(task: TaskRow, reason: string): void {
    this.runner.fork("chat wake", this.pool.request(task.id, reason, SELF));
  }

  isLive(task: TaskRow): boolean {
    return this.pool.isRunning(task.id);
  }

  resumes(task: TaskRow): string | undefined {
    return this.pool.resumes(task.id);
  }

  private heard(task: TaskRow): void {
    this.store.setPending(
      this.store.pendingTurns(task.id).map((t) => t.id),
      false,
    );
  }
}

// Interactive claude in a window of the task's project session.
export class TmuxDriver implements AgentDriver {
  constructor(private options: DriverOptions) {}

  private get store(): Store {
    return this.options.store;
  }

  private get pool(): AgentPool {
    return this.options.pool;
  }

  private config(): RikerConfig {
    return this.options.config.get();
  }

  start(
    task: TaskRow,
    opts: StartOptions,
  ): Effect.Effect<StartResult, StartError> {
    return Effect.suspend(() => this.startNow(task, opts));
  }

  private startNow(
    task: TaskRow,
    opts: StartOptions,
  ): Effect.Effect<StartResult, StartError> {
    const config = this.config();
    const resume = this.resumes(task);
    const noWorktree = opts.noWorktree || Boolean(this.options.noWorktrees);
    // Resuming never asks again: the first start settled repo and branch.
    if (!noWorktree && !resume && !task.worktree) {
      if (!task.repo) {
        return Effect.succeed({
          type: "needs",
          need: {
            what: "repo",
            choices: repoChoices(this.store, config, task),
          },
        });
      }
      const problem = checkMapped(
        this.store,
        this.options.seams,
        config,
        task.repo,
      );
      if (problem) {
        const repo = task.repo;
        return through(Door.mux)(() =>
          pathNeed(this.options.seams, config, repo, problem),
        ).pipe(Effect.map((need): StartResult => ({ type: "needs", need })));
      }
      if (opts.branch === undefined) {
        return Effect.succeed({
          type: "needs",
          need: {
            what: "branch",
            repo: task.repo,
            suggested: task.branch ?? projects.defaultBranch(task),
          },
        });
      }
    }
    // A claude already running only hears the note: no new agent, no slot.
    if (this.isLive(task)) {
      return this.launch(task, opts, noWorktree, resume);
    }
    // Past Agents at once it waits its turn. The note waits as a pending
    // line, which the start that runs later sends in.
    let waited = false;
    const later = Effect.suspend(() =>
      this.launch(
        task,
        { ...opts, note: undefined },
        noWorktree,
        this.resumes(task),
      ),
    ).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          if (result.type !== "started") {
            this.startFailed(task, result);
          }
        }),
      ),
    );
    const now = this.launch(task, opts, noWorktree, resume);
    return this.pool
      .claim(
        task.id,
        Effect.suspend(() => (waited ? later : now)),
      )
      .pipe(
        Effect.map((result): StartResult => {
          if (result) {
            return result;
          }
          waited = true;
          const note = opts.note?.trim();
          if (note) {
            this.store.addTurn({
              taskId: task.id,
              role: TurnRole.you,
              author: "you",
              body: note,
              pending: true,
            });
          }
          return { type: "queued", reason: this.pool.waitReason() };
        }),
      );
  }

  // A start that waited its turn has no one to answer: what stopped it goes
  // on the thread, and the task is left for the owner's Start.
  private startFailed(task: TaskRow, result: StartResult): void {
    const why = whyNotStarted(result) ?? "";
    log.error("queued start failed", { task: task.id, why });
    startCancelled(this.store, task.id);
    this.store.addTurn({
      taskId: task.id,
      role: TurnRole.trigger,
      body: `Could not start after waiting its turn: ${why}. Press Start to try again.`,
    });
  }

  private launch(
    task: TaskRow,
    opts: StartOptions,
    noWorktree: boolean,
    resume: string | undefined,
  ): Effect.Effect<StartResult, StartError> {
    return through(
      Door.mux,
      Door.proc,
    )(() => this.launchNow(task, opts, noWorktree, resume));
  }

  private async launchNow(
    task: TaskRow,
    opts: StartOptions,
    noWorktree: boolean,
    resume: string | undefined,
  ): Promise<StartResult> {
    // What the owner typed while claude was not running goes in with the note.
    const pending = this.store.pendingTurns(task.id);
    const note = [...pending.map((t) => t.body), opts.note?.trim()]
      .filter(Boolean)
      .join("\n\n");
    const result = await projects.startTask(
      this.store,
      this.options.seams,
      this.config(),
      task.id,
      {
        by: opts.by,
        note: note || undefined,
        branch: opts.branch?.trim() || undefined,
        noWorktree,
        resume,
        launchOverride: this.options.launchOverride,
        review: reviewStart(this.store, this.options.reviews, task),
      },
    );
    switch (result.type) {
      case "started":
        this.store.setPending(
          pending.map((t) => t.id),
          false,
        );
        return {
          type: "started",
          project: result.project,
          ...(result.warning ? { warning: result.warning } : {}),
        };
      case "needs-path":
        return { type: "needs", need: result.need };
      case "failed":
        return result;
    }
  }

  // A start still waiting its turn is taken back, as a chat's is.
  stop(task: TaskRow): Effect.Effect<void, MuxError> {
    return Effect.suspend(() =>
      this.pool.isWaiting(task.id)
        ? this.pool
            .stop(task.id)
            .pipe(
              Effect.andThen(
                Effect.sync(() => startCancelled(this.store, task.id)),
              ),
            )
        : Effect.void,
    ).pipe(
      Effect.andThen(
        through(Door.mux)(() =>
          projects.stopTask(this.store, this.options.seams, task.id),
        ),
      ),
      Effect.asVoid,
    );
  }

  close(task: TaskRow): Effect.Effect<CloseResult, MuxError> {
    return this.pool
      .stop(task.id)
      .pipe(
        Effect.andThen(
          through(Door.mux)(() =>
            projects.closeTask(
              this.store,
              this.options.seams,
              this.config(),
              task.id,
            ),
          ),
        ),
      );
  }

  // Claimed before sending, so two lines typed at once are sent once.
  deliver(task: TaskRow): Effect.Effect<boolean, MuxError> {
    return through(Door.mux)(() => this.deliverNow(task));
  }

  private async deliverNow(task: TaskRow): Promise<boolean> {
    if (
      !(await projects.claudeWindow(this.store, this.options.seams, task.id))
    ) {
      return false;
    }
    const turns = this.store.pendingTurns(task.id);
    if (turns.length === 0) {
      return true;
    }
    const ids = turns.map((t) => t.id);
    this.store.setPending(ids, false);
    try {
      if (
        await projects.tell(
          this.store,
          this.options.seams,
          task.id,
          turns.map((t) => t.body).join("\n\n"),
        )
      ) {
        return true;
      }
    } catch {
      // The window went between the check and the send: the lines wait.
    }
    this.store.setPending(ids, true);
    return false;
  }

  // Its thread reaches it through `riker-tools feedback`, on the owner's nudge.
  wake(): void {}

  isLive(task: TaskRow): boolean {
    const latest = this.store.latestSession(task.id);
    return latest?.kind === SessionKind.tmux && !latest.ended_at;
  }

  resumes(task: TaskRow): string | undefined {
    const prior = this.store.latestSession(task.id);
    return prior?.kind === SessionKind.tmux ? prior.id : undefined;
  }
}

export class Drivers {
  private chat: ChatDriver;
  private tmux: TmuxDriver;
  private store: Store;

  constructor(options: DriverOptions) {
    this.store = options.store;
    this.chat = new ChatDriver(options.pool, options.runner);
    this.tmux = new TmuxDriver(options);
  }

  for(task: TaskRow): AgentDriver {
    return inTmux(this.store, task) ? this.tmux : this.chat;
  }
}
