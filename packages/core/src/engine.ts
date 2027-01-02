// The loop, in one place: something arrives, it gets a verdict, the verdict
// decides who does the work, and whatever comes out waits for you. The engine
// is what runs: the pollers, the agent pool, the Advisor's clock, the moves
// drain and the tmux watch. The owner's moves themselves live on its desk.

import type * as Effect from "effect/Effect";
import { ADVISOR_CALL_LIMIT_MS, advisorDue, runAdvisor } from "./advisor";
import {
  failedLine,
  markAutoFailed,
  readyStep,
  startedLine,
  type StepVerdict,
} from "./auto-start";
import { runDocPass } from "./doc-pass";
import { indexInBackground } from "./knowledge-search";
import { AgentPool, type CodingLaunch } from "./agents";
import { CORE_KEYS, type ConfigSource } from "./config";
import { now, Table } from "./db";
import { Desk } from "./desk";
import { Drafts } from "./outbound";
import { syncDocs } from "./doc-sync";
import { refreshInstalls } from "./install";
import { Drivers } from "./driver";
import { checkMerge, checkMerges } from "./merge";
import { authorPushes } from "./review-wait";
import { incomingFeedback } from "./review-forward";
import { ReviewMergeAct, settleMergedReviews } from "./review-merge";
import { journalTick } from "./journal";
import { Syncer } from "./sync";
import { NextStepAsker } from "./next-step";
import {
  dueWakes,
  queueWakes,
  wakeLines,
  wakePendingFor,
  wakesPending,
} from "./manager";
import { parsePlan, readPlan, stepFor } from "./plan";
import { errorMessage, logger } from "./log";
import { count, measure, perfStart } from "./perf";
import { holdForStart, recoverAtBoot } from "./lifecycle";
import { rikerTools, serveTools, type AgentTool } from "./agent-tools";
import { drainMoves, makeMove, runMove, type MoveOutcome } from "./moves";
import * as projects from "./projects";
import type { Seams } from "./seams";
import type { Store, NewMessage } from "./store";
import { ActionEvent } from "./task-actions";
import { settleStaleTurns } from "./turn-check";
import { checkBackground } from "./background";
import { fireDue } from "./timers";
import { plainRunner, type Runner } from "./runner";
import { Job, plainJobs, type Jobs } from "./jobs";
import { expireInbox } from "./inbox";
import {
  offStatus,
  type Connector,
  type ConnectorContext,
  type ConnectorStatus,
  type PluginContributions,
  pluginsNow,
  type RikerPlugin,
  type Triage,
  type TriageEffect,
} from "./plugins";
import {
  AgentState,
  ProjectEventKind,
  SessionKind,
  TaskEventKind,
  TaskStatus,
  TurnRole,
  type ProjectRow,
  type TaskRow,
} from "./types";

export type { ConnectorState, ConnectorStatus } from "./plugins";

// Each connector's line by its name, and the Advisor's.
export type EngineStatus = Record<string, ConnectorStatus> & {
  advisor: ConnectorStatus;
};

export interface EngineOptions {
  // config.json for a real Riker, fixedConfig for tests and the fixture day.
  // Everything the engine owns reads it through this, never a global.
  config: ConfigSource;
  // What it reaches outside Riker through (core/seams.ts), handed to
  // everything it owns.
  seams: Seams;
  // The store over the engine's database, handed to everything it owns.
  store: Store;
  // Fixture mode: no pollers, no Advisor clock.
  offline?: boolean;
  // Replaces the coding agent's command line (fixture mode's fake claude).
  launchOverride?: (task: TaskRow, launch: CodingLaunch) => CodingLaunch;
  // Fixture mode has no checkouts: coding windows open in scratch.
  noWorktrees?: boolean;
  onLearned?: (line: string) => void;
  // What other packages add (core/plugins.ts): triage, connections.
  plugins?: readonly RikerPlugin[];
  // The plugins' parts, in their order, when the caller built their layers
  // (engine-layer.ts, in its scope); else the engine builds them now and
  // closes them at stop.
  pluginContributions?: readonly PluginContributions[];
  // Runs the engine's loops, the desk's start hold and the work they fire,
  // and says what time it is (core/runner.ts). Plain timers unless engine-layer.ts
  // hands in fibers.
  runner?: Runner;
  // What a job that reaches a door does when its call fails
  // (core/jobs.ts): logged by name unless engine-layer.ts hands in its
  // per-tag handlers.
  jobs?: Jobs;
}

const EVENTS_CURSOR = "actions.events";
const WAKE_CURSOR = "manager.wake.events";
const AUTO_CURSOR = "auto.events";
const AUTO_PROJECTS_CURSOR = "auto.projects";

// What may move a plan forward: a step done or dropped, unblocked, its
// agent finished or its session over.
const AUTO_KINDS: ReadonlySet<string> = new Set([
  TaskEventKind.done,
  TaskEventKind.dropped,
  TaskEventKind.unblocked,
  TaskEventKind.finished,
  TaskEventKind.ended,
]);

export const RECONCILE_SAFETY_MS = 5 * 60_000;

// task_events kinds that are action triggers: an agent's finished work
// (sessions.result, set only by workFinished) is ready for review.
const EVENT_TRIGGERS: Record<string, ActionEvent> = {
  finished: ActionEvent.ready,
  merged: ActionEvent.merged,
  done: ActionEvent.done,
};

const log = logger("engine");

const off = offStatus;

export class Engine {
  readonly pool: AgentPool;
  readonly drivers: Drivers;
  readonly desk: Desk;
  private readonly runner: Runner;
  private readonly jobs: Jobs;
  private statusListeners = new Set<(s: EngineStatus) => void>();
  // An Advisor tick, its doc pass included, is under way.
  private advisorRunning = false;
  status: EngineStatus = {
    advisor: off("not started"),
  };
  // Every connector the plugins brought, in their order.
  readonly connectors: readonly Connector[];

  // What the status line and modal list, in order.
  connections(): readonly Pick<
    Connector,
    "name" | "label" | "quietWhenOff" | "hint"
  >[] {
    return this.connectors;
  }

  private readonly judge: Triage | null;
  readonly store: Store;
  // Riker's own tools and the plugins', which the pool binds to a task.
  readonly tools: readonly AgentTool[];

  // Mirrors bound projects to the plugins' trackers (core/sync.ts).
  readonly syncer: Syncer;

  // Closes the plugins' layers this engine built itself.
  private readonly closePlugins: () => void;

  constructor(private options: EngineOptions) {
    const { config } = options;
    this.runner = options.runner ?? plainRunner();
    this.jobs = options.jobs ?? plainJobs(this.runner);
    const keys = new Set<string>(CORE_KEYS);
    for (const section of (options.plugins ?? []).flatMap(
      (p) => p.config ?? [],
    )) {
      if (keys.has(section.key)) {
        throw new Error(`config key ${section.key} is taken`);
      }
      keys.add(section.key);
    }
    let plugins = options.pluginContributions;
    if (plugins) {
      this.closePlugins = () => {};
    } else {
      const built = pluginsNow(options.plugins ?? [], {
        config,
        store: options.store,
        seams: options.seams,
      });
      plugins = built.parts;
      this.closePlugins = () => built.close();
    }
    const judges = plugins.flatMap((p) => (p.triage ? [p.triage] : []));
    if (judges.length > 1) {
      throw new Error("more than one plugin brings triage");
    }
    this.judge = judges[0] ?? null;
    this.connectors = plugins.flatMap((p) => p.connectors ?? []);
    const names = new Set<string>(["advisor"]);
    for (const c of this.connectors) {
      if (names.has(c.name)) {
        throw new Error(`two connectors are called ${c.name}`);
      }
      names.add(c.name);
      this.status = { ...this.status, [c.name]: off("not started") };
    }
    this.store = options.store;
    this.syncer = new Syncer({
      store: options.store,
      seams: options.seams,
      config,
      targets: plugins.flatMap((p) => p.syncTargets ?? []),
    });
    const drafts = Drafts.of(plugins, options.seams);
    this.tools = [
      ...rikerTools({
        store: options.store,
        seams: options.seams,
        config,
        move: (verb, args, by) =>
          this.runner.track(() =>
            makeMove(this.store, this.desk, verb, args, by),
          ),
      }),
      ...plugins.flatMap((p) => p.tools ?? []),
    ];
    this.pool = new AgentPool({
      config,
      store: options.store,
      seams: options.seams,
      drafts,
      assistantLines: (c) => plugins.flatMap((p) => p.assistant?.(c) ?? []),
      tools: (task) => serveTools(this.tools, task),
      runner: this.runner,
    });
    this.drivers = new Drivers({
      pool: this.pool,
      store: options.store,
      seams: options.seams,
      config,
      noWorktrees: options.noWorktrees,
      launchOverride: options.launchOverride,
      runner: this.runner,
    });
    this.desk = new Desk({
      drivers: this.drivers,
      store: options.store,
      seams: options.seams,
      runner: this.runner,
      config,
      offline: options.offline,
      onLearned: options.onLearned,
      triage: this.judge ?? undefined,
      drafts,
      guards: plugins.flatMap((p) => p.guards ?? []),
      reviews: plugins.find((p) => p.reviews)?.reviews,
      syncer: this.syncer,
      sections: (options.plugins ?? []).flatMap((p) => p.config ?? []),
    });
    for (const c of this.connectors) {
      c.attach(this.connectorContext(c));
    }
  }

  onStatus(listener: (s: EngineStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private connectorContext(c: Connector): ConnectorContext {
    return {
      status: () => this.status[c.name] ?? off("not started"),
      setStatus: (next) => this.setStatus(c.name, next),
      ingest: (messages) => this.ingest(messages),
      every: (schedule, work) => {
        const label = `${c.name}.poll`;
        this.runner.repeat(label, schedule, () => {
          this.runner.spawn(label, work);
        });
      },
      say: (taskId, text, author) =>
        this.desk.run(this.desk.say(taskId, text, author)),
      wake: (taskId, reason) => {
        const task = this.store.getTask(taskId);
        if (task) {
          this.drivers.for(task).wake(task, reason);
        }
      },
      runMove: (verb, args, by) => this.runMove(verb, args, by),
      checkMerges: () => this.checkMerges(),
    };
  }

  private setStatus(key: string, next: ConnectorStatus): void {
    const prev = this.status[key];
    // A connection changing state is worth a line; each poll is only a trace.
    if (prev.state !== next.state || prev.detail !== next.detail) {
      const fields = { from: prev.state, detail: next.detail };
      if (next.state === "error") {
        log.error(`${key} ${next.state}`, fields);
      } else if (next.state === "polling") {
        log.trace(`${key} polling`, fields);
      } else {
        log.info(`${key} ${next.state}`, fields);
      }
    }
    this.status = { ...this.status, [key]: next };
    for (const l of this.statusListeners) {
      l(this.status);
    }
  }

  // Your setup outside Riker follows Riker when it moves (a new checkout, the
  // compiled binary): stale installs are rewritten, nothing new goes in.
  private refreshInstalls(): void {
    try {
      const names = refreshInstalls();
      if (names.length) {
        log.info("refreshed installs", { names: names.join(",") });
      }
    } catch (err) {
      log.error("refresh installs failed", { error: errorMessage(err) });
    }
  }

  // The brain docs at start: the SOUL rename, shipped updates, the
  // onboarding offer (not on the fixture day). A failure costs a notice,
  // never the start.
  private syncDocs(): void {
    try {
      syncDocs(this.store, { offer: !this.options.offline });
    } catch (err) {
      log.error("doc sync failed", { error: errorMessage(err) });
    }
  }

  start(): void {
    this.syncDocs();
    if (!this.options.offline) {
      this.refreshInstalls();
    }
    this.store.homeTask();
    try {
      this.desk.foldBriefs();
      this.desk.fencePlans();
    } catch (err) {
      log.error("plan upkeep failed", { error: errorMessage(err) });
    }
    this.recoverSessions();
    this.checkAllAuto();
    this.spawn("reconcile", () => this.reconcile());
    this.runner.every("engine.tick", 30_000, () => {
      this.spawn("reconcile", () => this.reconcile("tick"));
      this.watchTmux();
    });
    this.watchTmux();
    this.fireTimers();
    this.runner.every("engine.timers", 30_000, () => {
      this.fireTimers();
    });
    this.expireInbox();
    this.runner.every("engine.inbox_expiry", 60 * 60_000, () => {
      this.expireInbox();
    });
    this.watchMoves();
    this.runner.every("engine.events", 2_000, () => {
      this.fireEventActions();
      this.spawn("journals", () => this.writeJournals());
      for (const id of this.turnEnds()) {
        this.jobs.spawn(Job.merges, () => this.recheckMerge(id));
      }
    });
    if (this.options.offline) {
      for (const c of this.connectors) {
        this.setStatus(c.name, off("fixture mode"));
      }
      this.setStatus("advisor", off("fixture mode"));
      return;
    }
    this.spawn("triage", () => this.resumeTriage());
    // Retries come due on their own clock.
    this.runner.every("engine.triage", 15_000, () => {
      this.spawn("triage", () => this.triageInbox());
    });
    this.runner.every("engine.next_steps", 15_000, () => {
      this.spawn("next steps", () => this.askNextSteps());
    });
    const config = this.options.config.get();
    log.info("engine start", {
      connectors: this.connectors.map((c) => c.name).join(","),
      maxActiveAgents: config.maxActiveAgents,
    });
    for (const c of this.connectors) {
      c.start();
    }
    this.runner.every("engine.advisor", 10 * 60_000, () => {
      this.spawn("advisor", () => this.advisorTick());
    });
    this.runner.after(20_000, () => {
      this.spawn("advisor", () => this.advisorTick());
    });
    this.runner.every("engine.sync", 15_000, () => {
      this.jobs.spawn(Job.sync, () =>
        this.syncer.tick(new Date(this.runner.now())),
      );
    });
    // A local merge needs no network, so it has its own clock.
    this.spawn("merges", () => this.checkMerges());
    this.runner.every("engine.merges", 2 * 60_000, () => {
      this.spawn("merges", () => this.checkMerges());
    });
  }

  // Due timers become messages on the inbox (core/timers.ts); the worker
  // routes them to their tasks like any other. One missed while Riker was
  // closed fires once, here at start.
  fireTimers(at = new Date(this.runner.now())): number {
    let fired = 0;
    try {
      fired = measure("engine.timers", () => fireDue(this.store, at).length);
    } catch (err) {
      log.error("timers failed", { err: errorMessage(err) });
    }
    if (fired) {
      log.info("timers fired", { fired });
      if (!this.options.offline) {
        this.spawn("triage", () => this.triageInbox());
      }
    }
    return fired;
  }

  // Archives Inbox rows past config inbox.expireDays (core/inbox.ts).
  expireInbox(at = new Date(this.runner.now())): number {
    try {
      const { messages, ideas } = expireInbox(
        this.store,
        this.options.config.get(),
        at,
      );
      if (messages + ideas > 0) {
        log.info("inbox archived", { messages, ideas });
      }
      return messages + ideas;
    } catch (err) {
      log.error("inbox expiry failed", { err: errorMessage(err) });
      return 0;
    }
  }

  private merging = false;

  // Each open task's agent state at the last look, null before the first.
  private agentSeen: Map<number, AgentState> | null = null;
  private tasksVersion = -1;

  // Tasks whose agent's turn ended since the last look: its state left
  // working (claude's Stop, riker-tools done, its window closing). The turn
  // that merged a PR is one of these, and the clocks may be minutes (or a
  // rate limit) away. Read only when tasks changed; the first look only
  // learns where things stand.
  turnEnds(): number[] {
    const v = this.store.tableVersions().tasks;
    if (v === this.tasksVersion) {
      return [];
    }
    this.tasksVersion = v;
    const before = this.agentSeen;
    const after = new Map(
      this.store.agentStates().map((r) => [r.id, r.agent_state]),
    );
    this.agentSeen = after;
    if (!before) {
      return [];
    }
    const ended: number[] = [];
    for (const [id, state] of after) {
      if (
        before.get(id) === AgentState.working &&
        state !== AgentState.working
      ) {
        ended.push(id);
      }
    }
    return ended;
  }

  // One task's merge, now: what its connectors know of it (its PR), then
  // whether it landed. A task with no branch and no PR costs nothing.
  async recheckMerge(taskId: number): Promise<boolean> {
    const task = this.store.getTask(taskId);
    if (!task) {
      return false;
    }
    for (const c of this.connectors) {
      if (!c.refreshTask) {
        continue;
      }
      try {
        await c.refreshTask(task);
      } catch (err) {
        log.warn("turn-end refresh failed", {
          task: taskId,
          connector: c.name,
          err: errorMessage(err),
        });
      }
    }
    const fresh = this.store.getTask(taskId);
    const changed = fresh
      ? await checkMerge(this.store, this.options.config.get(), fresh)
      : false;
    if (changed) {
      log.info("merge at turn end", { task: taskId });
    }
    return changed;
  }

  async checkMerges(): Promise<void> {
    if (this.merging) {
      return;
    }
    this.merging = true;
    try {
      await this.jobs.run(Job.merges, async () => {
        // First, so a review whose PR merged is closed, not marked merged.
        const reviews = await settleMergedReviews(this.store, (task) =>
          this.runner.run(this.drivers.for(task).close(task)),
        );
        if (reviews.length) {
          log.info("merged reviews", {
            closed: reviews.filter((r) => r.act === ReviewMergeAct.close)
              .length,
            unlinked: reviews.filter((r) => r.act === ReviewMergeAct.unlink)
              .length,
          });
        }
        // A PR read may show a push a review waits for.
        for (const pushed of authorPushes(this.store)) {
          log.info("author pushed", { task: pushed.taskId });
          this.desk.authorPushed(pushed.taskId, pushed.line);
        }
        // And reviews and comments to forward to the agents they are for.
        for (const { taskId, items } of incomingFeedback(
          this.store,
          this.options.config.get(),
          new Date(this.runner.now()).toISOString(),
        )) {
          log.info("feedback forwarded", { task: taskId, items: items.length });
          this.desk.forwardFeedback(taskId, items);
        }
        const changed = await checkMerges(
          this.store,
          this.options.config.get(),
        );
        if (changed) {
          log.info("merge check", { changed });
        }
      });
    } finally {
      this.merging = false;
    }
  }

  stop(): void {
    log.info("engine stop");
    this.runner.stop();
    this.watching?.abort();
    this.watching = null;
    this.closePlugins();
    this.runner.fork("stop turns", this.pool.stopAll());
  }

  // Work nobody awaits, on the engine's books: idle waits for it and stop
  // interrupts it under the engine's layer.
  spawn(label: string, work: () => Promise<unknown> | null): void {
    this.runner.spawn(label, work);
  }

  // Work a caller awaits that the engine still answers for, like spawn's.
  track<T>(work: () => Promise<T>): Promise<T> {
    return this.runner.track(work);
  }

  // An Effect (a desk call's) run to its end on track's terms.
  run<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
    return this.runner.run(effect);
  }

  // Resolves once no spawned or tracked work runs.
  idle(): Promise<void> {
    return this.runner.idle();
  }

  // tmux keeps coding agents alive across restarts; reconcile asks it which
  // still are. Anything else that was live died with the last Riker.
  private recoverSessions(): void {
    recoverAtBoot(
      this.store,
      (taskId) => this.pool.isRunning(taskId),
      (s) => s.kind === SessionKind.tmux,
    );
  }

  // riker-tools asks for moves from another process; its commit bumps
  // data_version, and the engine drains whatever is pending. A slot frees
  // from a hook in another process or from Riker's own stop and tmux watch,
  // which data_version does not show, so the pool's queue is tried each tick.
  private draining = false;
  private watchMoves(): void {
    let seen = -1;
    this.runner.every("engine.moves", 250, () => {
      const v = measure("engine.moves_tick", () => {
        this.pool.drain();
        try {
          this.wakeOnEvents();
        } catch (err) {
          log.error("manager wake failed", { error: errorMessage(err) });
        }
        this.runner.spawn("auto start", () => this.autoStartTick());
        return this.store.dataVersion();
      });
      if (v === seen || this.draining) {
        return;
      }
      seen = v;
      this.runner.spawn("drain moves", () => this.drainMoves());
    });
  }

  // Task events since the last look, as action triggers. task_events is
  // written by triggers, so an agent's `done` from another process is heard
  // here. The first look starts at the newest event: history runs nothing.
  fireEventActions(): number {
    const cursor = this.store.kvGet(EVENTS_CURSOR);
    if (cursor === null) {
      this.store.kvSet(EVENTS_CURSOR, String(this.store.lastTaskEventId()));
      return 0;
    }
    const events = this.store.taskEventsAfter(Number(cursor));
    if (events.length === 0) {
      return 0;
    }
    let queued = 0;
    for (const e of events) {
      const event = EVENT_TRIGGERS[e.kind];
      if (event) {
        queued += this.desk.fireActions(event, e.task_id).length;
      }
    }
    this.store.kvSet(EVENTS_CURSOR, String(events.at(-1)!.id));
    return queued;
  }

  // A plan's manager wakes on the task events it should hear as soon as
  // task_events moves (its trigger counter catches this process's writes
  // and every other's), and again while a wake waits on a running turn.
  private eventsSeen = -1;
  private wakesHeld = true;
  wakeOnEvents(at = Date.now()): number[] {
    const v = this.store.tableVersion(Table.taskEvents);
    if (v === this.eventsSeen && !this.wakesHeld && !wakesPending(this.store)) {
      return [];
    }
    this.eventsSeen = v;
    return this.wakeManagers(at);
  }

  // Task events since the last look, on their own cursor, become each
  // manager's next wake (core/manager.ts); every one whose manager is not
  // mid-turn or waiting for a slot runs now. The first look starts at the
  // newest event. Returns the managers woken.
  wakeManagers(at = Date.now()): number[] {
    const cursor = this.store.kvGet(WAKE_CURSOR);
    if (cursor === null) {
      this.store.kvSet(WAKE_CURSOR, String(this.store.lastTaskEventId()));
    } else {
      const events = this.store.taskEventsAfter(Number(cursor));
      if (events.length) {
        queueWakes(this.store, wakeLines(this.store, events, at), at);
        this.store.kvSet(WAKE_CURSOR, String(events.at(-1)!.id));
      }
    }
    const { due, held } = dueWakes(
      this.store,
      at,
      (id) => this.pool.isRunning(id) || this.pool.isWaiting(id),
    );
    this.wakesHeld = held > 0;
    const woken: number[] = [];
    for (const { managerId, reason, heldMs } of due) {
      const manager = this.store.getTask(managerId);
      if (!manager || manager.status !== TaskStatus.open) {
        continue;
      }
      this.store.addTurn({
        taskId: managerId,
        role: TurnRole.trigger,
        body: reason,
      });
      this.drivers.for(manager).wake(manager, reason);
      log.info("manager woke", { manager: managerId, heldMs });
      woken.push(managerId);
    }
    return woken;
  }

  // ── a plan that starts its next step (core/auto-start.ts) ────────────
  //
  // A project is checked after something moved its plan: a task its plan
  // links done, dropped, unblocked, finished or ended, the owner turning
  // auto-start on, and Riker's start. Never on a timer. A check waits while
  // the project's manager has a turn running or a wake held, so it reads
  // the plan as that turn left it. One start per check; a project whose
  // check found no free slot is checked again when any session ends.

  private autoDue = new Set<number>();
  private slotWait = new Set<number>();
  private autoBusy = false;

  // Every project with auto-start on, checked once: at Riker's start.
  checkAllAuto(): void {
    for (const p of this.store.listProjects()) {
      if (p.auto_start) {
        this.autoDue.add(p.id);
      }
    }
  }

  // Task and project events since the last look, each on its own cursor,
  // as projects to check. The first look starts at the newest.
  private autoSeen = "";
  private markAutoChecks(): void {
    const seen = `${this.store.tableVersion(Table.taskEvents)}/${this.store.tableVersion(Table.projectEvents)}`;
    if (seen === this.autoSeen) {
      return;
    }
    this.autoSeen = seen;
    const cursor = this.store.kvGet(AUTO_CURSOR);
    if (cursor === null) {
      this.store.kvSet(AUTO_CURSOR, String(this.store.lastTaskEventId()));
    } else {
      const events = this.store.taskEventsAfter(Number(cursor));
      if (events.length) {
        const auto = this.store.listProjects().filter((p) => p.auto_start);
        const plans = auto.map((p) => ({
          p,
          plan: parsePlan(readPlan(this.store, p)),
        }));
        for (const e of events) {
          if (e.kind === TaskEventKind.ended) {
            for (const id of this.slotWait) {
              this.autoDue.add(id);
            }
          }
          if (!AUTO_KINDS.has(e.kind)) {
            continue;
          }
          const task = this.store.getTask(e.task_id);
          for (const { p, plan } of plans) {
            if (task && stepFor(this.store, plan, task)) {
              this.autoDue.add(p.id);
            }
          }
        }
        this.store.kvSet(AUTO_CURSOR, String(events.at(-1)!.id));
      }
    }
    const pcursor = this.store.kvGet(AUTO_PROJECTS_CURSOR);
    if (pcursor === null) {
      this.store.kvSet(
        AUTO_PROJECTS_CURSOR,
        String(this.store.lastProjectEventId()),
      );
      return;
    }
    const toggles = this.store.projectEventsAfter(Number(pcursor));
    for (const e of toggles) {
      if (e.kind === ProjectEventKind.autoOn) {
        this.autoDue.add(e.project_id);
      } else {
        this.autoDue.delete(e.project_id);
        this.slotWait.delete(e.project_id);
      }
    }
    if (toggles.length) {
      this.store.kvSet(AUTO_PROJECTS_CURSOR, String(toggles.at(-1)!.id));
    }
  }

  // Checks every project due whose manager is not mid-turn, starting at
  // most one step in each. Returns the tasks started.
  async autoStartTick(): Promise<number[]> {
    if (this.autoBusy) {
      return [];
    }
    this.autoBusy = true;
    const started: number[] = [];
    try {
      this.markAutoChecks();
      // A copy: a failed start puts its project back for the next tick, and
      // a Set's loop would visit it again in this one.
      for (const id of Array.from(this.autoDue)) {
        const project = this.store.getProject(id);
        if (!project?.auto_start) {
          this.autoDue.delete(id);
          continue;
        }
        const manager = this.store.managerOf(id);
        if (
          manager &&
          (this.pool.isRunning(manager.id) ||
            this.pool.isWaiting(manager.id) ||
            wakePendingFor(this.store, manager.id))
        ) {
          continue;
        }
        this.autoDue.delete(id);
        const taskId = await this.autoCheck(project);
        if (taskId !== null) {
          started.push(taskId);
        }
      }
    } catch (err) {
      log.error("auto-start failed", { error: errorMessage(err) });
    } finally {
      this.autoBusy = false;
    }
    return started;
  }

  private async autoCheck(project: ProjectRow): Promise<number | null> {
    const config = this.options.config.get();
    const slotFree = this.pool.active() < config.maxActiveAgents;
    const reading = await readyStep(this.store, project, {
      config,
      mux: this.options.seams.mux,
      slotFree,
    });
    if (!slotFree) {
      this.slotWait.add(project.id);
    } else {
      this.slotWait.delete(project.id);
    }
    const v = reading.ready;
    if (!v?.task) {
      return null;
    }
    const task = v.task;
    let result = await this.desk.run(
      this.desk.startAgent(task.id, { by: "auto" }),
    );
    if (result.type === "needs" && result.need.what === "branch") {
      result = await this.desk.run(
        this.desk.startAgent(task.id, {
          by: "auto",
          branch: result.need.suggested,
        }),
      );
    }
    log.info("auto-start", {
      project: project.id,
      task: task.id,
      result: result.type,
    });
    switch (result.type) {
      case "started":
        this.tellManager(project, startedLine(reading, v));
        return task.id;
      case "queued":
        // Never left to run later with nobody looking: back to waiting for
        // a Start, and checked again when a session ends.
        this.pool.unqueue(task.id);
        holdForStart(this.store, task.id);
        this.slotWait.add(project.id);
        return null;
      case "starting":
        return null;
      case "needs":
      case "failed": {
        const why =
          result.type === "needs"
            ? `it needs a ${result.need.what}`
            : result.error;
        this.autoFailed(project, v, why);
        return null;
      }
    }
  }

  private autoFailed(project: ProjectRow, v: StepVerdict, why: string): void {
    markAutoFailed(this.store, v.task!.id, why);
    this.tellManager(project, failedLine(v, why));
    // The next ready step may go now that this one is skipped.
    this.autoDue.add(project.id);
  }

  // A line in the manager's chat, read by its next turn; it wakes nothing.
  private tellManager(project: ProjectRow, line: string): void {
    const manager = this.store.managerOf(project.id);
    if (manager && manager.status === TaskStatus.open) {
      this.store.addTurn({
        taskId: manager.id,
        role: TurnRole.trigger,
        body: line,
      });
    }
  }

  // Task events into project journals and stories (core/journal.ts), on
  // their own cursor. A watcher call may take a while; ticks meanwhile
  // pass.
  async writeJournals(): Promise<number> {
    const tick = await this.jobs.run(Job.journals, () =>
      journalTick(this.store, this.options.seams, this.options.config.get()),
    );
    return tick.ok ? tick.value : 0;
  }

  // The next step of a task whose write-up, notes and last turn name none.
  private nextStepAsker = new NextStepAsker();
  async askNextSteps(): Promise<number> {
    const tick = await this.jobs.run(Job.nextSteps, () =>
      this.nextStepAsker.tick(
        this.store,
        this.options.seams,
        this.options.config.get(),
      ),
    );
    return tick.ok ? tick.value : 0;
  }

  async drainMoves(): Promise<number> {
    this.draining = true;
    const done = perfStart("engine.drain_moves");
    let moves = 0;
    try {
      moves = await drainMoves(this.store, this.desk);
      return moves;
    } finally {
      done({ moves });
      this.draining = false;
    }
  }

  runMove(
    verb: string,
    args: Record<string, string>,
    by = "you",
  ): Promise<MoveOutcome> {
    return runMove(this.store, this.desk, verb, args, by);
  }

  // ── ingest ──────────────────────────────────────────────────────────────

  // A poller only inserts (a duplicate is refused) and moves its cursor on
  // after; triage is the worker's, so a crash between the two loses nothing.
  private ingest(messages: NewMessage[]): number {
    let fresh = 0;
    for (const m of messages) {
      const row = measure("engine.insert_message", () =>
        this.store.insertMessage(m),
      );
      if (!row) {
        continue;
      }
      fresh++;
      this.judge?.arrived?.(this.store, row);
    }
    if (fresh && !this.options.offline) {
      this.spawn("triage", () => this.triageInbox());
    }
    return fresh;
  }

  // The inbox's one worker: GitHub's and Slack's messages wait their turn
  // here, oldest first. A call while it runs asks for one more pass, so a
  // message inserted mid-run is not left until the next tick.
  private triaging: Promise<number> | null = null;
  private triageAgain = false;
  triageInbox(): Promise<number> {
    const judge = this.judge;
    if (!judge) {
      return Promise.resolve(0);
    }
    if (this.triaging) {
      this.triageAgain = true;
      return this.triaging;
    }
    const run = async (): Promise<number> => {
      let ran = 0;
      do {
        this.triageAgain = false;
        for (;;) {
          const next = await this.jobs.run(Job.triage, () =>
            judge.next(
              this.store,
              this.options.seams,
              this.options.config.get(),
            ),
          );
          // A failed one's messages wait for their retry; the next tick
          // goes on.
          if (!next.ok || !next.value) {
            break;
          }
          const done = next.value;
          ran++;
          log.debug("triaged", {
            messages: done.messages.join(","),
            verdict: done.outcome.verdict,
            task: done.outcome.taskId,
            reason: done.outcome.reason,
          });
          // The chain ran on the latest of a burst: that one's words.
          this.desk.afterTriage(
            done.outcome,
            this.store.getMessage(done.messages.at(-1)!),
          );
        }
      } while (this.triageAgain);
      return ran;
    };
    this.triaging = run().finally(() => {
      this.triaging = null;
    });
    return this.triaging;
  }

  // At start: claims a Riker that died left are new again, and the worker
  // takes whatever waits (inserted, never triaged; a retry come due).
  resumeTriage(): Promise<number> {
    if (!this.judge) {
      return Promise.resolve(0);
    }
    const reset = this.store.resetTriaging();
    if (reset) {
      log.info("triage claims reset", { messages: reset });
    }
    return this.triageInbox();
  }

  runEffects(effects: TriageEffect[]): void {
    this.desk.runEffects(effects);
  }

  async pollNow(): Promise<void> {
    await Promise.all(
      this.connectors.map(async (c) => {
        await c.pollNow?.();
      }),
    );
  }

  private async advisorTick(force = false): Promise<void> {
    if (
      !force &&
      !advisorDue(
        this.store.kvGet("advisor.lastRun"),
        new Date(this.runner.now()),
      )
    ) {
      return;
    }
    // advisor.lastRun is written only when a run ends, so a run still in
    // flight looks due to every tick that comes while it waits.
    if (this.advisorRunning) {
      log.debug("advisor tick skipped: a run is in flight", { force });
      return;
    }
    this.advisorRunning = true;
    try {
      await this.advisorRun(force);
    } finally {
      this.advisorRunning = false;
    }
  }

  private async advisorRun(force: boolean): Promise<void> {
    this.setStatus("advisor", { ...this.status.advisor, state: "polling" });
    const done = log.time("advisor run", { force });
    const limit = new AbortController();
    const cancelLimit = this.runner.after(ADVISOR_CALL_LIMIT_MS, () => {
      limit.abort();
    });
    try {
      const { added, skipped } = await runAdvisor(
        this.store,
        this.options.seams,
        this.options.config.get(),
        new Date(this.runner.now()),
        force,
        limit.signal,
      );
      done({ added, skipped: skipped ?? null });
      this.setStatus("advisor", {
        state: "ok",
        detail: skipped
          ? `skipped: ${skipped}`
          : added
            ? `${added} new ideas`
            : "nothing new",
        at: now(),
      });
    } catch (err) {
      done({ ok: false, err, timedOut: limit.signal.aborted });
      this.setStatus("advisor", {
        state: "error",
        detail: limit.signal.aborted
          ? `no answer in ${ADVISOR_CALL_LIMIT_MS / 60_000} min; the next tick asks again`
          : errorMessage(err),
        at: now(),
      });
    } finally {
      cancelLimit();
    }
    // Knowledge's vectors, before the doc pass reads them.
    await indexInBackground(this.options.seams).catch((err: unknown) =>
      log.warn("knowledge index failed", { error: errorMessage(err) }),
    );
    // The daily doc pass rides the same clock; it gates itself.
    await this.jobs.run(Job.docPass, () =>
      runDocPass(
        this.store,
        this.options.seams,
        this.options.config.get(),
        new Date(this.runner.now()),
        force,
      ),
    );
  }

  advisorNow(): Promise<void> {
    return this.advisorTick(true);
  }

  private watching: AbortController | null = null;

  // One watch at a time; when it ends (no server yet, or it went away) the
  // next poll tick starts another.
  private watchTmux(): void {
    if (this.watching) {
      return;
    }
    const abort = new AbortController();
    this.watching = abort;
    projects
      .watchTmux(
        this.options.seams,
        this.runner,
        () => {
          count("engine.tmux_event");
          this.spawn("reconcile", () => this.reconcile("tmux"));
        },
        abort.signal,
      )
      .catch((err) => log.debug("tmux watch ended", { err: errorMessage(err) }))
      .finally(() => {
        if (this.watching === abort) {
          this.watching = null;
        }
      });
  }

  private async copyLegacyTags(): Promise<void> {
    const tagged = await projects.copyLegacyTags(this.options.seams);
    if (tagged) {
      log.info("copied aug's tmux tags", { tagged });
    }
  }

  private reconciling: Promise<void> | null = null;
  private reconcileNext: string | null = null;
  private tmuxCheckedAt = 0;

  // One at a time: calls made while one runs fold into one more run after
  // it, so a burst of tmux events costs two reads of tmux, not one each.
  reconcile(by = "start"): Promise<void> {
    if (this.reconciling) {
      if (this.reconcileNext === null || this.reconcileNext === "tick") {
        this.reconcileNext = by;
      }
      return this.reconciling;
    }
    this.reconciling = this.reconcileOnce(by).finally(() => {
      this.reconciling = null;
      const next = this.reconcileNext;
      this.reconcileNext = null;
      if (next) {
        this.spawn("reconcile", () => this.reconcile(next));
      }
    });
    return this.reconciling;
  }

  // While the watch runs it hears every window and session change, so the
  // poll reads tmux only every RECONCILE_SAFETY_MS, for an event it missed.
  private tmuxDue(by: string): boolean {
    return (
      by !== "tick" ||
      !this.watching ||
      this.runner.now() - this.tmuxCheckedAt >= RECONCILE_SAFETY_MS
    );
  }

  private async reconcileOnce(by: string): Promise<void> {
    // Before the first read, which knows windows by Riker's tags only.
    if (by === "start") {
      await this.jobs.run(Job.tmuxTags, () => this.copyLegacyTags());
    }
    if (this.tmuxDue(by)) {
      const done = perfStart("engine.reconcile", { by });
      const read = await this.jobs.run(Job.reconcile, () =>
        projects.reconcile(this.store, this.options.seams),
      );
      if (read.ok) {
        this.tmuxCheckedAt = this.runner.now();
      }
      done(read.ok ? undefined : { ok: false });
    }
    try {
      const settled = settleStaleTurns(this.store);
      if (settled.length) {
        log.info("stale turns settled", { sessions: settled });
      }
    } catch (err) {
      log.warn("turn check failed", { err: errorMessage(err) });
    }
    try {
      checkBackground(this.store);
    } catch (err) {
      log.warn("background check failed", { err: errorMessage(err) });
    }
  }
}
