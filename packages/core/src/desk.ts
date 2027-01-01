// Every move the owner makes, once: the buttons in the TUI, the verbs the
// Assistant and agents ask for through riker-tools, and the tests all come
// here. The desk changes the store, teaches LEARNED.md from corrections, and
// hands agent work to the task's driver. It runs nothing on a clock: the
// engine does, and owns a desk.

import * as Effect from "effect/Effect";
import type { BrainError } from "./brain";
import { Door, through } from "./doors";
import type { MuxError } from "./mux";
import type { ProcError } from "./proc";
import { DocName, readDoc, writeDoc } from "./docs";
import {
  acceptProposals,
  hasOpenProposals,
  onboardingTask,
  ONBOARD_TASK,
  redraftProposals,
  rejectProposals,
  systemTask,
} from "./proposals";
import {
  inTmux,
  type CloseResult,
  type Drivers,
  type StartError,
  type StartOptions,
  type StartResult,
} from "./driver";
import { nudgeText } from "./feedback";
import {
  type FeedbackItem,
  feedbackLine,
  forwardSwitch,
  messageItem,
  reviewItem,
  sentBefore,
  workerOn,
} from "./review-forward";
import { correct } from "./learn";
import {
  holdForStart,
  taskClosed,
  taskDropped,
  taskReopened,
} from "./lifecycle";
import {
  holdsWinSlot,
  localDay,
  MAX_WINS,
  readFolds,
  winSlotsHeld,
  writeFolds,
} from "./rail";
import { isClosed, projectRepos } from "./rows";
import type { MyPr } from "./my-prs";
import type {
  ConfigSection,
  ConfigSource,
  NoiseRule,
  RikerConfig,
  WrittenConfig,
} from "./config";
import { now } from "./db";
import { EdgeKind, type LinkKind } from "./edges";
import { unmergedWork, type NotMerged } from "./merge";
import * as projects from "./projects";
import {
  applyProjectDoc,
  parseProjectDoc,
  renderProjectDoc,
} from "./project-doc";
import {
  currentPlan,
  hasPlan,
  planFile,
  revertPlan,
  planSeed,
  fenceSteps,
  findStep,
  linkStep,
  parsePlan,
  readPlan,
  stepFor,
  stepBrief,
  writePlan,
  writeStepFile,
  writeSteps,
  type PlanRevert,
  type PlanWrite,
  type StepLink,
} from "./plan";
import { planChangeLine, queueWakes } from "./manager";
import {
  autoView,
  clearAutoFailed,
  readyStep,
  type AutoView,
} from "./auto-start";
import { noteRef } from "./task-notes";
import { dismissPending, Drafts, editPending, sendPending } from "./outbound";
import * as repos from "./repos";
import type { PathNeed } from "./repos";
import { briefEditable } from "./read-model";
import type { Seams } from "./seams";
import { openSidePane, type SideOpen, type SideProgram } from "./side-pane";
import { type Store, type NewTask, taskRef } from "./store";
import { firstTime, type Notice } from "./notices";
import { adoptStray, findStrays, type Stray } from "./strays";
import {
  guideReview,
  hasGuideReview,
  startAction,
  type ActionResult,
} from "./run-action";
import { guideOffer, ReviewEnd, reviewExit } from "./guide-turn";
import { awaitAuthor, awaitsAuthor, stopAwaiting } from "./review-wait";
import {
  beginRun,
  cancelRuns,
  endRun,
  onRunsChange,
  runningOn,
  type ActionRunEntry,
} from "./action-runs";
import { capReached } from "./spend";
import {
  acceptProposal,
  addProposal,
  bindingFor,
  parseSettings,
  proposalOnTask,
  rejectProposal,
  setProposalTask,
  unbind,
  type Syncer,
} from "./sync";
import {
  linkSetupTask,
  openSetupTask,
  proposalText,
  setupTitle,
  syncView,
  type SyncView,
} from "./sync-setup";
import {
  ActionEvent,
  ActionVia,
  actionBase,
  actionNamed,
  invocation,
  makesCheckout,
  registeredActions,
  triggeredBy,
  whyNot,
  whyNotOffered,
  type ActionSpec,
} from "./task-actions";
import {
  revert,
  snapshot,
  taskDraft,
  UndoStack,
  type UndoDraft,
  type UndoResult,
} from "./undo";
import type {
  MoveGuard,
  ReviewSource,
  Triage,
  TriageEffect,
  TriageOutcome,
} from "./plugins";
import { reviewedPr, selfReviewedPr, taskPr } from "./pr";
import {
  reviewFromPr,
  selfReviewTarget,
  type ReviewFromPr,
} from "./review-from-pr";
import type { HeadInput, ReviewStart } from "./pr-head";
import {
  AgentState,
  Channel,
  IdeaStatus,
  Kind,
  MessageState,
  SendBy,
  NoteLabel,
  PROJECT_MOVE,
  Priority,
  ProjectStatus,
  SessionKind,
  TaskEventKind,
  TaskStatus,
  TimerKind,
  TimerState,
  TurnRole,
  Verdict,
  type MessageRow,
  type NoteRow,
  type ProjectRow,
  type TaskRow,
  type TimerRow,
} from "./types";
import { readTimerWords, type TimerReading } from "./timer-words";
import {
  addFollowup,
  addSchedule,
  DAY_MS,
  kindWord,
  nextAfter,
  parseRule,
  ruleText,
  snoozedTo,
  TimerError,
  timerRef,
} from "./timers";
import {
  journalSwitch,
  storySwitch,
  switchColumn,
  switchWords,
  SwitchValue,
} from "./digests";
import {
  JournalSave,
  readJournal,
  renameProjectDir,
  saveJournalEdit,
} from "./journal";
import { editStory, pin, storyMarkdown, undoStory } from "./story";
import { errorMessage, logger } from "./log";
import { plainRunner, type Runner } from "./runner";

export { NoJump, type Jump } from "./projects";

const log = logger("desk");

// Past this a start's hold on its task lets go (Desk.startHoldMs).
const START_HOLD_MS = 120_000;

// How sending a review or comment to an agent went: words for the toast, or
// when and to whom it already went.
export type FeedbackSent =
  | { text: string; failed?: boolean }
  | { sent: { taskId: number; at: string } };

export type RetriageResult =
  | { ok: true; outcome: TriageOutcome }
  | { ok: false; why: string };

// How the owner signs what they write on the Board.
const OWNER = "you";
const HOOKS_OFFERED = "hooks.offered";
const RAIL_FOLDS = "rail.folded";

export interface DeskOptions {
  drivers: Drivers;
  seams: Seams;
  store: Store;
  // Times the start hold; plain setTimeout unless the engine's is given.
  runner?: Runner;
  config: ConfigSource;
  // Fixture mode never touches your real settings (the hooks offer).
  offline?: boolean;
  onLearned?: (line: string) => void;
  // The inbox's judge (core/plugins.ts); without one, r and m say so.
  triage?: Triage;
  // The plugins' kinds of draft: how one is worded, edited and sent.
  drafts?: Drafts;
  // Moves that wait for the owner's yes (core/moves.ts asks each).
  guards?: readonly MoveGuard[];
  // Where the guide reads a PR's context, on a review asked of the owner.
  reviews?: ReviewSource;
  // Mirrors bound projects to the plugins' trackers (core/sync.ts).
  syncer?: Syncer;
  // The plugins' parts of config.json, for the Settings modal.
  sections?: readonly ConfigSection<object>[];
}

// Who a start event names: the owner's keys ask as "you".
function startedBy(by: string): string {
  return by === "you" ? "owner" : by;
}

export class Desk {
  readonly drafts: Drafts;

  private readonly runner: Runner;

  // What the desk reaches outside Riker through, for the moves it runs.
  get seams(): Seams {
    return this.options.seams;
  }

  constructor(private options: DeskOptions) {
    this.drafts = options.drafts ?? new Drafts();
    this.runner = options.runner ?? plainRunner();
  }

  // Work nobody awaits, on the engine's books (core/runner.ts).
  spawn(label: string, work: () => Promise<unknown> | null): void {
    this.runner.spawn(label, work);
  }

  // A method that reaches outside Riker's rows (an agent, tmux, git, the
  // brain, a send) returns an Effect, and nothing happens until it runs:
  // `run` runs one to its end as the engine's work, `fork` without
  // awaiting it. Either runs it as the move under way where it is called
  // (core/undo.ts).
  run<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
    return this.runner.run(this.undos.carry(effect));
  }

  fork(label: string, effect: Effect.Effect<unknown, unknown>): void {
    this.runner.fork(label, this.undos.carry(effect));
  }

  // Promise code as an Effect, run as the fiber's move. It fails with the
  // tagged error of a door it names (core/doors.ts); any other rejection
  // is a defect. `run` rejects with either as it was thrown.
  private reach<const D extends readonly Door[]>(...doors: D) {
    return <T>(work: () => Promise<T>) =>
      through(...doors)(() => this.undos.within(work));
  }

  get store(): Store {
    return this.options.store;
  }

  private learnedNotice = (line: string) => this.options.onLearned?.(line);

  private get drivers(): Drivers {
    return this.options.drivers;
  }

  get offline(): boolean {
    return Boolean(this.options.offline);
  }

  // What a move must answer instead of running (held for a yes), if any.
  guardMove(
    verb: string,
    args: Record<string, string>,
    by: string,
  ): string | null {
    for (const guard of this.options.guards ?? []) {
      const held = guard(this.store, verb, args, by);
      if (held !== null) {
        return held;
      }
    }
    return null;
  }

  // ctrl+z: this session's moves, newest first (core/undo.ts).
  readonly undos = new UndoStack();

  undo(): Effect.Effect<UndoResult, MuxError> {
    return this.reach(Door.mux)(async () => {
      const entry = this.undos.pop();
      if (!entry) {
        return { ok: false, text: "Nothing to undo" };
      }
      return revert(this.store, this.options.seams, this.config(), entry);
    });
  }

  // A change to one task, kept for ctrl+z with what the task was before.
  private onTask<T>(
    what: string,
    taskId: number,
    fn: () => T,
    at = new Date(),
  ): T {
    const day = localDay(at);
    const before = snapshot(this.store, taskId, day);
    return this.undos.track(fn, () =>
      taskDraft(this.store, what, taskId, day, before),
    );
  }

  // A move ctrl+z cannot take back: kept, so it says so rather than reach
  // past it to an older one.
  private cannot<T>(what: string, why: string, fn: () => T): T {
    return this.undos.track(fn, () => ({ type: "cannot", what, why }));
  }

  private cannotEffect<A, E>(
    what: string,
    why: string,
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, E> {
    return this.undos.trackEffect(effect, () => ({
      type: "cannot",
      what,
      why,
    }));
  }

  private cannotAsync<T>(
    what: string,
    why: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.undos.trackAsync(fn, () => ({ type: "cannot", what, why }));
  }

  // Read each time a setting is used, so an edit to config.json (or a move
  // below) applies without a restart.
  config(): RikerConfig {
    return this.options.config.get();
  }

  // True the first time it is asked for a notice in this home, false after
  // (core/notices.ts).
  firstTime(notice: Notice): boolean {
    return firstTime(this.store, notice);
  }

  // ── config ────────────────────────────────────────────────────────────

  // The plugins' parts of config.json (core/config.ts ConfigSection).
  configSections(): readonly ConfigSection<object>[] {
    return this.options.sections ?? [];
  }

  // config.json as the owner wrote it, or why it cannot be read.
  writtenConfig(): WrittenConfig {
    return this.options.config.written();
  }

  // One setting written to config.json (undefined: back to its default),
  // the rest of the file as it was. Throws when the file cannot be read.
  setSetting(path: readonly string[], value: unknown): RikerConfig {
    return this.cannot(
      "a setting",
      "it is in config.json: change it back in Settings",
      () => this.options.config.set(path, value),
    );
  }

  // A noise pattern triage reads on the next message.
  addNoise(rule: NoiseRule): void {
    this.cannot("noise", "it is a filter in config.json: remove it there", () =>
      this.options.config.set(
        ["triage", "noise"],
        [...this.options.config.get().triage.noise, rule],
      ),
    );
  }

  // A noise filter made from an Inbox message: saved for the next message,
  // and this one filed as FYI under it. A pattern that does not compile is
  // answered now, not skipped at triage time.
  noiseFromMessage(messageId: number, rule: NoiseRule): string | null {
    if (!rule.reason.trim()) {
      return "a noise filter needs a reason";
    }
    if (!rule.author && !rule.title && !rule.body && !rule.githubReason) {
      return "a noise filter needs a pattern";
    }
    for (const field of ["author", "title", "body"] as const) {
      const pattern = rule[field];
      if (pattern === undefined) {
        continue;
      }
      try {
        new RegExp(pattern, "i");
      } catch {
        return `${field} is not a regex: ${pattern}`;
      }
    }
    this.addNoise(rule);
    const m = this.store.getMessage(messageId);
    if (m && m.task_id === null) {
      this.store.fileMessage(m.id, Verdict.fyi, rule.reason, null);
      this.store.markMessageRead(m.id);
    }
    return null;
  }

  // ── tasks ─────────────────────────────────────────────────────────────

  newTask(
    title: string,
    kind: Kind,
    summary = "",
    place: Pick<NewTask, "projectId" | "repo" | "fromTaskId"> = {},
  ): TaskRow {
    return this.undos.track(() => {
      const task = this.store.createTask({
        title,
        kind,
        summary,
        channel: "owner",
        ...place,
      });
      if (kind === Kind.coding) {
        holdForStart(this.store, task.id);
      }
      return this.store.getTask(task.id) ?? task;
    }, madeTask);
  }

  // A task for one of the owner's open PRs (the rail's PR lens): coding,
  // working on the PR, on its repo and head branch, under the repo's one
  // project when it has exactly one. Not started. The open task that has
  // the PR already, when one does.
  taskForPr(pr: MyPr): TaskRow {
    const had = this.store.openTaskWith(pr.key);
    if (had) {
      return had;
    }
    return this.undos.track(() => {
      const owners = this.store
        .listProjects()
        .filter((p) => !p.solo && projectRepos(p).includes(pr.repo));
      const task = this.store.createTask({
        title: pr.title,
        kind: Kind.coding,
        summary: `Follow up on my open PR ${pr.repo}#${pr.number}: ${pr.title}\n${pr.url}`,
        channel: "owner",
        url: pr.url,
        repo: pr.repo,
        branch: pr.branch,
        projectId: owners.length === 1 ? owners[0]!.id : null,
        triageReason: "you made it from your open PR",
      });
      holdForStart(this.store, task.id);
      return this.store.getTask(task.id) ?? task;
    }, madeTask);
  }

  // A Code Review task on a PR (a PR row's `t,c`, the `review` move), made
  // from the task the PR was under, which stays as it was. The open review
  // of that PR when there is one.
  reviewFromPr(
    urlOrKey: string,
    fromTaskId?: number | null,
    by = "you",
  ): ReviewFromPr {
    const from = fromTaskId ? this.store.getTask(fromTaskId) : null;
    return this.undos.track(
      () => {
        const r = reviewFromPr(this.store, urlOrKey, from);
        if (!("task" in r) || !r.made) {
          return r;
        }
        const ref = taskRef(r.task.id);
        const pr = r.task.title.replace(/^Review /, "");
        this.store.batch(() => {
          this.store.addTurn({
            taskId: r.task.id,
            role: TurnRole.trigger,
            body: [
              from ? `Made from ${taskRef(from.id)} by ${by}` : `Made by ${by}`,
              r.own
                ? "Your own PR: the review reads it, the task that works on it keeps it, and your notes go there."
                : "",
            ]
              .filter(Boolean)
              .join(". "),
          });
          if (from) {
            this.store.addTurn({
              taskId: from.id,
              role: TurnRole.trigger,
              body: `${by} made ${ref} to review ${pr}`,
            });
          }
          const offer = guideOffer(this.store, this.config(), r.task);
          if (offer) {
            this.store.addTurn({
              taskId: r.task.id,
              role: TurnRole.trigger,
              body: offer,
            });
          }
        });
        return r;
      },
      (r) => ("task" in r && r.made ? madeTask(r.task) : null),
    );
  }

  // The brief is what the agent starts from. Once it has started, a new
  // brief would say something the agent never read: tell it instead.
  briefEditable(taskId: number): boolean {
    return briefEditable(this.store, taskId);
  }

  // `force`: its own chat agent, on the owner's word, after it started. A
  // task with a step brief has its file rewritten instead, at any time
  // (writeStepBrief); `own` says its own agent wrote it.
  editBrief(
    taskId: number,
    text: string,
    opts: { force?: boolean; by?: string; own?: boolean } = {},
  ): boolean {
    const task = this.store.getTask(taskId);
    if (task && stepBrief(this.store, task)) {
      return this.writeStepBrief(task, text, opts.by ?? "you", opts.own);
    }
    if (!text.trim() || (!opts.force && !this.briefEditable(taskId))) {
      return false;
    }
    this.onTask("brief", taskId, () =>
      this.store.updateTask(taskId, { summary: text.trim() }),
    );
    return true;
  }

  // A planned task's brief: its step's file (core/plan.ts), or null.
  stepBrief(taskId: number): { file: string; text: string } | null {
    const task = this.store.getTask(taskId);
    return task ? stepBrief(this.store, task) : null;
  }

  // A step's brief rewritten. Its own agent's rewrite wakes the manager to
  // read it against the plan; anyone else's, once the agent has started,
  // reaches the agent: a note holding the new text, and a line typed into
  // its session when it runs, so it steers now.
  private writeStepBrief(
    task: TaskRow,
    text: string,
    by: string,
    own = false,
  ): boolean {
    const project = task.project_id
      ? this.store.getProject(task.project_id)
      : null;
    const had = stepBrief(this.store, task);
    if (!project || !had || !text.trim()) {
      return false;
    }
    if (had.text === text.trim()) {
      return true;
    }
    const ref = taskRef(task.id);
    return this.cannot(
      "brief",
      "a step's brief is a file with no history",
      () => {
        writeStepFile(this.store, project, task.id, text);
        this.store.addTurn({
          taskId: task.id,
          role: TurnRole.trigger,
          body: `${by} rewrote its step's brief (${had.file})`,
        });
        const manager = this.store.managerOf(project.id);
        if (own) {
          if (manager?.status === TaskStatus.open) {
            queueWakes(
              this.store,
              new Map([
                [manager.id, [`${ref}'s agent rewrote its step's brief`]],
              ]),
              Date.now(),
            );
          }
          return true;
        }
        if (!this.store.latestSession(task.id)) {
          return true;
        }
        const note = this.leaveNote(
          task.id,
          `Your step's brief (${had.file}) was rewritten by ${by}. It now reads:\n\n${text.trim()}`,
          by,
          null,
        );
        if (
          task.status === TaskStatus.open &&
          this.drivers.for(task).isLive(task)
        ) {
          this.fork(
            "brief rewrite",
            this.say(
              task.id,
              `${by} rewrote your step's brief (${had.file}; note ${noteRef(note.id)} holds it). Read it again and steer by it from here:\n\n${text.trim()}`,
              by,
            ),
          );
        }
        return true;
      },
    );
  }

  // ── the task's agent ──────────────────────────────────────────────────

  // Typing always continues: same agent, same conversation, whether it is
  // working, finished or stopped. A closed task's chat reopens it. The line
  // is recorded as pending until the agent has it; a coding claude that is
  // not running hears it at its next start. True when the agent has it now.
  // `author` says where the line came from: a plugin's remote says
  // heardVia(place).
  say(
    taskId: number,
    text: string,
    author = "you",
  ): Effect.Effect<boolean, MuxError> {
    return Effect.suspend(() => this.sayNow(taskId, text, author));
  }

  private sayNow(
    taskId: number,
    text: string,
    author: string,
  ): Effect.Effect<boolean, MuxError> {
    const task = this.store.getTask(taskId);
    if (!task || !text.trim()) {
      return Effect.succeed(false);
    }
    // A SYSTEM task has no agent: what you type is notes on its proposal.
    if (task.kind === Kind.system) {
      this.fork("redraft docs", this.redraftDocs(taskId, text));
      return Effect.succeed(true);
    }
    this.store.batch(() => {
      if (task.status !== TaskStatus.open) {
        this.store.reopen(taskId);
      }
      this.store.addTurn({
        taskId,
        role: TurnRole.you,
        author,
        body: text.trim(),
        pending: true,
      });
      this.store.updateTask(taskId, { unread_result: 0 });
    });
    return this.drivers.for(task).deliver(task);
  }

  // Start, or continue, the task's agent. What a coding start still needs
  // comes back as `needs`; the caller asks the owner and calls again.
  startAgent(
    taskId: number,
    opts: StartOptions = {},
  ): Effect.Effect<StartResult, StartError> {
    return Effect.suspend(() => this.startNow(taskId, opts));
  }

  private startNow(
    taskId: number,
    opts: StartOptions,
  ): Effect.Effect<StartResult, StartError> {
    const task = this.store.getTask(taskId);
    if (!task) {
      return Effect.succeed({ type: "failed", error: `no task ${taskId}` });
    }
    if (task.kind === Kind.system && !inTmux(this.store, task)) {
      return Effect.succeed({
        type: "failed",
        error: "a System task has no agent: accept or reject it",
      });
    }
    const review = opts.review ?? this.reviewStart(task);
    const by = startedBy(opts.by ?? this.undos.by());
    const withReview = { ...opts, by, ...(review ? { review } : {}) };
    const driver = this.drivers.for(task);
    // A live agent only hears the note: nothing started.
    const start = Effect.suspend(() => {
      const live = driver.isLive(task);
      return driver.start(task, withReview).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (result.type === "started" && !live) {
              this.store.addTaskEvent(taskId, TaskEventKind.started, by);
            }
            // Its start by itself failed before: started now, it is no
            // longer skipped.
            if (result.type === "started" && by !== "auto") {
              clearAutoFailed(this.store, taskId);
            }
          }),
        ),
      );
    });
    return this.startOnce(
      taskId,
      this.undos.trackEffect(start, (r) =>
        r.type === "started" || r.type === "queued"
          ? {
              type: "cannot",
              what: `start ${taskRef(taskId)}`,
              why: "it started an agent",
            }
          : null,
      ),
    );
  }

  // Tasks whose start is in flight, in this process only: the TUI, the
  // moves and the timers all start through this desk, and a start never
  // outlives it. Each entry is its own start's, so a late answer from one
  // the hold let go never clears a newer one.
  private starting = new Map<
    number,
    { token: symbol; done: Promise<StartResult> }
  >();
  private startingListeners = new Set<(ids: ReadonlySet<number>) => void>();
  // How long a start may hold its task before the hold lets go: a start
  // stuck in tmux or wt must not refuse s until Riker restarts. Tests
  // shorten it.
  startHoldMs = START_HOLD_MS;

  isStarting(taskId: number): boolean {
    return this.starting.has(taskId);
  }

  onStarting(listener: (ids: ReadonlySet<number>) => void): () => void {
    this.startingListeners.add(listener);
    return () => this.startingListeners.delete(listener);
  }

  // Every start of a task's agent goes through here. A start can take
  // seconds (a worktree, a window, claude's launch) with nothing to show
  // yet; a second one in that gap would launch another agent, so it
  // answers `starting` until the first answers, whatever it answers.
  private startOnce<E>(
    taskId: number,
    run: Effect.Effect<StartResult, E>,
  ): Effect.Effect<StartResult, E> {
    return Effect.suspend(() => this.startHeld(taskId, run));
  }

  private startHeld<E>(
    taskId: number,
    run: Effect.Effect<StartResult, E>,
  ): Effect.Effect<StartResult, E> {
    if (this.starting.has(taskId)) {
      return Effect.succeed({ type: "starting" });
    }
    const token = Symbol(String(taskId));
    let release!: (r: StartResult) => void;
    const done = new Promise<StartResult>((r) => (release = r));
    let result: StartResult = { type: "failed", error: "start threw" };
    const clear = () => {
      if (this.starting.get(taskId)?.token === token) {
        this.starting.delete(taskId);
        this.startingChanged();
      }
    };
    this.starting.set(taskId, { token, done });
    this.startingChanged();
    const cancelHold = this.runner.after(this.startHoldMs, () => {
      if (this.starting.get(taskId)?.token === token) {
        log.warn("start hold let go", {
          task: taskId,
          ms: this.startHoldMs,
        });
        clear();
      }
    });
    return run.pipe(
      Effect.tap((r) =>
        Effect.sync(() => {
          result = r;
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          cancelHold();
          clear();
          release(result);
        }),
      ),
    );
  }

  // A listener's error is logged, never thrown: it must not keep a task
  // held, nor replace what its start answered.
  private startingChanged(): void {
    const ids: ReadonlySet<number> = new Set(this.starting.keys());
    for (const listener of this.startingListeners) {
      try {
        listener(ids);
      } catch (err) {
        log.warn("starting listener failed", { err: errorMessage(err) });
      }
    }
  }

  // The owner's Stop: stopped, and Start resumes it.
  stopAgent(taskId: number): Effect.Effect<void, MuxError> {
    return Effect.suspend(() => {
      const task = this.store.getTask(taskId);
      return task
        ? this.cannotEffect(
            `stop ${taskRef(taskId)}`,
            "it stopped an agent: s starts it again",
            this.drivers.for(task).stop(task),
          )
        : Effect.void;
    });
  }

  // What is not merged yet, for the owner's yes before done.
  unmergedWork(taskId: number): Effect.Effect<NotMerged | null, MuxError> {
    return this.reach(Door.mux)(async () => {
      const task = this.store.getTask(taskId);
      return task
        ? unmergedWork(this.store, this.options.seams, this.config(), task)
        : null;
    });
  }

  // Mark done: the task closes first, then its agent's leavings go (a
  // coding task's window and worktree). Undone, it is open again; a project
  // it archived is not brought back, so that one cannot be undone.
  close(taskId: number): Effect.Effect<CloseResult, MuxError> {
    return Effect.suspend(() => this.closeNow(taskId));
  }

  private closeNow(taskId: number): Effect.Effect<CloseResult, MuxError> {
    const task = this.store.getTask(taskId);
    if (!task) {
      return Effect.succeed({ warnings: [], archived: false });
    }
    const day = localDay(new Date());
    const before = snapshot(this.store, taskId, day);
    return this.undos.trackEffect(
      Effect.suspend(() => {
        taskClosed(this.store, taskId, this.undos.by());
        return this.drivers.for(task).close(task);
      }),
      (r) =>
        r.archived
          ? {
              type: "cannot",
              what: `done ${taskRef(taskId)}`,
              why: "it archived its project",
            }
          : taskDraft(this.store, "done", taskId, day, before),
    );
  }

  // Whether an agent is at work on it now.
  isLive(task: TaskRow): boolean {
    return this.drivers.for(task).isLive(task);
  }

  // A task action (core/task-actions.ts): started now, its answer a turn on
  // the task. Nothing to undo: an action reads, and its turn stays.
  // `whole`: the guide on a PR asked of the owner reviews all of it, not
  // only what changed since their last review.
  runAction(
    taskId: number,
    name: string,
    opts: { whole?: boolean } = {},
    entry?: ActionRunEntry,
  ):
    | { error: string }
    | { title: string; turnId?: number; done: Promise<ActionResult> } {
    const task = this.store.getTask(taskId);
    if (!task) {
      return { error: `no task ${taskRef(taskId)}` };
    }
    const config = this.config();
    const spec = actionNamed(config, name);
    if (!spec) {
      const names = registeredActions(config).map((a) => a.name);
      return {
        error: `no action ${name}: there are ${names.join(", ") || "none"}`,
      };
    }
    const why = whyNot(this.store, spec, task);
    if (why) {
      return { error: why };
    }
    return this.startAction(config, task, spec, undefined, opts.whole, entry);
  }

  // The owner's run of an action, setup and all: its worktree made
  // (prepareAction), then the run (runAction), both under one entry that
  // cancelAction aborts. A cancel at any point takes the setup back: the
  // action's turn goes, and a worktree made for it is removed. `needs`
  // stops with nothing made; the caller asks and calls again.
  launchAction(
    taskId: number,
    name: string,
    opts: { whole?: boolean } = {},
  ): Effect.Effect<
    | { type: "needs"; need: PathNeed }
    | { type: "failed"; error: string }
    | { type: "cancelled"; text: string }
    | {
        type: "started";
        title: string;
        turnId?: number;
        done: Promise<ActionResult>;
      },
    MuxError
  > {
    return this.reach(Door.mux)(async () => {
      const entry = beginRun(taskId, name);
      if (!entry) {
        return { type: "failed", error: `${name} is already running here` };
      }
      const title = actionNamed(this.config(), name)?.title ?? name;
      const cancelled = async () => {
        await this.undoSetup(entry);
        endRun(entry);
        return { type: "cancelled" as const, text: `${title}: cancelled` };
      };
      let ready: Effect.Success<ReturnType<Desk["prepareAction"]>>;
      try {
        ready = await this.run(this.prepareAction(taskId, name, entry));
      } catch (err) {
        endRun(entry);
        throw err;
      }
      if (entry.abort.signal.aborted) {
        return cancelled();
      }
      if (ready.type !== "ready") {
        endRun(entry);
        return ready;
      }
      const started = this.runAction(taskId, name, opts, entry);
      if ("error" in started) {
        endRun(entry);
        return { type: "failed", error: started.error };
      }
      const done = started.done
        .then(async (r) => {
          if (r.cancelled) {
            await this.undoSetup(entry);
          }
          return r;
        })
        .finally(() => endRun(entry));
      return { type: "started", ...started, done };
    });
  }

  // Cancels the actions running on a task, in setup or at their model
  // calls; each takes its own setup back as it unwinds. Says what it did.
  // Nothing to undo: what it cancels is taken back.
  cancelAction(taskId: number): { ok: boolean; text: string } {
    const ref = taskRef(taskId);
    const stopped = cancelRuns(taskId);
    if (stopped.length === 0) {
      return { ok: false, text: `${ref}: no action is setting up` };
    }
    return { ok: true, text: `${ref}: cancelling ${stopped.join(", ")}...` };
  }

  // The actions running on a task now (a setup or its run).
  actionsRunning(taskId: number): string[] {
    return runningOn(taskId).map((r) => r.name);
  }

  onActionRuns(listener: (taskIds: ReadonlySet<number>) => void): () => void {
    return onRunsChange(listener);
  }

  // What a cancelled setup made, taken back.
  private async undoSetup(entry: ActionRunEntry): Promise<void> {
    if (!entry.checkout) {
      return;
    }
    const kept = await projects.undoCheckout(
      this.store,
      this.options.seams,
      this.config(),
      entry.taskId,
      entry.checkout,
    );
    if (kept) {
      this.store.addTurn({
        taskId: entry.taskId,
        role: TurnRole.trigger,
        body: `The ${entry.name} action was cancelled; its worktree ${entry.checkout.path} was kept: ${kept}`,
      });
    }
  }

  // What an action offered on a task still needs before runAction: its
  // worktree, made on the task's branch with no agent started (a review that
  // just arrived has none). `needs` asks the owner where the repo is checked
  // out, as Start does; the caller asks and calls again. Never run by itself:
  // the owner's key, the picker or a move asks for it.
  prepareAction(
    taskId: number,
    name: string,
    // The owner's run this setup is for: what it makes is kept there, for a
    // cancel to take back.
    entry?: ActionRunEntry,
  ): Effect.Effect<
    | { type: "ready" }
    | { type: "needs"; need: PathNeed }
    | { type: "failed"; error: string },
    MuxError
  > {
    return this.reach(Door.mux)(async () => {
      const task = this.store.getTask(taskId);
      if (!task) {
        return { type: "failed", error: `no task ${taskRef(taskId)}` };
      }
      const spec = actionNamed(this.config(), name);
      if (!spec) {
        return { type: "failed", error: `no action ${name}` };
      }
      const why = whyNotOffered(this.store, spec, task);
      if (why) {
        return { type: "failed", error: why };
      }
      if (!makesCheckout(spec, task)) {
        return { type: "ready" };
      }
      const made = await this.cannotAsync(
        `checkout ${taskRef(taskId)}`,
        "it made a worktree",
        () =>
          projects.ensureCheckout(
            this.store,
            this.options.seams,
            this.config(),
            taskId,
          ),
      );
      if (made.type === "needs-path") {
        return { type: "needs", need: made.need };
      }
      if (made.type === "failed") {
        return made;
      }
      if (entry && made.made) {
        entry.checkout = made.made;
      }
      return { type: "ready" };
    });
  }

  // The task's last guide, reopened in Plannotator with its findings and no
  // model run (@riker/code-review-plannotator). Nothing to undo: it opens a
  // review.
  hasGuideReview(taskId: number): boolean {
    const task = this.store.getTask(taskId);
    return !!task && hasGuideReview(task);
  }

  // A PR someone asked the owner to review (triage marked it), not their own.
  askedReview(taskId: number): boolean {
    const task = this.store.getTask(taskId);
    return !!task && reviewedPr(this.store, task) !== null;
  }

  guideReview(
    taskId: number,
  ): Effect.Effect<ActionResult | { error: string }, MuxError | ProcError> {
    return this.reach(
      Door.mux,
      Door.proc,
    )(async () => {
      const task = this.store.getTask(taskId);
      if (!task) {
        return { error: `no task ${taskRef(taskId)}` };
      }
      return guideReview(this.store, task, this.prHead(task));
    });
  }

  // Where the task's PR head is read before a guide reads its worktree:
  // none without a PR or a source that can tell (the sim).
  private prHead(task: TaskRow): HeadInput | undefined {
    const pr = taskPr(this.store, task);
    const source = this.options.reviews;
    if (!pr || !source?.head) {
      return undefined;
    }
    const head = source.head.bind(source);
    return {
      pr,
      source: { head },
      rewrite: reviewedPr(this.store, task)?.url === pr.url,
    };
  }

  // An agent started on a PR asked of the owner reviews the PR as pushed:
  // its worktree (made by wt from refs that may be old) is brought to the
  // head first, with the base fetched.
  private reviewStart(task: TaskRow): ReviewStart | undefined {
    const head =
      reviewedPr(this.store, task) || selfReviewedPr(this.store, task)
        ? this.prHead(task)
        : undefined;
    return head ? { head, base: actionBase(this.store, task) } : undefined;
  }

  // A guide's review closed (`output` is what plannotator printed). A
  // review posted to GitHub as Approve or Comment is the end of an
  // asked-for review: the task closes. Posted as Request Changes, the
  // author answers next: the task stays open, its agent too, waiting on
  // them (core/review-wait.ts). A bare Approve of your own work sends
  // nothing, and says so on the task. Notes go to the agent; one whose
  // session ended is resumed with them, since sending them is the owner's
  // word to go on. Returns a line for the toast.
  finishReview(
    taskId: number,
    posts: "github" | undefined,
    output: string,
  ): Effect.Effect<
    { text: string; failed?: boolean } | null,
    MuxError | ProcError
  > {
    return this.reach(
      Door.mux,
      Door.proc,
    )(async () => {
      const task = this.store.getTask(taskId);
      if (!task) {
        return null;
      }
      if (selfReviewedPr(this.store, task)) {
        return this.finishSelfReview(task, output);
      }
      const ref = taskRef(taskId);
      const { end, notes, status } = reviewExit(posts, output);
      const pr = reviewedPr(this.store, task);
      if (end === ReviewEnd.changes && pr) {
        const who = awaitAuthor(this.store, task, pr);
        this.store.addTurn({
          taskId,
          role: TurnRole.trigger,
          body: `${status}. Waiting on ${who}: a push, a reply or a review asked again wakes the agent to continue the review.`,
        });
        return { text: `${ref}: ${status}; waiting on ${who}` };
      }
      if (end === ReviewEnd.posted || end === ReviewEnd.changes) {
        stopAwaiting(this.store, taskId);
        const closed = await this.run(this.close(taskId));
        const warn = closed.warnings.length
          ? ` (${closed.warnings.join("; ")})`
          : "";
        return { text: `${ref}: ${status}; closed${warn}` };
      }
      if (end === ReviewEnd.approved) {
        this.store.addTurn({ taskId, role: TurnRole.trigger, body: status! });
        return { text: `${ref}: ${status}` };
      }
      if (!notes) {
        return status ? { text: `${ref}: ${status}` } : null;
      }
      return this.sendNotes(taskId, notes);
    });
  }

  // A review of the owner's own PR ended: its notes go to the task that
  // works on the PR (resumed as any notes are), and the review, having
  // nothing left to do, closes. Closed with nothing, it stays open.
  private async finishSelfReview(
    review: TaskRow,
    output: string,
  ): Promise<{ text: string; failed?: boolean } | null> {
    const ref = taskRef(review.id);
    const { end, notes, status } = reviewExit(undefined, output);
    if (!notes && end !== ReviewEnd.approved) {
      return status ? { text: `${ref}: ${status}` } : null;
    }
    const target = notes ? selfReviewTarget(this.store, review) : null;
    if (notes && !target) {
      this.store.addTurn({
        taskId: review.id,
        role: TurnRole.trigger,
        body: `No open task works on this PR, so your notes stay here:\n\n${notes}`,
      });
      return {
        text: `${ref}: no task works on the PR; your notes are on ${ref}`,
        failed: true,
      };
    }
    const sent = target ? await this.sendNotes(target.id, notes!) : null;
    const closed = await this.run(this.close(review.id));
    const warn = closed.warnings.length
      ? ` (${closed.warnings.join("; ")})`
      : "";
    return {
      text: `${sent?.text ?? `${ref}: ${status}`}; ${ref} closed${warn}`,
      ...(sent?.failed ? { failed: true } : {}),
    };
  }

  // Review notes to a task's agent.
  private async sendNotes(
    taskId: number,
    notes: string,
  ): Promise<{ text: string; failed?: boolean }> {
    const ref = taskRef(taskId);
    const heard = await this.run(
      this.say(
        taskId,
        `My notes from the guided review in Plannotator (with the review findings riker posted there that I kept):\n\n${notes}`,
      ),
    );
    if (heard) {
      return { text: `Your review notes went to ${ref}'s agent` };
    }
    return this.resumeWith(taskId, "your review notes");
  }

  // What waits on the task for its agent, which is not live: it is resumed
  // (or started) with it, since sending it is the owner's word to go on.
  private async resumeWith(
    taskId: number,
    what: string,
  ): Promise<{ text: string; failed?: boolean }> {
    const ref = taskRef(taskId);
    const started = await this.run(this.startAgent(taskId));
    if (started.type === "started" || started.type === "queued") {
      return { text: `${ref}'s agent resumed with ${what}` };
    }
    if (started.type === "needs") {
      return {
        text: `${ref} holds ${what}: start its agent to hand it over`,
      };
    }
    if (started.type === "starting") {
      return {
        text: `${ref} holds ${what}; its agent was already starting`,
      };
    }
    return {
      text: `${ref} holds ${what}, but its agent did not start: ${started.error}`,
      failed: true,
    };
  }

  // A review task's agent ran Plannotator on the PR itself and it closed;
  // `output` is what `plannotator review --json` printed. The owner's Post
  // to GitHub is read as from the guide's review: Approve or Comment ends
  // the task, Request Changes leaves it and its agent waiting on the
  // author. Anything else already reached the agent, which ran it, so
  // nothing is handed on.
  agentReviewClosed(
    taskId: number,
    output: string,
  ): Effect.Effect<{ text: string; failed?: boolean }, MuxError | ProcError> {
    return this.reach(
      Door.mux,
      Door.proc,
    )(async () => {
      const ref = taskRef(taskId);
      const task = this.store.getTask(taskId);
      if (task && selfReviewedPr(this.store, task)) {
        const said = await this.finishSelfReview(task, output);
        return said ?? { text: `${ref}: closed with nothing; it stays open` };
      }
      if (!task || !reviewedPr(this.store, task)) {
        return {
          text: `${ref} reviews no pull request asked of you`,
          failed: true,
        };
      }
      const end = reviewExit("github", output).end;
      if (end === ReviewEnd.changes) {
        const said = await this.run(
          this.finishReview(taskId, "github", output),
        );
        const waiting = awaitsAuthor(this.store, taskId);
        return waiting
          ? {
              text: `${said?.text ?? ref}. The task stays open, and so do you: you hear when ${waiting.author} pushes, replies or asks for a review again, and then continue the review from there.`,
            }
          : (said ?? { text: `${ref}: closed` });
      }
      if (end === ReviewEnd.posted) {
        const said = await this.run(
          this.finishReview(taskId, "github", output),
        );
        return said ?? { text: `${ref}: closed` };
      }
      return {
        text: `${ref}: nothing was posted to GitHub; the task stays open`,
      };
    });
  }

  private startAction(
    config: RikerConfig,
    task: TaskRow,
    spec: ActionSpec,
    event?: ActionEvent,
    whole = false,
    entry?: ActionRunEntry,
  ):
    | { error: string }
    | { title: string; turnId?: number; done: Promise<ActionResult> } {
    if (spec.via === ActionVia.agent) {
      const text = invocation(this.store, spec, task);
      return {
        title: spec.title,
        done: this.run(this.say(task.id, text)).then((ok) => ({
          ok,
          text: ok
            ? `${spec.title}: told the agent`
            : `${spec.name}: the agent did not get it`,
        })),
      };
    }
    const pr = reviewedPr(this.store, task);
    const run = startAction(
      this.store,
      this.options.seams,
      config,
      task,
      spec,
      event,
      pr && this.options.reviews
        ? { pr, source: this.options.reviews, whole }
        : undefined,
      this.prHead(task),
      entry,
    );
    if ("error" in run) {
      return run;
    }
    return { title: spec.title, turnId: run.turnId, done: run.done };
  }

  // Actions an event runs by itself (their `on` triggers): each once per task,
  // action and event (a run the spend cap or an error kept from starting is not
  // counted), one at a time behind each other. What it opens for the owner (the
  // guide's review) waits for them to open it. Returns the names queued.
  private autoRuns: Promise<void> = Promise.resolve();

  fireActions(
    event: ActionEvent,
    taskId: number,
    message?: MessageRow | null,
  ): string[] {
    const task = this.store.getTask(taskId);
    if (!task || task.kind === Kind.home) {
      return [];
    }
    const queued: string[] = [];
    for (const spec of triggeredBy(
      this.store,
      this.config(),
      event,
      task,
      message,
    )) {
      if (!this.store.claimActionRun(taskId, spec.name, event)) {
        continue;
      }
      queued.push(spec.name);
      this.autoRuns = this.autoRuns
        .then(async () => {
          const config = this.config();
          const fresh = this.store.getTask(taskId);
          if (!fresh) {
            return;
          }
          // A run that never started is not kept as run: the next such
          // event tries again.
          if (capReached(this.store, config)) {
            this.store.releaseActionRun(taskId, spec.name, event);
            log.info("auto action skipped: spend cap", {
              task: taskId,
              action: spec.name,
              event,
            });
            return;
          }
          const started = this.startAction(config, fresh, spec, event);
          if ("error" in started) {
            this.store.releaseActionRun(taskId, spec.name, event);
            log.warn("auto action not started", {
              task: taskId,
              action: spec.name,
              event,
              error: started.error,
            });
            return;
          }
          await started.done;
        })
        .catch((err: unknown) =>
          log.error("auto action failed", {
            task: taskId,
            action: spec.name,
            err,
          }),
        );
    }
    return queued;
  }

  // Waits for the auto actions queued so far (tests, shutdown).
  actionsSettled(): Promise<void> {
    return this.autoRuns;
  }

  // What a triage outcome sets off: its effects, and the actions it
  // triggers. Not for the owner's own message on a thread.
  afterTriage(outcome: TriageOutcome, message: MessageRow | null): void {
    this.runEffects(outcome.effects);
    // Your own line and a timer are not something that came in.
    if (
      outcome.taskId === null ||
      outcome.verdict === "own" ||
      outcome.verdict === "timer"
    ) {
      return;
    }
    this.fireActions(ActionEvent.triaged, outcome.taskId, message);
  }

  // A review on the task's PR (its row's key) or a comment there (an Inbox
  // message), to the agent of the task that works on the PR, resumed when it
  // is not running. One already sent comes back as `sent` unless `again`.
  sendFeedback(
    from: { review: string } | { message: number },
    again = false,
  ): Effect.Effect<FeedbackSent, MuxError | ProcError> {
    return this.reach(
      Door.mux,
      Door.proc,
    )(async () => {
      const review =
        "review" in from ? this.store.reviewNode(from.review) : null;
      const message =
        "message" in from ? this.store.getMessage(from.message) : null;
      const item = review
        ? reviewItem(review)
        : message
          ? messageItem(this.store, message)
          : null;
      const prKey = review?.pr_key ?? message?.subject_key;
      const task = prKey ? workerOn(this.store, prKey) : null;
      if (!item || !task) {
        return { text: "No open task works on this PR", failed: true };
      }
      const before = again ? null : sentBefore(this.store, item.key);
      if (before) {
        return { sent: before };
      }
      const what = item.what;
      return this.cannotAsync("send feedback", "the agent has it", async () => {
        const turn = this.handFeedback(task, [item], SendBy.owner);
        this.store.setPending([turn], true);
        if (await this.run(this.drivers.for(task).deliver(task))) {
          return { text: `Sent ${what} to ${taskRef(task.id)}'s agent` };
        }
        return this.resumeWith(task.id, what);
      });
    });
  }

  // Reviews and comments that came in on a task's PR, forwarded by Riker
  // itself (core/review-forward.ts): its agent hears of them as it hears a
  // timer, resumed when it stopped.
  forwardFeedback(taskId: number, items: FeedbackItem[]): void {
    const task = this.store.getTask(taskId);
    if (!task) {
      return;
    }
    const turn = this.handFeedback(task, items, SendBy.auto);
    this.wakeWithLine(task, turn, "feedback came in on its PR");
  }

  // Each item kept as sent, and the line about them on the task, in one
  // write: neither is ever there without the other.
  private handFeedback(
    task: TaskRow,
    items: FeedbackItem[],
    by: SendBy,
  ): number {
    return this.store.batch(() => {
      for (const item of items) {
        this.store.putSend(task.id, item, by, this.now().toISOString());
      }
      return this.store.addTurn({
        taskId: task.id,
        role: TurnRole.trigger,
        body: feedbackLine(items, by),
      }).id;
    });
  }

  // One line into the agent's window pointing it at its feedback.
  nudge(taskId: number): Effect.Effect<boolean, MuxError> {
    return this.reach(Door.mux)(async () => {
      return projects.nudge(
        this.options.seams,
        taskId,
        nudgeText(this.store, taskId),
      );
    });
  }

  // A shell or nvim beside the task's agent (core/side-pane.ts).
  openSide(
    taskId: number,
    program: SideProgram,
  ): Effect.Effect<SideOpen, MuxError> {
    return this.reach(Door.mux)(async () =>
      openSidePane(this.store, this.options.seams, taskId, program),
    );
  }

  // ── projects ──────────────────────────────────────────────────────────

  createProject(name: string, repo?: string | null) {
    return this.reach(Door.mux)(async () => {
      return this.cannotAsync(`project_new ${name}`, "it made a project", () =>
        projects.createProject(this.store, this.options.seams, this.config(), {
          name,
          repo,
        }),
      );
    });
  }

  adoptableSessions() {
    return this.reach(Door.mux)(async () => {
      return projects.adoptableSessions(this.options.seams);
    });
  }

  adoptSession(sessionId: string) {
    return this.reach(Door.mux)(async () => {
      return this.cannotAsync("adopt", "it adopted a tmux session", () =>
        projects.adoptSession(this.store, this.options.seams, sessionId),
      );
    });
  }

  // A project's new name: its tmux session and journal folder follow, and
  // the agents running in it keep running.
  renameProject(projectId: number, name: string) {
    return this.reach(Door.mux)(async () => {
      const before = this.store.getProject(projectId);
      return this.cannotAsync(
        `project_rename ${before?.name ?? projectId}`,
        "it renamed a project: rename it back",
        async () => {
          const project = await projects.renameProject(
            this.store,
            this.options.seams,
            projectId,
            name,
          );
          const dir = before
            ? renameProjectDir(this.store, before, project.name)
            : null;
          return { project, from: before?.name ?? null, dir };
        },
      );
    });
  }

  archiveProject(projectId: number) {
    return this.reach(Door.mux)(async () => {
      const name = this.store.getProject(projectId)?.name ?? String(projectId);
      return this.cannotAsync(
        `project_archive ${name}`,
        "it archived a project",
        () =>
          projects.archiveProject(this.store, this.options.seams, projectId),
      );
    });
  }

  // Claudes started outside Riker, and making one a task in a project.
  strays(): Effect.Effect<Stray[], MuxError | ProcError> {
    return this.reach(
      Door.mux,
      Door.proc,
    )(async () => {
      // The fixture day never reads your real claudes.
      return this.offline ? [] : findStrays(this.store, this.options.seams);
    });
  }

  adoptStray(
    stray: Stray,
    projectId: number,
  ): Effect.Effect<TaskRow, MuxError | ProcError> {
    return this.reach(
      Door.mux,
      Door.proc,
    )(async () => {
      const project = this.store.getProject(projectId);
      if (!project) {
        throw new Error(`no project ${projectId}`);
      }
      return this.cannotAsync("adopt", "it adopted a claude", () =>
        adoptStray(
          this.store,
          this.options.seams,
          this.config(),
          stray,
          project,
        ),
      );
    });
  }

  // The project's file as the owner edits it, and what writing it back did.
  projectDoc(projectId: number): string | null {
    const project = this.store.getProject(projectId);
    return project
      ? renderProjectDoc(this.store, this.options.seams, project, this.config())
      : null;
  }

  // A new # heading renames the project, after the rest is written.
  editProject(
    projectId: number,
    text: string,
  ): Effect.Effect<string, MuxError> {
    return this.reach(Door.mux)(async () => {
      const had = this.store.getProject(projectId)?.name ?? null;
      const said = applyProjectDoc(
        this.store,
        this.options.seams,
        this.options.config,
        projectId,
        text,
        "you",
      );
      const name = parseProjectDoc(text).name;
      if (had === null || name === null || name === had) {
        return said;
      }
      const { project } = await this.run(this.renameProject(projectId, name));
      const renamed = `${had} is now ${project.name}`;
      return said ? `${renamed}; ${said.slice(had.length + 2)}` : renamed;
    });
  }

  setTaskRepo(taskId: number, repo: string) {
    repos.setTaskRepo(this.store, taskId, repo);
  }

  clearTaskRepo(taskId: number) {
    repos.clearTaskRepo(this.store, taskId);
  }

  // ── repos and their checkouts ─────────────────────────────────────────

  repoReport(fresh = false) {
    return this.reach(Door.mux)(async () => {
      return repos.repoReport(
        this.store,
        this.options.seams,
        this.config(),
        fresh,
      );
    });
  }

  // Where a repo is checked out, so a start that asked for it can run.
  mapRepo(repo: string, path: string) {
    repos.mapRepo(
      this.store,
      this.options.seams,
      this.options.config,
      repo,
      path,
    );
  }

  unmapRepo(repo: string) {
    repos.unmapRepo(this.options.config, repo);
  }

  cloneRepo(repo: string, dest?: string) {
    return this.reach(Door.mux)(async () => {
      return repos.cloneRepo(
        this.store,
        this.options.seams,
        this.options.config,
        repo,
        dest,
      );
    });
  }

  renameRepo(from: string, to: string) {
    return repos.renameRepo(this.store, this.options.config, from, to);
  }

  allowMismatch(repo: string, path: string) {
    repos.allowMismatch(this.store, repo, path);
  }

  removeProjectRepo(projectId: number, repo: string) {
    this.store.removeProjectRepo(projectId, repo);
  }

  // A task triage made, moved to another project, teaches triage where
  // such work goes. A running agent's window moves with it; a task that
  // never started has no window to move or session to wake. Undone, it goes
  // back, unless the move archived the project it left.
  moveTask(taskId: number, projectId: number): Effect.Effect<void, MuxError> {
    return this.reach(Door.mux)(async () => {
      const task = this.store.getTask(taskId);
      if (!task) {
        return;
      }
      const from = task.project_id
        ? this.store.getProject(task.project_id)
        : null;
      const day = localDay(new Date());
      const before = snapshot(this.store, taskId, day);
      await this.undos.trackAsync(
        () => this.placeTask(task, projectId),
        () =>
          from?.status === ProjectStatus.active &&
          this.store.getProject(from.id)?.status === ProjectStatus.archived
            ? {
                type: "cannot",
                what: `project ${taskRef(taskId)}`,
                why: `it archived project ${from.name}`,
              }
            : taskDraft(this.store, "project", taskId, day, before),
      );
    });
  }

  private async placeTask(task: TaskRow, projectId: number): Promise<void> {
    const taskId = task.id;
    if (
      task.triage_reason &&
      task.channel !== "owner" &&
      task.project_id !== projectId
    ) {
      const before = task.project_id
        ? this.store.getProject(task.project_id)?.name
        : null;
      correct(
        this.store,
        this.options.seams,
        this.runner,
        this.config(),
        {
          taskId,
          what: PROJECT_MOVE,
          before: before ?? "no project",
          after: this.store.getProject(projectId)?.name ?? String(projectId),
        },
        this.learnedNotice,
      );
    }
    if (this.store.latestSession(taskId)?.kind === SessionKind.tmux) {
      await projects.moveTask(
        this.store,
        this.options.seams,
        this.config(),
        taskId,
        projectId,
      );
    } else {
      this.store.updateTask(taskId, { project_id: projectId });
    }
  }

  retitle(taskId: number, title: string): void {
    this.onTask("retitle", taskId, () =>
      this.store.updateTask(taskId, { title: title.trim() }),
    );
  }

  // A task takes on a Subject: a link it refs, a thread it follows, a PR it
  // works on or reviews. A PR another open task holds is refused, with the
  // holder.
  link(
    taskId: number,
    url: string,
    title: string | null,
    by: string,
    as: LinkKind = EdgeKind.refs,
  ): { heldBy: TaskRow } | null {
    return this.onTask("link", taskId, () =>
      this.store.addEdge(taskId, as, url, by, title),
    );
  }

  unlink(taskId: number, url: string): boolean {
    return this.onTask("unlink", taskId, () =>
      this.store.unlinkSubject(taskId, url),
    );
  }

  // A note for the task's agent (core/task-notes.ts). It reaches the agent
  // only when the agent reads: nothing here wakes or types into it.
  leaveNote(
    taskId: number,
    body: string,
    author: string,
    authorTaskId: number | null,
  ): NoteRow {
    return this.onTask("note", taskId, () =>
      this.store.addNote(author, NoteLabel.note, body, authorTaskId, taskId),
    );
  }

  takeNoteOff(taskId: number, noteId: number): boolean {
    return this.onTask("note off", taskId, () => {
      const note = this.store.getNote(noteId);
      if (!note || note.for_task_id !== taskId || note.removed_at) {
        return false;
      }
      this.store.setNoteRemoved(noteId, true);
      return true;
    });
  }

  // ── a project's manager (core/manager.ts) ─────────────────────────────

  // A task asks its project's manager for a change to the plan: a wake that
  // names the task, held like any other while the manager is mid-turn. It
  // never writes the plan; the manager decides.
  requestPlanChange(
    taskId: number,
    change: string,
    by: string,
    step?: string,
  ):
    | { ok: true; manager: TaskRow; project: ProjectRow }
    | { ok: false; why: string } {
    const task = this.store.getTask(taskId);
    const project = task?.project_id
      ? this.store.getProject(task.project_id)
      : null;
    if (!task) {
      return { ok: false, why: `no task ${taskId}` };
    }
    const ref = taskRef(task.id);
    if (!project) {
      return {
        ok: false,
        why: `${ref} is in no project: only a project's plan has a manager to ask. Say what you would change under Next steps`,
      };
    }
    const text = readPlan(this.store, project);
    if (!text.trim()) {
      return {
        ok: false,
        why: `${project.name} has no plan, so no plan to change: say what you would change under Next steps`,
      };
    }
    const manager = this.store.managerOf(project.id);
    if (manager?.status !== TaskStatus.open) {
      return {
        ok: false,
        why: `${project.name} has no manager to ask: the owner writes its plan. Say what you would change under Next steps`,
      };
    }
    if (!change.trim()) {
      return { ok: false, why: "say what to change and why" };
    }
    const plan = parsePlan(text);
    let named: string | undefined;
    if (step?.trim()) {
      const found = findStep(plan, step);
      if (!found.ok) {
        return {
          ok: false,
          why: `${found.why}. Leave --step out for a step the plan lacks`,
        };
      }
      named = found.step.text;
    }
    const own = stepFor(this.store, plan, task)?.text;
    queueWakes(
      this.store,
      new Map([
        [manager.id, [planChangeLine(task, change, by, { named, own })]],
      ]),
      Date.now(),
    );
    return { ok: true, manager, project };
  }

  // The owner talks to a project on its row: its manager is made the first
  // time, and every line after continues the same conversation.
  sayToProject(
    projectId: number,
    text: string,
    author = "you",
  ): Effect.Effect<boolean, MuxError> {
    return this.reach(Door.mux)(async () => {
      if (!text.trim() || !this.store.getProject(projectId)) {
        return false;
      }
      const manager = this.store.ensureManager(projectId);
      return this.run(this.say(manager.id, text, author));
    });
  }

  ensureManager(projectId: number): TaskRow {
    return this.store.ensureManager(projectId);
  }

  // A task already overseeing the project (an overview, an epic) becomes its
  // manager, keeping its chat. Its agent turns headless from here, so a
  // running one is stopped first.
  promoteManager(
    taskId: number,
    by = "you",
  ): { ok: true; project: ProjectRow } | { ok: false; why: string } {
    const task = this.store.getTask(taskId);
    if (!task) {
      return { ok: false, why: `no task ${taskId}` };
    }
    const ref = taskRef(taskId);
    if (task.kind === Kind.manager) {
      return { ok: false, why: `${ref} is already a manager` };
    }
    if (task.kind === Kind.home || task.kind === Kind.system) {
      return { ok: false, why: `${ref} is Riker's own, not project work` };
    }
    const project = task.project_id
      ? this.store.getProject(task.project_id)
      : null;
    if (!project) {
      return {
        ok: false,
        why: `${ref} is in no project: move it into one first`,
      };
    }
    const had = this.store.managerOf(project.id);
    if (had) {
      return {
        ok: false,
        why: `${project.name} already has a manager (${taskRef(had.id)})`,
      };
    }
    if (this.drivers.for(task).isLive(task)) {
      return { ok: false, why: `${ref}'s agent is running: stop it first` };
    }
    this.onTask("make manager", taskId, () =>
      this.store.batch(() => {
        if (task.status !== TaskStatus.open) {
          this.store.reopen(taskId);
        }
        this.store.updateTask(taskId, {
          kind: Kind.manager,
          agent_state: AgentState.none,
          agent_says: null,
          unread_result: 0,
        });
        this.store.addTurn({
          taskId,
          role: TurnRole.trigger,
          body: `Made ${project.name}'s manager by ${by}`,
        });
      }),
    );
    return { ok: true, project };
  }

  // Where the project stands, in its manager's or the owner's words.
  setStanding(projectId: number, text: string, by = "you"): void {
    this.store.updateProject(projectId, {
      standing: text.trim(),
      standing_at: now(),
    });
    const manager = this.store.managerOf(projectId);
    if (manager && !by.startsWith("manager ")) {
      this.store.addTurn({
        taskId: manager.id,
        role: TurnRole.trigger,
        body: `${by} wrote the standing:\n${text.trim()}`,
      });
    }
  }

  // A whole new plan, drafted from version `base`. Its manager hears of a
  // rewrite it did not make; one drafted from an older version lands as a
  // task for the owner instead (core/plan.ts).
  // `steps`: the text is the Steps section only, laid into the plan as it
  // is now (writeSteps).
  writePlan(
    projectId: number,
    text: string,
    by: string,
    base: number,
    opts: { steps?: boolean } = {},
  ): PlanWrite | null {
    const project = this.store.getProject(projectId);
    if (!project) {
      return null;
    }
    const wrote = (opts.steps ? writeSteps : writePlan)(
      this.store,
      project,
      text,
      by,
      base,
    );
    const manager = this.store.managerOf(projectId);
    const rewrote = wrote.ok && wrote.version.n !== base;
    if (rewrote && manager && !by.startsWith("manager ")) {
      this.store.addTurn({
        taskId: manager.id,
        role: TurnRole.trigger,
        body: `${by} rewrote the plan (version ${wrote.version.n}).`,
      });
    }
    return wrote;
  }

  // Links a task into a step of its project's plan: the step's title links
  // the task's brief file, written from the step's body or the task's
  // summary, and a summary moved there leaves the task (core/plan.ts).
  linkStep(
    taskId: number,
    words: string,
    by: string,
    brief?: string,
  ): StepLink {
    const task = this.store.getTask(taskId);
    const project = task?.project_id
      ? this.store.getProject(task.project_id)
      : null;
    if (!task || !project) {
      return {
        ok: false,
        why: `${task ? taskRef(task.id) : "that task"} is in no project: put it in one first (move project)`,
      };
    }
    return this.cannot(
      "step",
      "a step's brief is a file with no history",
      () => {
        const linked = linkStep(this.store, project, task, words, by, brief);
        if (!linked.ok) {
          return linked;
        }
        if (linked.from === "summary") {
          this.store.updateTask(task.id, { summary: "" });
        }
        const manager = this.store.managerOf(project.id);
        if (manager && !by.startsWith("manager ")) {
          this.store.addTurn({
            taskId: manager.id,
            role: TurnRole.trigger,
            body: `${by} linked ${taskRef(task.id)} into the step "${words}" (plan version ${linked.version.n}).`,
          });
        }
        return linked;
      },
    );
  }

  // Version `n` of the plan put back as a new version. Its manager hears of
  // one it did not make, as of a rewrite.
  revertPlan(projectId: number, n: number, by: string): PlanRevert | null {
    const project = this.store.getProject(projectId);
    if (!project) {
      return null;
    }
    const put = revertPlan(this.store, project, n, by);
    const manager = this.store.managerOf(projectId);
    if (put.ok && manager && !by.startsWith("manager ")) {
      this.store.addTurn({
        taskId: manager.id,
        role: TurnRole.trigger,
        body: `${by} put the plan back to version ${n} (now version ${put.version.n}).`,
      });
    }
    return put;
  }

  // The plan as it is now, and its version, for an edit to start from. A
  // bucket's old brief is a first plan's opening.
  plan(
    projectId: number,
  ): { text: string; version: number; file: string } | null {
    const project = this.store.getProject(projectId);
    if (!project) {
      return null;
    }
    const now = currentPlan(this.store, project);
    return {
      ...now,
      text: planSeed(this.store, project),
      file: planFile(this.store, project),
    };
  }

  // A plan-driven project still holding a brief from before plans takes it
  // into its plan's opening: a version by Riker, the brief cleared.
  foldBriefs(): void {
    for (const p of this.store.listProjects()) {
      if (
        p.status !== ProjectStatus.active ||
        !p.brief.trim() ||
        !hasPlan(this.store, p)
      ) {
        continue;
      }
      const now = currentPlan(this.store, p);
      this.writePlan(p.id, now.text, "riker", now.version);
    }
  }

  // A plan with checklist lines and no Steps section has none of them as
  // steps: its checklist is fenced into one, a version by Riker, and its
  // manager is woken to give each made step its brief file.
  fencePlans(): void {
    for (const p of this.store.listProjects()) {
      if (p.status !== ProjectStatus.active || !hasPlan(this.store, p)) {
        continue;
      }
      const now = currentPlan(this.store, p);
      const fenced = fenceSteps(now.text);
      if (fenced === null) {
        continue;
      }
      const wrote = this.writePlan(p.id, fenced, "riker", now.version);
      const manager = this.store.managerOf(p.id);
      if (!wrote?.ok || manager?.status !== TaskStatus.open) {
        continue;
      }
      queueWakes(
        this.store,
        new Map([
          [
            manager.id,
            [
              `riker fenced the plan's checklist into its Steps section (version ${wrote.version.n})\nFor each step that links a task, run step RIKER-N --step "<the step's text>" so the step's title links its brief file, written from the task's summary; a task two steps link gets its file from the first.`,
            ],
          ],
        ]),
        Date.now(),
      );
    }
  }

  // A project's doc off the project: only Riker's row goes.
  unlinkProject(projectId: number, url: string): boolean {
    return this.store.removeProjectEdge(projectId, url);
  }

  jumpToProject(projectId: number) {
    return this.reach(Door.mux)(async () => {
      return projects.jumpToProject(
        this.store,
        this.options.seams,
        this.config(),
        projectId,
      );
    });
  }

  // Your own tmux client, moved to the task's window.
  jumpToTask(taskId: number) {
    return this.reach(Door.mux)(async () => {
      return projects.jump(this.options.seams, taskId);
    });
  }

  // argv for the embedded terminal on the task's window.
  viewer(taskId: number) {
    return projects.viewerArgv(this.store, this.options.seams, taskId);
  }

  // Whether vim has the keys in that viewer, so it gets k,j raw.
  vimFocused(taskId: number) {
    return projects.vimFocused(this.store, this.options.seams, taskId);
  }

  // ── drafts ────────────────────────────────────────────────────────────

  send(taskId: number): Effect.Effect<string> {
    return this.reach()(async () => {
      return this.cannotAsync(
        `send ${taskRef(taskId)}`,
        "it sent the draft",
        async () => {
          return sendPending(this.store, this.config(), taskId, this.drafts);
        },
      );
    });
  }

  editDraft(taskId: number, text: string): boolean {
    const before = this.cannot(
      `edit ${taskRef(taskId)}`,
      "the draft is edited again, not undone",
      () => editPending(this.store, taskId, text, this.drafts),
    );
    if (before === null) {
      return false;
    }
    correct(
      this.store,
      this.options.seams,
      this.runner,
      this.config(),
      { taskId, what: "edited the draft before sending", before, after: text },
      this.learnedNotice,
    );
    return true;
  }

  dismissDraft(taskId: number): boolean {
    const words = this.cannot(
      `dismiss ${taskRef(taskId)}`,
      "the draft is dropped; redraft asks for another",
      () => dismissPending(this.store, taskId, this.drafts),
    );
    if (words === null) {
      return false;
    }
    correct(
      this.store,
      this.options.seams,
      this.runner,
      this.config(),
      { taskId, what: "dismissed the draft unsent", before: words },
      this.learnedNotice,
    );
    return true;
  }

  redraft(taskId: number, instruction: string): void {
    this.cannot(
      `redraft ${taskRef(taskId)}`,
      "it asked the agent for a new draft",
      () => {
        const pending = this.store.pendingAction(taskId);
        correct(
          this.store,
          this.options.seams,
          this.runner,
          this.config(),
          {
            taskId,
            what: "asked for a redraft",
            before: pending?.turn.action ?? null,
            note: instruction,
          },
          this.learnedNotice,
        );
        this.store.retirePendingActions(taskId);
        this.fork(
          "redraft reply",
          this.say(taskId, `Redraft the reply: ${instruction}`),
        );
      },
    );
  }

  // ── the task's place on the rail ──────────────────────────────────────

  remind(taskId: number, days: number, by = this.undos.by()): string {
    return this.onTask("remind", taskId, () => {
      const at = this.now();
      at.setDate(at.getDate() + Math.max(1, Math.round(days)));
      at.setHours(7, 0, 0, 0);
      this.store.remindAt(taskId, at.toISOString(), by);
      return at.toISOString();
    });
  }

  // ── timers (core/timers.ts) ───────────────────────────────────────────

  // Wake the task's agent at a time, once, with what to do then.
  followup(
    taskId: number,
    at: Date,
    note: string,
    by = this.undos.by(),
  ): TimerRow {
    return this.onTask("follow-up", taskId, () =>
      addFollowup(this.store, taskId, at, note, by),
    );
  }

  // Wake it on a rule ("weekdays 09:00"), every time.
  schedule(
    taskId: number,
    rule: string,
    note: string,
    by = this.undos.by(),
  ): TimerRow {
    return this.onTask("schedule", taskId, () =>
      addSchedule(this.store, taskId, rule, note, by, this.now()),
    );
  }

  // Now, on the runner's clock (core/runner.ts): what a move reads the
  // owner's "in 3h" from.
  now(): Date {
    return new Date(this.runner.now());
  }

  // A timer still to fire, or why not: a move or a key names it by T3.
  private pendingTimer(timerId: number): TimerRow {
    const timer = this.store.getTimer(timerId);
    if (!timer || timer.state !== TimerState.pending) {
      throw new TimerError(`no timer ${timerRef(timerId)} still to fire`);
    }
    return timer;
  }

  // A follow-up or reminder at another time, or a schedule on another rule
  // (from its first slot after now). The timer keeps its id.
  retime(timerId: number, change: { at?: Date; rule?: string }): TimerRow {
    const timer = this.pendingTimer(timerId);
    const ref = timerRef(timerId);
    if (timer.kind === TimerKind.schedule) {
      if (!change.rule?.trim()) {
        throw new TimerError(`${ref} is a schedule: give it a rule`);
      }
      const text = ruleText(parseRule(change.rule));
      return this.onTask("retime", timer.task_id, () => {
        this.store.retimeTimer(
          timerId,
          nextAfter(text, this.now()).toISOString(),
          text,
        );
        return this.store.getTimer(timerId)!;
      });
    }
    if (!change.at) {
      throw new TimerError(
        `${ref} is a ${kindWord(timer.kind)}: give it a time`,
      );
    }
    if (change.at.getTime() <= this.runner.now()) {
      throw new TimerError(`${ref}: that time is in the past`);
    }
    const at = change.at.toISOString();
    return this.onTask("retime", timer.task_id, () => {
      this.moveTimer(timer, at);
      return this.store.getTimer(timerId)!;
    });
  }

  // The owner's words for a timer's new time, read (core/timer-words.ts).
  // Nothing changes until retime, after their yes.
  async readTimerWords(timerId: number, text: string): Promise<TimerReading> {
    const timer = this.pendingTimer(timerId);
    return readTimerWords(timer, text, {
      store: this.store,
      seams: this.seams,
      model: this.config().brain.schedulerModel || "haiku",
      now: this.now(),
    });
  }

  // The owner's words for a new timer of this kind on a task.
  async readNewTimerWords(
    taskId: number,
    kind: TimerKind,
    text: string,
  ): Promise<TimerReading> {
    return readTimerWords({ kind, task_id: taskId }, text, {
      store: this.store,
      seams: this.seams,
      model: this.config().brain.schedulerModel || "haiku",
      now: this.now(),
    });
  }

  // A new timer from a reading: a follow-up or schedule with its note, or
  // the task put away until then.
  setTimer(
    taskId: number,
    kind: TimerKind,
    reading: TimerReading,
    note: string,
    by = this.undos.by(),
  ): TimerRow {
    const task = this.store.getTask(taskId);
    if (!task || task.kind === Kind.home || task.kind === Kind.manager) {
      throw new TimerError(`no task ${taskRef(taskId)} to set it on`);
    }
    if (kind === TimerKind.schedule) {
      if (reading.kind !== "rule") {
        throw new TimerError("a schedule needs days and a time");
      }
      return this.schedule(taskId, reading.rule, note, by);
    }
    if (reading.kind !== "at") {
      throw new TimerError(`a ${kindWord(kind)} fires once: give it a time`);
    }
    if (kind === TimerKind.followup) {
      return this.followup(taskId, reading.at, note, by);
    }
    const at = reading.at.toISOString();
    return this.onTask("remind", taskId, () => {
      this.store.remindAt(taskId, at, by);
      return this.store
        .timersForTask(taskId)
        .find((t) => t.kind === TimerKind.remind)!;
    });
  }

  // A reading put on its timer.
  retimeTo(timerId: number, reading: TimerReading): TimerRow {
    return this.retime(
      timerId,
      reading.kind === "rule" ? { rule: reading.rule } : { at: reading.at },
    );
  }

  // Pushed back: a follow-up or reminder by `byMs` from when it was due, a
  // schedule past its next time.
  snooze(timerId: number, byMs = DAY_MS): TimerRow {
    const timer = this.pendingTimer(timerId);
    const at = snoozedTo(timer, byMs, this.now());
    return this.onTask("snooze", timer.task_id, () => {
      this.moveTimer(timer, at);
      return this.store.getTimer(timerId)!;
    });
  }

  // A reminder's day is on its task too (remind_at), for the rail.
  private moveTimer(timer: TimerRow, at: string): void {
    this.store.batch(() => {
      this.store.retimeTimer(timer.id, at, timer.rule);
      if (timer.kind === TimerKind.remind) {
        this.store.updateTask(timer.task_id, { remind_at: at });
      }
    });
  }

  // One timer off: a follow-up or schedule cancelled; a reminder's task
  // brought back now, since a put-away task with no day would be lost.
  cancelTimer(timerId: number): TimerRow {
    const timer = this.pendingTimer(timerId);
    if (timer.kind !== TimerKind.remind) {
      this.unschedule(timer.task_id, timerId);
      return timer;
    }
    this.onTask("bring back", timer.task_id, () =>
      this.store.reopen(timer.task_id),
    );
    return timer;
  }

  // A fired timer stops ringing (off the rail's Due) without opening its
  // task.
  dismissRang(messageId: number): void {
    const message = this.store.getMessage(messageId);
    if (message?.channel === Channel.timer && !message.read_at) {
      this.store.markMessageRead(messageId);
    }
  }

  // Its follow-ups and schedules, or one of them, cancelled. A reminder is
  // the owner's put-away: cancelTimer brings the task back instead.
  unschedule(taskId: number, timerId?: number): TimerRow[] {
    return this.onTask("unschedule", taskId, () => {
      const gone = this.store
        .timersForTask(taskId)
        .filter(
          (t) =>
            t.kind !== TimerKind.remind &&
            (timerId === undefined || t.id === timerId),
        );
      for (const t of gone) {
        this.store.setTimerState(t.id, TimerState.cancelled);
      }
      return gone;
    });
  }

  // Ignore: dropped if nothing was done on it, otherwise Mark done. Either
  // way ctrl+z takes it back. Nothing is learned from it: what an ignore
  // teaches is the owner's to say, and learning from every x would put
  // lines in LEARNED.md from tasks triage never saw.
  ignore(taskId: number, why = ""): Effect.Effect<void, MuxError> {
    return this.reach(Door.mux)(async () => {
      const task = this.store.getTask(taskId);
      if (!task) {
        return;
      }
      const worked = this.store
        .turnsForTask(taskId)
        .some((t) => t.role === TurnRole.agent || t.role === TurnRole.you);
      if (worked) {
        await this.run(this.close(taskId));
        return;
      }
      this.onTask("ignore", taskId, () => {
        const by = this.undos.by();
        this.fork("stop ignored", this.drivers.for(task).stop(task));
        taskDropped(this.store, taskId, by, why);
        for (const m of this.store.messagesForTask(taskId)) {
          this.store.fileMessage(m.id, Verdict.fyi, `ignored by ${by}`, null);
        }
      });
    });
  }

  // A done or dropped task open again. Its agent does not start: s does.
  reopen(taskId: number): string {
    const task = this.store.getTask(taskId);
    if (!task) {
      return `no task ${taskId}`;
    }
    const ref = taskRef(taskId);
    // Refused inside onTask too, so a reopen that changed nothing is no entry.
    return this.onTask("reopen", taskId, () => {
      if (
        task.status !== TaskStatus.done &&
        task.status !== TaskStatus.dropped
      ) {
        return `${ref} is not done or dropped`;
      }
      taskReopened(this.store, taskId, this.undos.by());
      return `${ref} is open again${inTmux(this.store, task) ? "; s starts its agent" : ""}`;
    });
  }

  // A task's chat turns on a runtime the brain has (routeRuntimes), or back
  // on its role's default (null). Its next turn starts a session there.
  setRuntime(taskId: number, runtime: string | null): void {
    this.onTask("runtime", taskId, () => {
      const task = this.store.getTask(taskId);
      if (!task || task.runtime === runtime) {
        return;
      }
      this.store.updateTask(taskId, { runtime });
    });
  }

  setPriority(taskId: number, priority: Priority): void {
    this.onTask("priority", taskId, () => {
      const task = this.store.getTask(taskId);
      if (!task || task.priority === priority) {
        return;
      }
      this.store.updateTask(taskId, { priority, priority_pinned: 1 });
      correct(
        this.store,
        this.options.seams,
        this.runner,
        this.config(),
        {
          taskId,
          what: "changed priority",
          before: task.priority,
          after: priority,
        },
        this.learnedNotice,
      );
    });
  }

  setKind(taskId: number, kind: Kind): void {
    this.onTask("kind", taskId, () => {
      const task = this.store.getTask(taskId);
      if (!task || task.kind === kind) {
        return;
      }
      this.store.batch(() => {
        this.store.updateTask(taskId, {
          kind,
          ...(kind === Kind.coding
            ? { converted_at: new Date().toISOString() }
            : {}),
        });
        if (kind === Kind.coding && task.agent_state === AgentState.none) {
          holdForStart(this.store, taskId);
        }
      });
      correct(
        this.store,
        this.options.seams,
        this.runner,
        this.config(),
        {
          taskId,
          what: "changed what kind of work it is",
          before: task.kind,
          after: kind,
        },
        this.learnedNotice,
      );
    });
  }

  // Today's Wins: at most MAX_WINS holding a slot (holdsWinSlot), pinned or
  // unpinned by the owner.
  setWin(
    taskId: number,
    on: boolean,
    at = new Date(),
  ): { ok: boolean; text: string } {
    return this.onTask(
      on ? "win" : "unwin",
      taskId,
      () => {
        const day = localDay(at);
        const wins = this.store.winsOn(day);
        const ref = taskRef(taskId);
        if (!on) {
          if (!wins.includes(taskId)) {
            return { ok: true, text: `${ref} is not a Win today` };
          }
          this.store.removeWin(day, taskId);
          return { ok: true, text: `${ref} is no longer a Win today` };
        }
        if (wins.includes(taskId)) {
          return { ok: true, text: `${ref} is a Win today already` };
        }
        // The rail would not list it, so it would be a Win nobody sees.
        const task = this.store.getTask(taskId);
        if (task && !holdsWinSlot(task)) {
          return {
            ok: false,
            text: `${ref} is ${task.status === TaskStatus.dropped ? "dropped" : "a system task"}: it cannot be a Win`,
          };
        }
        const held = winSlotsHeld(wins, (id) => this.store.getTask(id));
        if (held >= MAX_WINS) {
          return {
            ok: false,
            text: `Today has ${held} Wins: unpin one first`,
          };
        }
        this.store.addWin(day, taskId);
        return {
          ok: true,
          text: `${ref} is a Win today (${held + 1}/${MAX_WINS})`,
        };
      },
      at,
    );
  }

  // A task's story on, off, or back to its project's and config's say.
  setStory(taskId: number, value: SwitchValue): string {
    return this.onTask("story", taskId, () => {
      this.store.updateTask(taskId, { story: switchColumn(value) });
      const task = this.store.getTask(taskId)!;
      return `${taskRef(taskId)} ${switchWords("story", storySwitch(this.store, this.config(), task))}`;
    });
  }

  // A project's journal, or the default for its tasks' stories.
  setProjectSwitch(
    projectId: number,
    which: "journal" | "story" | "forward_reviews",
    value: SwitchValue,
  ): string {
    return this.cannot(
      which,
      "a project's switches are not kept for undo; set it back",
      () => {
        this.store.updateProject(projectId, { [which]: switchColumn(value) });
        const project = this.store.getProject(projectId)!;
        if (which === "journal") {
          return `${project.name} ${switchWords("journal", journalSwitch(this.config(), project))}`;
        }
        if (which === "forward_reviews") {
          return `${project.name} ${switchWords("forward reviews", forwardSwitch(this.config(), project))}`;
        }
        const said = value === SwitchValue.default ? "follows config" : value;
        return `${project.name}: its tasks' stories ${said} unless a task says otherwise`;
      },
    );
  }

  // The project's plan starts its next ready step by itself, or stops
  // doing so. The owner's only (no manager or agent move reaches it), and
  // two states with no undo: off is the pause, and on again is a toggle.
  setAutoStart(projectId: number, on: boolean): string {
    const project = this.store.getProject(projectId);
    if (!project) {
      throw new Error(`no project ${projectId}`);
    }
    this.store.setAutoStart(projectId, on);
    return on
      ? `${project.name}: auto-start on, its next ready step starts by itself; a step marked hold waits for you`
      : `${project.name}: auto-start off, no step starts without you`;
  }

  // What the Plan tab says of auto-start: its line and each step's why.
  autoView(projectId: number): Effect.Effect<AutoView | null, MuxError> {
    return this.reach(Door.mux)(async () => {
      const project = this.store.getProject(projectId);
      if (!project?.auto_start) {
        return null;
      }
      return autoView(
        await readyStep(this.store, project, {
          config: this.config(),
          mux: this.options.seams.mux,
        }),
      );
    });
  }

  toggleAutoStart(projectId: number): string {
    const project = this.store.getProject(projectId);
    if (!project) {
      throw new Error(`no project ${projectId}`);
    }
    return this.setAutoStart(projectId, !project.auto_start);
  }

  // The owner's line on a task's story, or one taken off. Each is a new
  // version; story_undo steps back.
  pinStory(taskId: number, line: string, off: boolean): string {
    return this.cannot(
      off ? "unpin" : "pin",
      "a story keeps every version; story_undo steps back one",
      () => {
        const v = pin(this.store, taskId, line, off);
        const ref = taskRef(taskId);
        if (!v) {
          return off ? `${ref}: no such pinned line` : `${ref}: pinned already`;
        }
        return off ? `${ref}: unpinned` : `${ref}: pinned`;
      },
    );
  }

  // The story as markdown for the owner's reader and $EDITOR, with when
  // and by whom; null when no session has been written up yet.
  storyDoc(taskId: number, all = false): { text: string; asOf: string } | null {
    const v = this.store.currentStory(taskId);
    if (!v) {
      return null;
    }
    return {
      text: storyMarkdown(v, all),
      asOf: `${v.at.slice(0, 16).replace("T", " ")} by ${v.by}`,
    };
  }

  // Every part's heading with nothing under it: a story the owner starts.
  storyTemplate(): string {
    return storyMarkdown(null, true);
  }

  // The owner's rewrite of a story, from $EDITOR: a new version.
  editStory(taskId: number, text: string): { ok: boolean; text: string } {
    return this.cannot(
      "story edit",
      "a story keeps every version; story_undo steps back one",
      () => {
        const ref = taskRef(taskId);
        const said = editStory(this.store, taskId, text);
        if ("error" in said) {
          return { ok: false, text: `${ref}: story not saved: ${said.error}` };
        }
        if (!said.version) {
          return { ok: true, text: `${ref}: story unchanged` };
        }
        return {
          ok: true,
          text: `${ref}: story saved as a new version (story_undo steps back)`,
        };
      },
    );
  }

  // A project's journal file and what it says, for the reader and $EDITOR.
  journal(projectId: number): { file: string; text: string } | null {
    const project = this.store.getProject(projectId);
    return project ? readJournal(this.store, project) : null;
  }

  // The owner's journal edit, made on a copy opened at `base`: laid over
  // the file as it is now, so an entry written meanwhile is kept.
  saveJournal(
    projectId: number,
    base: string,
    edited: string,
  ): { ok: boolean; text: string } {
    const project = this.store.getProject(projectId);
    if (!project) {
      return { ok: false, text: "That project is gone" };
    }
    return this.cannot(
      "journal edit",
      "it is a file: edit it again to take it back",
      () => {
        const said = saveJournalEdit(this.store, project, base, edited);
        const name = `${project.name} journal`;
        switch (said) {
          case JournalSave.unchanged:
            return { ok: true, text: `${name}: unchanged` };
          case JournalSave.saved:
            return { ok: true, text: `${name}: saved` };
          case JournalSave.merged:
            return {
              ok: true,
              text: `${name}: saved, with what Riker wrote while you edited`,
            };
          case JournalSave.conflict:
            return {
              ok: false,
              text: `${name}: not saved: Riker wrote to the lines you edited while you had it open`,
            };
        }
      },
    );
  }

  undoStory(taskId: number): string {
    return this.cannot(
      "story undo",
      "the version undone stays in the history",
      () => {
        const v = undoStory(this.store, taskId);
        const ref = taskRef(taskId);
        return v
          ? `${ref}: story back to the version before`
          : `${ref}: no earlier story version`;
      },
    );
  }

  // A Win from an earlier day, still unfinished, pinned again for today.
  // A closed one stays where it came out.
  carryWin(taskId: number, at = new Date()): { ok: boolean; text: string } {
    const task = this.store.getTask(taskId);
    const ref = taskRef(taskId);
    if (!task) {
      return { ok: false, text: `no task ${ref}` };
    }
    if (isClosed(task)) {
      return { ok: false, text: `${ref} is ${task.status}: nothing to carry` };
    }
    return this.setWin(taskId, true, at);
  }

  toggleWin(taskId: number, at = new Date()): { ok: boolean; text: string } {
    return this.setWin(
      taskId,
      !this.store.winsOn(localDay(at)).includes(taskId),
      at,
    );
  }

  // A task waits on others; each is told nothing, the waiting one hears
  // when they close (lifecycle.blockerResolved).
  blockOn(taskId: number, blockerId: number, by: string): string {
    return this.onTask("block_on", taskId, () => {
      const task = this.store.getTask(taskId);
      const blocker = this.store.getTask(blockerId);
      if (!task || !blocker) {
        throw new Error(`no task ${taskRef(blockerId)}`);
      }
      if (taskId === blockerId) {
        throw new Error("a task cannot wait on itself");
      }
      if (
        blocker.status === TaskStatus.done ||
        blocker.status === TaskStatus.dropped
      ) {
        throw new Error(`${taskRef(blockerId)} is ${blocker.status} already`);
      }
      if (waitsOn(this.store, blockerId, taskId)) {
        throw new Error(
          `${taskRef(blockerId)} already waits on ${taskRef(taskId)}`,
        );
      }
      this.store.batch(() => {
        this.store.addBlocker(taskId, blockerId, by);
        this.store.addTurn({
          taskId,
          role: TurnRole.trigger,
          body: `Blocked by ${taskRef(blockerId)}: ${blocker.title}`,
        });
      });
      return `${taskRef(taskId)} is blocked by ${taskRef(blockerId)}`;
    });
  }

  // No blocker: all of them.
  unblock(taskId: number, blockerId?: number): string {
    return this.onTask("unblock", taskId, () => {
      const had = this.store.blockersOf(taskId);
      const gone =
        blockerId === undefined ? had : had.filter((id) => id === blockerId);
      if (gone.length === 0) {
        return `${taskRef(taskId)} was not blocked by that`;
      }
      this.store.batch(() => {
        this.store.removeBlocker(taskId, blockerId);
        this.store.addTurn({
          taskId,
          role: TurnRole.trigger,
          body: `No longer blocked by ${gone.map((id) => taskRef(id)).join(", ")}`,
        });
      });
      return `${taskRef(taskId)} is no longer blocked by ${gone.map((id) => taskRef(id)).join(", ")}`;
    });
  }

  waitOn(taskId: number, who: string): void {
    this.onTask("wait_on", taskId, () => {
      this.store.updateTask(taskId, { waiting_on: who.trim() || null });
      this.store.addTurn({
        taskId,
        role: TurnRole.trigger,
        body: who.trim()
          ? `Waiting on ${who.trim()}`
          : "No longer waiting on anyone",
      });
    });
  }

  // The rail's folded projects outlive a restart. Stale ids are dropped on
  // the way in and out, so kv never keeps a project that is gone.
  foldedProjects(): Set<number> {
    return readFolds(this.store.kvGet(RAIL_FOLDS), this.activeProjectIds());
  }

  setFoldedProjects(folded: Set<number>): void {
    const live = new Set(this.activeProjectIds());
    this.store.kvSet(
      RAIL_FOLDS,
      writeFolds([...folded].filter((id) => live.has(id))),
    );
  }

  private activeProjectIds(): number[] {
    return this.store.listProjects().map((p) => p.id);
  }

  // The owner opened the task: a timer that fired on it stops ringing.
  seenTimers(taskId: number): void {
    this.store.silenceTimers(taskId);
  }

  // The owner looked at the task: what nests under it is seen.
  seenTask(taskId: number): void {
    this.store.markTaskSeen(taskId);
  }

  readResult(taskId: number): void {
    const task = this.store.getTask(taskId);
    if (task?.unread_result) {
      this.store.updateTask(taskId, { unread_result: 0 });
    }
  }

  // ── FYIs and ideas ────────────────────────────────────────────────────

  // What triage asked for: wake the agents of the tasks it routed to.
  runEffects(effects: TriageEffect[]): void {
    for (const effect of effects) {
      const task = this.store.getTask(effect.taskId);
      if (!task) {
        continue;
      }
      if (effect.type === "timer") {
        this.wakeWithLine(task, effect.turnId, effect.reason);
        continue;
      }
      this.drivers
        .for(task)
        .wake(
          task,
          effect.type === "agent-turn"
            ? effect.reason
            : "a new message joined the thread",
        );
    }
  }

  // The author of a PR the owner requested changes on pushed to it
  // (core/review-wait.ts): the review's agent hears it as it hears a timer.
  authorPushed(taskId: number, line: string): void {
    const task = this.store.getTask(taskId);
    if (!task || task.status !== TaskStatus.open) {
      return;
    }
    const turn = this.store.addTurn({
      taskId,
      role: TurnRole.trigger,
      body: line,
    });
    this.wakeWithLine(task, turn.id, line);
  }

  // A line for the agent came due (a follow-up or schedule, core/timers.ts,
  // or a push it waits for): a chat agent runs a turn on it; a coding agent
  // hears it in its window, or resumes with it when it has a session to
  // resume. One that never started keeps the line for the owner's Start. A
  // plain task has no agent to wake.
  private wakeWithLine(task: TaskRow, turnId: number, reason: string): void {
    const driver = this.drivers.for(task);
    if (!inTmux(this.store, task)) {
      if (task.kind === Kind.general || task.kind === Kind.reply) {
        driver.wake(task, reason);
      }
      return;
    }
    this.store.setPending([turnId], true);
    if (driver.isLive(task)) {
      this.fork("line deliver", driver.deliver(task));
      return;
    }
    if (!driver.resumes(task)) {
      return;
    }
    // A start already in flight (the owner's s) may have built its launch
    // before this line was pending: once it answers, the line goes to the
    // window it made.
    const inFlight = this.starting.get(task.id)?.done;
    if (inFlight) {
      this.runner.spawn("line after start", () =>
        inFlight
          .then(async () => {
            const fresh = this.store.getTask(task.id);
            if (fresh && driver.isLive(fresh)) {
              await this.run(driver.deliver(fresh));
            }
          })
          .catch((err: unknown) =>
            log.warn("line not delivered", {
              task: task.id,
              err: errorMessage(err),
            }),
          ),
      );
      return;
    }
    this.fork(
      "line resume",
      this.startOnce(task.id, driver.start(task)).pipe(
        Effect.tap((r) =>
          Effect.sync(() => {
            if (r.type === "failed") {
              log.warn("resume with a line failed", {
                task: task.id,
                err: r.error,
              });
            }
          }),
        ),
      ),
    );
  }

  // Triage again, as a new run. A message on a task is refused: a second
  // pass could make a duplicate, and "ignore" is the way back. It is
  // claimed like the worker claims, so the two never triage it at once; a
  // failure here is the owner's to see, so it is not retried for them.
  retriage(messageId: number): Effect.Effect<RetriageResult, BrainError> {
    return this.reach(Door.brain)(async () => {
      const message = this.store.getMessage(messageId);
      if (!message) {
        return { ok: false, why: "no such message" };
      }
      if (message.task_id !== null) {
        return {
          ok: false,
          why: `it is on ${taskRef(message.task_id)}: use ignore instead`,
        };
      }
      const judge = this.options.triage;
      if (!judge) {
        return { ok: false, why: "no triage is installed" };
      }
      if (!this.store.claimMessage(messageId)) {
        return { ok: false, why: "triage is running on it now" };
      }
      try {
        const outcome = await judge.again(
          this.store,
          this.options.seams,
          message,
          this.config(),
        );
        this.afterTriage(outcome, message);
        return { ok: true, outcome };
      } catch (err) {
        this.store.settleMessage(messageId, MessageState.failed);
        throw err;
      }
    });
  }

  // Dismiss on an Inbox message: read, so it leaves "actionable"; nothing
  // else moves.
  readMessage(messageId: number): void {
    this.store.markMessageRead(messageId);
  }

  // A message triage held for you (no escalation rule named it): m makes the
  // task its verdict describes. Without one (an old run), it is made as an
  // FYI would be.
  heldToTask(messageId: number): TaskRow | null {
    return this.undos.track(() => {
      const message = this.store.getMessage(messageId);
      if (!message || message.task_id !== null) {
        return null;
      }
      const outcome = this.options.triage?.fromHeld(
        this.store,
        message,
        this.config(),
      );
      if (!outcome) {
        return this.fyiToTask(messageId);
      }
      this.afterTriage(outcome, message);
      return outcome.taskId === null
        ? null
        : this.store.getTask(outcome.taskId);
    }, madeTask);
  }

  // An FYI that was work after all: it becomes a task and teaches triage.
  fyiToTask(messageId: number): TaskRow | null {
    return this.undos.track(() => {
      const m = this.store.getMessage(messageId);
      if (!m) {
        return null;
      }
      const task = this.store.batch(() => {
        const created = this.store.createTask({
          title: m.title.slice(0, 120) || m.body.slice(0, 80),
          summary: m.body.slice(0, 300),
          kind: Kind.general,
          threadKey: m.thread_key,
          channel: m.channel,
          url: m.url,
          triageReason: "you made it a task",
          createdAt: m.received_at,
        });
        this.store.fileMessage(
          m.id,
          Verdict.general,
          "you made it a task",
          created.id,
        );
        this.store.markMessageRead(m.id);
        this.store.addTurn({
          taskId: created.id,
          role: TurnRole.incoming,
          author: m.author_name,
          body: m.body,
          messageId: m.id,
          startedAt: m.received_at,
        });
        return created;
      });
      correct(
        this.store,
        this.options.seams,
        this.runner,
        this.config(),
        {
          messageId,
          taskId: task.id,
          what: "FYI was work: made it a task",
          before: m.verdict ?? "not triaged",
          after: "general",
        },
        this.learnedNotice,
      );
      return task;
    }, madeTask);
  }

  dismissIdea(ideaId: number): void {
    this.store.setIdeaStatus(ideaId, IdeaStatus.dismissed);
  }

  ideaToTask(ideaId: number): TaskRow | null {
    const idea = this.store.openIdeas().find((i) => i.id === ideaId);
    if (!idea) {
      return null;
    }
    const task = this.newTask(idea.title, Kind.task, idea.body);
    this.store.ideaTasked(ideaId, task.id);
    return task;
  }

  // ── brain docs (System tasks) ─────────────────────────────────────────

  // y on a System task: the onboarding offer starts its interview; anything
  // else writes the proposed docs.
  acceptDocs(taskId: number): string {
    return this.cannot(
      `accept ${taskRef(taskId)}`,
      "it wrote the proposed docs",
      () => {
        const task = this.store.getTask(taskId);
        if (!task || task.kind !== Kind.system) {
          return "not a System task";
        }
        const sync = proposalOnTask(this.store, taskId);
        if (sync) {
          return this.closedDocs(task, this.approveSync(sync.id, taskId));
        }
        if (
          !hasOpenProposals(this.store, taskId) &&
          onboardingTask(this.store)?.id === taskId
        ) {
          return this.onboard();
        }
        return this.closedDocs(task, acceptProposals(this.store, taskId));
      },
    );
  }

  rejectDocs(taskId: number): string {
    return this.cannot(
      `reject ${taskRef(taskId)}`,
      "it closed the proposal",
      () => {
        const task = this.store.getTask(taskId);
        if (!task || task.kind !== Kind.system) {
          return "not a System task";
        }
        const sync = proposalOnTask(this.store, taskId);
        if (sync) {
          rejectProposal(this.store, sync.id);
          taskClosed(this.store, taskId);
          return this.closedDocs(
            task,
            "sync proposal rejected: nothing is bound or written",
          );
        }
        return this.closedDocs(task, rejectProposals(this.store, taskId));
      },
    );
  }

  // A System task y or x closed takes its interview's window with it.
  private closedDocs(task: TaskRow, said: string): string {
    if (
      this.store.getTask(task.id)?.status !== TaskStatus.open &&
      inTmux(this.store, task)
    ) {
      this.fork("close review", this.drivers.for(task).close(task));
    }
    return said;
  }

  // Your notes on a proposal (from revdiff, or typed on the task) go back to
  // be redrafted.
  redraftDocs(
    taskId: number,
    notes: string,
  ): Effect.Effect<string, BrainError | ProcError> {
    return this.reach(
      Door.brain,
      Door.proc,
    )(async () => {
      return redraftProposals(
        this.store,
        this.options.seams,
        this.config(),
        taskId,
        notes,
      );
    });
  }

  // The onboarding interview: interactive claude in the System task's own
  // window (its Canvas shows it), which reads what it can, asks the rest,
  // and hands drafts in on the same task. Again, it resumes that session.
  onboard(): string {
    return this.cannot("onboard", "it started the interview", () => {
      let task = onboardingTask(this.store);
      if (!task) {
        task = systemTask(
          this.store,
          "Your docs: the interview",
          "riker interviews you in this task's terminal; its drafts land here.",
        );
        this.store.kvSet(ONBOARD_TASK, String(task.id));
      }
      const ref = taskRef(task.id);
      const started = task;
      this.fork(
        "onboard start",
        this.drivers
          .for(started)
          .start(started, { noWorktree: true })
          .pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                if (result.type !== "failed" && result.type !== "needs") {
                  return;
                }
                this.store.addTurn({
                  taskId: started.id,
                  role: TurnRole.trigger,
                  body: `Could not start the interview: ${result.type === "failed" ? result.error : `it needs a ${result.need.what}`}. y tries again.`,
                });
              }),
            ),
          ),
      );
      return `the interview is starting in ${ref}`;
    });
  }

  // ── project sync (core/sync.ts) ───────────────────────────────────────

  syncTargets(): string[] {
    return this.options.syncer?.targetNames() ?? [];
  }

  // The interview that drafts a project's binding, or a change to it, in
  // a System task's own window; what it drafts waits there for y.
  setupSync(projectId: number): string {
    return this.cannot("sync setup", "it started the sync setup", () => {
      const project = this.store.getProject(projectId);
      if (!project) {
        return `no project ${projectId}`;
      }
      if (this.syncTargets().length === 0) {
        return "no sync target installed: a plugin brings one";
      }
      let task = openSetupTask(this.store, projectId);
      if (!task) {
        const editing = bindingFor(this.store, projectId) !== null;
        task = systemTask(
          this.store,
          setupTitle(project, editing),
          "riker interviews you in this task's terminal about where this project goes and how its states map; the binding it drafts waits here for your approval.",
        );
        linkSetupTask(this.store, projectId, task.id);
      }
      const started = task;
      this.fork(
        "sync setup start",
        this.drivers
          .for(started)
          .start(started, { noWorktree: true })
          .pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                if (result.type !== "failed" && result.type !== "needs") {
                  return;
                }
                this.store.addTurn({
                  taskId: started.id,
                  role: TurnRole.trigger,
                  body: `Could not start the sync setup: ${result.type === "failed" ? result.error : `it needs a ${result.need.what}`}.`,
                });
              }),
            ),
          ),
      );
      return `${project.name}: sync setup starting in ${taskRef(started.id)}`;
    });
  }

  // What the interview reads: the targets, or one target's shape.
  describeSync(
    target: string | null,
    where: Record<string, unknown>,
  ): Effect.Effect<string> {
    return this.reach()(async () => {
      const names = this.syncTargets();
      if (!target) {
        return names.length
          ? `sync targets: ${names.join(", ")}`
          : "no sync target installed";
      }
      const t = this.options.syncer?.target(target);
      if (!t) {
        return `no sync target ${target}: the targets are ${names.join(", ") || "none"}`;
      }
      try {
        return await t.describe(where);
      } catch (err) {
        return `${target} could not be read: ${errorMessage(err)}`;
      }
    });
  }

  // A drafted binding, checked by core and by its target, put on the
  // project's setup task for the owner's approval. Nothing is bound here.
  proposeSync(
    projectId: number,
    text: string,
    itemUrl: string | null,
    by: string,
  ): Effect.Effect<string> {
    return this.cannotEffect(
      "sync propose",
      "it put a sync proposal up: reject it on its task",
      this.reach()(async () => {
        const project = this.store.getProject(projectId);
        if (!project) {
          return `no project ${projectId}`;
        }
        const parsed = parseSettings(text, this.syncTargets());
        if (!parsed.ok) {
          return `not proposed:\n- ${parsed.errors.join("\n- ")}`;
        }
        const target = this.options.syncer!.target(parsed.settings.target)!;
        let errors: string[];
        try {
          errors = await target.check(parsed.settings);
        } catch (err) {
          errors = [`${target.name} could not check it: ${errorMessage(err)}`];
        }
        if (errors.length > 0) {
          return `not proposed:\n- ${errors.join("\n- ")}`;
        }
        let task = openSetupTask(this.store, projectId);
        if (!task) {
          task = systemTask(
            this.store,
            setupTitle(project, bindingFor(this.store, projectId) !== null),
            "A drafted sync binding waits here for your approval.",
          );
          linkSetupTask(this.store, projectId, task.id);
        }
        const id = addProposal(this.store, {
          projectId,
          settings: parsed.settings,
          itemUrl,
          by,
        });
        setProposalTask(this.store, id, task.id);
        this.store.addTurn({
          taskId: task.id,
          role: TurnRole.trigger,
          body: proposalText(
            project,
            parsed.settings,
            target.summary(parsed.settings),
            itemUrl,
          ),
        });
        return `proposed on ${taskRef(task.id)}: the owner approves (y) or rejects (x) it there`;
      }),
    );
  }

  private approveSync(proposalId: number, taskId: number): string {
    const p = acceptProposal(this.store, proposalId);
    if (!p) {
      return "that proposal is no longer open";
    }
    taskClosed(this.store, taskId);
    const project = this.store.getProject(p.projectId);
    this.syncNow(p.projectId);
    return `${project?.name ?? "the project"} now syncs to ${p.settings.target}`;
  }

  unbindSync(projectId: number): string {
    return this.cannot("sync unbind", "it stopped a project's sync", () => {
      const project = this.store.getProject(projectId);
      if (!project) {
        return `no project ${projectId}`;
      }
      return unbind(this.store, projectId)
        ? `${project.name}: sync stopped; nothing in the target was deleted`
        : `${project.name} is not synced`;
    });
  }

  // A pass now, for one project or every bound one.
  syncNow(projectId?: number): string {
    const syncer = this.options.syncer;
    if (!syncer) {
      return "no sync target installed";
    }
    if (projectId !== undefined && !bindingFor(this.store, projectId)) {
      return `${this.store.getProject(projectId)?.name ?? "that project"} is not synced: set it up first`;
    }
    this.runner.spawn("sync now", () =>
      syncer.tick(new Date(this.runner.now()), projectId),
    );
    return "syncing now";
  }

  // The owner's mark: a project done, or open again. Never from its plan.
  setProjectDone(projectId: number, done: boolean): string {
    const project = this.store.getProject(projectId);
    if (!project) {
      throw new Error(`no project ${projectId}`);
    }
    if (!this.store.setProjectDone(projectId, done)) {
      return done
        ? `${project.name} is already done`
        : `${project.name} is not done`;
    }
    return done ? `${project.name}: marked done` : `${project.name}: reopened`;
  }

  syncView(projectId: number): SyncView | null {
    return syncView(
      this.store,
      projectId,
      this.options.syncer ?? null,
      new Date(this.runner.now()),
    );
  }

  // A line the owner said, written straight into LEARNED.md.
  remember(line: string): void {
    this.cannot("remember", "it wrote LEARNED.md: edit it there", () => {
      const text = readDoc(DocName.learned);
      const marker = "## What you care about";
      const at = text.indexOf(marker);
      const next =
        at === -1
          ? `${text.trimEnd()}\n\n${marker}\n- ${line}\n`
          : text.replace(marker, `${marker}\n- ${line}`);
      writeDoc(DocName.learned, next);
    });
  }

  // ── the Board's knowledge ─────────────────────────────────────────────

  addKnowledge(topic: string, title: string, body: string): void {
    this.store.addKnowledge(topic, title, body, OWNER);
  }

  // The hooks are offered once, with the first project made or adopted.
  offerHooksOnce(): boolean {
    if (this.store.kvGet(HOOKS_OFFERED)) {
      return false;
    }
    this.store.kvSet(HOOKS_OFFERED, "1");
    return true;
  }
}

// Whether from waits on to, directly or through the tasks it waits on.
// Making a task is not undone: ignore drops it.
function madeTask(task: TaskRow | null): UndoDraft | null {
  return task
    ? {
        type: "cannot",
        what: `new ${taskRef(task.id)}`,
        why: "a task made is not unmade: x (ignore) drops it",
      }
    : null;
}

function waitsOn(
  store: Store,
  from: number,
  to: number,
  seen = new Set<number>(),
): boolean {
  if (from === to) {
    return true;
  }
  if (seen.has(from)) {
    return false;
  }
  seen.add(from);
  return store.blockersOf(from).some((id) => waitsOn(store, id, to, seen));
}
