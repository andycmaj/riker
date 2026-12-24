// What the views read, each read naming the tables it queries. The TUI
// passes a `track` that subscribes to those tables' versions, so a write
// re-runs only the views over what it touched. Views (TUI components) read
// through here, never from the store directly.

import { syncView } from "./sync-setup";
import { buildPrLens, lensPrs } from "./my-prs";
import { Table } from "./db";
import { documents } from "./documents";
import { threadsByTask } from "./followed";
import { inboxCount, inboxRows, inboxRuns } from "./inbox";
import { boardColumnOf, type BoardColumn } from "./lanes";
import { projectSummary, railProjects } from "./lookup";
import { namesByIdentity } from "./people";
import { perfOn, timing } from "./perf";
import { projectPlan } from "./plan";
import { prsByTask, taskPr, taskPrStatus, workPrs } from "./pr";
import { buildRail, localDay, type RailSection } from "./rail";
import { spendReport } from "./spend";
import { canSend } from "./review-forward";
import { nextSteps } from "./next-step";
import type { Store } from "./store";
import { timerRows } from "./timers";
import { winDetail, winsDay } from "./wins-board";
import { Kind, SessionKind, type TaskRow } from "./types";

export type Track = (tables: readonly Table[]) => void;

// A task's brief can be edited until an agent has started from it. Coding
// work's agent is the claude in tmux: a chat session from before the task
// became coding never read the coding brief, and no start resumes it.
export function briefEditable(store: Store, taskId: number): boolean {
  const task = store.getTask(taskId);
  if (!task || task.kind === Kind.home || task.kind === Kind.manager) {
    return false;
  }
  if (task.kind === Kind.coding) {
    return !store
      .sessionsForTask(taskId)
      .some((s) => s.kind === SessionKind.tmux);
  }
  return !store.latestSession(taskId);
}

function rail(store: Store, now: Date, pending: Set<number>): RailSection[] {
  const tasks = store.listTasks();
  const lastHeard = store.lastHeardByTask(
    tasks.filter((t) => t.waiting_on).map((t) => t.id),
  );
  const reviews = store.tasksFromReviewRequests();
  // A review has waited since someone last asked or wrote on it.
  const asked = store.lastHeardByTask(reviews);
  const held = prsByTask(store);
  return buildRail({
    home: store.homeTask(),
    projects: railProjects(store),
    tasks,
    pendingActions: pending,
    reviews,
    asked,
    lastHeard,
    now,
    prStates: held.states,
    prs: held.prs,
    feedback: held.feedback,
    threads: threadsByTask(store),
    blockers: store.allBlockers(),
    wins: store.winsOn(localDay(now)),
    due: store.ringingTimers(),
  });
}

function board(
  store: Store,
  pending: Set<number>,
): Record<BoardColumn, TaskRow[]> {
  const today = new Date().toISOString().slice(0, 10);
  const out: Record<BoardColumn, TaskRow[]> = {
    working: [],
    waiting: [],
    idle: [],
    left: [],
    ready: [],
  };
  for (const task of store.listTasks()) {
    const col = boardColumnOf(
      task,
      { hasPendingAction: pending.has(task.id) },
      today,
    );
    if (col) {
      out[col].push(task);
    }
  }
  return out;
}

function searchSources(store: Store, taskIds: number[]) {
  return {
    messages: store.messagesForTasks(taskIds),
    turns: store.turnsForTasks(taskIds),
    people: namesByIdentity(store),
  };
}

const T = Table;

// Past this many, the list is a backlog to clear, not one to read whole.
const TIMER_LIST_MAX = 500;

// What a read needs from the desk: whether a task's agent runs. A tmux one
// is its latest session; a chat one is the pool, which moves with the task.
export interface LiveCheck {
  isLive(task: TaskRow): boolean;
}

type Read = readonly [readonly Table[], (...args: never[]) => unknown];

// Each read and the tables behind it. A read that calls another module
// (lookup, pr, the desk) lists every table that module's queries touch.
function reads(store: Store, desk: LiveCheck) {
  // A read that takes the store first, with this one given.
  const on =
    <A extends unknown[], R>(fn: (store: Store, ...args: A) => R) =>
    (...args: A): R =>
      fn(store, ...args);
  return {
    home: [[T.tasks], store.homeTask],
    manager: [[T.tasks], store.managerOf],
    task: [[T.tasks], store.getTask],
    tasksForProject: [[T.tasks], store.tasksForProject],
    tasksWithPendingAction: [[T.turns], store.tasksWithPendingAction],
    turns: [[T.turns], store.turnsForTask],
    pendingAction: [[T.turns], store.pendingAction],
    latestActionTurns: [[T.turns], store.latestActionTurns],
    nextSteps: [[T.tasks, T.digests, T.notes, T.turns], on(nextSteps)],
    messages: [[T.messages], store.messagesForTask],
    message: [[T.messages], store.getMessage],
    taskLinks: [[T.edges, T.subjects], store.linksForTask],
    taskSubjects: [[T.edges, T.subjects], store.subjectsOfTask],
    followedThreads: [
      [T.edges, T.subjects, T.messages],
      (taskId: number) => threadsByTask(store).get(taskId) ?? [],
    ],
    related: [[T.edges, T.subjects, T.tasks], store.related],
    timers: [[T.timers], store.timersForTask],
    pendingTimers: [[T.timers], store.pendingTimers],
    // The Board's Timers tab: every timer set, and every one still ringing.
    timerList: [
      [T.timers, T.messages],
      () =>
        timerRows(
          store.pendingTimers(TIMER_LIST_MAX),
          store.ringingTimerMessages(),
          store.getTimer,
        ),
    ],
    story: [[T.stories], store.currentStory],
    latestSession: [[T.sessions], store.latestSession],
    isLive: [[T.sessions, T.tasks], (task: TaskRow) => desk.isLive(task)],
    prStatus: [[T.prStatus], store.prStatus],
    taskPr: [[T.tasks, T.edges, T.subjects, T.messages], on(taskPr)],
    reviewNode: [[T.subjects, T.edges], store.reviewNode],
    reviewSend: [[T.reviewSends], store.reviewSend],
    // Whether an Inbox message can go to a task's agent as feedback.
    sendable: [
      [T.messages, T.tasks, T.edges, T.subjects],
      (messageId: number) => {
        const m = store.getMessage(messageId);
        return m !== null && canSend(store, m);
      },
    ],
    taskPrStatus: [
      [T.tasks, T.edges, T.subjects, T.messages, T.prStatus],
      on(taskPrStatus),
    ],
    workPrs: [
      [T.tasks, T.edges, T.subjects, T.messages, T.prStatus],
      on(workPrs),
    ],
    briefEditable: [[T.tasks, T.sessions], on(briefEditable)],
    startedTasks: [[T.tasks, T.sessions], store.startedTaskIds],
    proposals: [[T.proposals], store.proposalsForTask],
    project: [[T.projects], store.getProject],
    projects: [[T.projects], store.listProjects],
    projectsById: [[T.projects], store.projectsById],
    projectLinks: [[T.edges, T.subjects], store.linksForProject],
    projectSummary: [[T.tasks], on(projectSummary)],
    // The file is not a table: a write through Riker adds a plan version.
    plan: [
      [T.projects, T.planVersions, T.tasks, T.edges, T.subjects, T.kv],
      on(projectPlan),
    ],
    // A bound project's sync. The read model has no syncer: the summary and
    // the pause are riker-tools sync's.
    syncStatus: [
      [T.syncBindings, T.syncItems, T.tasks],
      (projectId: number) => syncView(store, projectId, null, new Date(0)),
    ],
    knowledge: [[T.knowledge], store.listKnowledge],
    notes: [[T.notes, T.tasks], store.listNotes],
    notesLeft: [[T.notes], store.notesLeftFor],
    taskNotes: [[T.notes], store.notesForTask],
    searchSources: [
      [T.messages, T.turns, T.edges, T.subjects, T.people],
      on(searchSources),
    ],
    closedTasks: [[T.tasks], store.closedTasks],
    openTasks: [[T.tasks], store.openTasks],
    rail: [
      [
        T.tasks,
        T.messages,
        T.projects,
        T.prStatus,
        T.taskBlockers,
        T.wins,
        T.edges,
        T.subjects,
        T.people,
      ],
      on(rail),
    ],
    prLens: [
      [T.kv, T.prStatus, T.tasks, T.edges, T.subjects],
      () => buildPrLens(lensPrs(store)),
    ],
    blockers: [[T.taskBlockers], store.blockersOf],
    wins: [[T.wins], store.winsOn],
    board: [[T.tasks], on(board)],
    inbox: [[T.messages, T.ideas], on(inboxRows)],
    documents: [
      [T.edges, T.subjects, T.projects, T.tasks, T.turns, T.notes, T.messages],
      () => documents(store.documentSources()),
    ],
    inboxCount: [[T.messages, T.ideas], on(inboxCount)],
    inboxRuns: [[T.triageRuns, T.triageSteps], on(inboxRuns)],
    spendOn: [[T.spend], store.spendOn],
    taskSpend: [[T.spend], store.taskSpend],
    spendReport: [[T.spend, T.tasks], on(spendReport)],
    winsDay: [
      [
        T.wins,
        T.taskEvents,
        T.tasks,
        T.turns,
        T.moves,
        T.prStatus,
        T.taskBlockers,
        T.edges,
        T.subjects,
      ],
      on(winsDay),
    ],
    winDetail: [
      [
        T.tasks,
        T.taskEvents,
        T.turns,
        T.moves,
        T.sessions,
        T.spend,
        T.prStatus,
        T.edges,
        T.subjects,
        T.messages,
      ],
      on(winDetail),
    ],
  } as const satisfies Record<string, Read>;
}

type Reads = ReturnType<typeof reads>;
export type ReadName = keyof Reads;
export type ReadModel = { [K in ReadName]: Reads[K][1] };

// Reads run so far, for the TUI's refresh to say how many a bump re-ran
// (the invalidation fan-out), and by name, so a fan-out that is one read
// run per row (an N+1) names itself. Counted only while perf is on.
let runs = 0;
const runsByName = new Map<string, number>();

// Starts a tally of the reads run from now; call the result to get how many
// ran and the most-run few, as "name×n" (latestActionTurns×111).
export function readTally(top = 3): () => { reads: number; top: string } {
  const runsBefore = runs;
  const before = new Map(runsByName);
  return () => {
    const ran: [string, number][] = [];
    for (const [name, n] of runsByName) {
      const d = n - (before.get(name) ?? 0);
      if (d > 0) {
        ran.push([name, d]);
      }
    }
    ran.sort((a, b) => b[1] - a[1]);
    return {
      reads: runs - runsBefore,
      top: ran
        .slice(0, top)
        .map(([name, n]) => `${name}×${n}`)
        .join(","),
    };
  };
}

export function readModel(
  store: Store,
  track: Track,
  desk: LiveCheck,
): ReadModel {
  const out: Record<string, unknown> = {};
  for (const [name, [tables, fn]] of Object.entries(reads(store, desk))) {
    const read = fn as (...args: unknown[]) => unknown;
    const op = `read.${name}`;
    out[name] = (...args: unknown[]) => {
      track(tables);
      if (!perfOn()) {
        return read(...args);
      }
      runs++;
      runsByName.set(name, (runsByName.get(name) ?? 0) + 1);
      const started = performance.now();
      try {
        return read(...args);
      } finally {
        timing(op, performance.now() - started);
      }
    };
  }
  return out as ReadModel;
}

// The tables a read depends on, for tests that pin them.
export function readTables(store: Store, name: ReadName): readonly Table[] {
  return reads(store, { isLive: () => false })[name][0];
}
