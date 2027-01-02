// A project mirrored to a tracker outside Riker, one way. A project the
// owner bound (sync_bindings, only through their approval of a proposal)
// has one item in its target, and so does each task in its scope; Riker
// writes them and never reads one back. The target is a plugin's
// (SyncTarget, core/plugins.ts); nothing here names one.
//
// What a target gets is plain data: a project's name, state, the plan's
// opening, counts and the plan itself (each step's brief under it, every
// task link turned into that task's item URL, or no link when it has none),
// and a task's ref, title, brief, state and PRs. Each field is hashed as
// written (sync_items.hashes), and only a field whose hash moved goes out,
// so an edit made in the target stays until Riker's side of it changes.
//
// A state goes through the project's map: one target state, a list a
// haiku call picks from (kept until the Riker state moves), or `ignored`,
// which writes none. A task's Riker state is its phase (core/lanes.ts), or
// `started` once a coding task's agent first ran: the lifecycle only, never
// what its agent is doing now.
//
// An item belongs to the place it was written to (SyncTarget.place, a
// repo). Under a binding to another place it is written anew there.
//
// The tick writes a project's item before its tasks', since a task's
// parent must exist; the plan's links follow on the next tick, when the
// new items' URLs change its hash. A failed write backs off on its own
// item; a target that says it is paused (SyncPaused) waits whole.

import { createHash } from "node:crypto";
import { think } from "./brain";
import type { ConfigSource, RikerConfig } from "./config";
import { Phase, phaseOf, type LaneFacts } from "./lanes";
import { errorMessage, logger } from "./log";
import {
  mirrorPlan,
  parsePlan,
  planCounts,
  planOpening,
  readPlan,
  taskBrief,
} from "./plan";
import type {
  RemoteItem,
  SyncSettings,
  SyncTarget,
  TaskFields,
} from "./sync-target";
import { SyncPaused } from "./sync-target";
import { prsByTask, workPrs } from "./pr";
import { taskRef } from "./rows";
import type { Seams } from "./seams";
import { capReached } from "./spend";
import type { Store } from "./store";
import {
  Kind,
  ProjectStatus,
  SpendRole,
  TaskStatus,
  type ProjectRow,
  type TaskRow,
} from "./types";

const log = logger("sync");

// An open or blocked coding task whose agent was started. The rail has its
// own marks for agents, so this is no phase of core/lanes.ts.
const STARTED = "started";
type SyncState = Phase | typeof STARTED;
export const SYNC_STATES: readonly SyncState[] = [
  ...Object.values(Phase),
  STARTED,
];

export const ProjectState = {
  active: "active",
  done: "done",
  archived: "archived",
} as const;
export type ProjectState = (typeof ProjectState)[keyof typeof ProjectState];
const PROJECT_STATES: readonly ProjectState[] = Object.values(ProjectState);

// A map entry that writes no state: the team moves the item by hand.
export const IGNORED = "ignored";

const PICK_MODEL = "haiku";
const DEFAULT_WRITES_PER_TICK = 20;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 60 * 60_000;
const NON_WORK = [Kind.home, Kind.manager, Kind.system];

// ── settings ────────────────────────────────────────────────────────────

export type Parsed =
  | { ok: true; settings: SyncSettings }
  | { ok: false; errors: string[] };

function entryErrors(
  map: unknown,
  states: readonly string[],
  what: string,
): string[] {
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    return [`${what} must be an object of state to entry`];
  }
  const errors: string[] = [];
  const given = map as Record<string, unknown>;
  for (const state of states) {
    const entry = given[state];
    if (entry === undefined) {
      errors.push(`${what}.${state} is not mapped`);
    } else if (typeof entry === "string") {
      if (!entry.trim()) {
        errors.push(`${what}.${state} is empty`);
      }
    } else if (Array.isArray(entry)) {
      const names = entry.filter(
        (e): e is string => typeof e === "string" && e.trim() !== "",
      );
      if (names.length < 2 || names.length !== entry.length) {
        errors.push(`${what}.${state}: a list needs two or more states`);
      } else if (names.includes(IGNORED)) {
        errors.push(`${what}.${state}: ${IGNORED} is an entry, not a choice`);
      }
    } else {
      errors.push(`${what}.${state} must be a state or a list of states`);
    }
  }
  for (const key of Object.keys(given)) {
    if (!states.includes(key)) {
      errors.push(`${what}.${key} is not a Riker state`);
    }
  }
  return errors;
}

// A drafted binding, read and checked for what core can say alone: a
// target this Riker has, and every Riker state mapped. The target's own
// check (its places, fields and states) is SyncTarget.check.
export function parseSettings(
  text: string,
  targets: readonly string[],
): Parsed {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { ok: false, errors: [`not JSON: ${errorMessage(err)}`] };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["the settings must be a JSON object"] };
  }
  const r = raw as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof r.target !== "string" || !targets.includes(r.target)) {
    errors.push(
      `target must be one of: ${targets.join(", ") || "(no target installed)"}`,
    );
  }
  errors.push(...entryErrors(r.taskStates, SYNC_STATES, "taskStates"));
  errors.push(...entryErrors(r.projectStates, PROJECT_STATES, "projectStates"));
  const targetSettings = r.targetSettings ?? {};
  if (typeof targetSettings !== "object" || Array.isArray(targetSettings)) {
    errors.push("targetSettings must be an object");
  }
  for (const key of Object.keys(r)) {
    if (
      !["target", "taskStates", "projectStates", "targetSettings"].includes(key)
    ) {
      errors.push(`${key} is not a settings key`);
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    settings: {
      target: r.target as string,
      taskStates: r.taskStates as Record<string, string | string[]>,
      projectStates: r.projectStates as Record<string, string | string[]>,
      targetSettings: targetSettings as Record<string, unknown>,
    },
  };
}

// ── bindings and proposals ──────────────────────────────────────────────

export interface Binding {
  projectId: number;
  target: string;
  settings: SyncSettings;
  itemUrl: string | null;
  boundAt: string;
}

interface BindingRow {
  project_id: number;
  target: string;
  settings: string;
  item_url: string | null;
  bound_at: string;
}

const bindingOf = (r: BindingRow): Binding => ({
  projectId: r.project_id,
  target: r.target,
  settings: JSON.parse(r.settings) as SyncSettings,
  itemUrl: r.item_url,
  boundAt: r.bound_at,
});

export function bindingFor(store: Store, projectId: number): Binding | null {
  const row = store.db
    .query<BindingRow, [number]>(
      "SELECT * FROM sync_bindings WHERE project_id = ?",
    )
    .get(projectId);
  return row ? bindingOf(row) : null;
}

export function bindings(store: Store): Binding[] {
  return store.db
    .query<BindingRow, []>("SELECT * FROM sync_bindings ORDER BY bound_at")
    .all()
    .map(bindingOf);
}

// The owner's approval binds a project, or changes its binding (the time
// it was first bound stays, so the tasks closed since still count).
function bind(
  store: Store,
  projectId: number,
  settings: SyncSettings,
  itemUrl: string | null,
): void {
  store.db
    .query(
      `INSERT INTO sync_bindings (project_id, target, settings, item_url, bound_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET target = excluded.target,
         settings = excluded.settings,
         item_url = COALESCE(excluded.item_url, sync_bindings.item_url)`,
    )
    .run(
      projectId,
      settings.target,
      JSON.stringify(settings),
      itemUrl,
      store.now(),
    );
  // A changed map is written again where its value moved: clear each
  // item's state hash and pick, so the next tick decides afresh.
  store.db
    .query(
      `UPDATE sync_items SET hashes = json_remove(hashes, '$.state'), pick = NULL,
         next_at = NULL, attempts = 0
       WHERE project_id = ?`,
    )
    .run(projectId);
}

// Writes stop; nothing in the target is deleted, and the items are kept
// for a later binding to write again.
export function unbind(store: Store, projectId: number): boolean {
  return (
    store.db
      .query("DELETE FROM sync_bindings WHERE project_id = ?")
      .run(projectId).changes > 0
  );
}

export const ProposalState = {
  open: "open",
  accepted: "accepted",
  rejected: "rejected",
  // A newer proposal for the same project took its place.
  replaced: "replaced",
} as const;
export type ProposalState = (typeof ProposalState)[keyof typeof ProposalState];

export interface Proposal {
  id: number;
  projectId: number;
  taskId: number | null;
  settings: SyncSettings;
  itemUrl: string | null;
  state: ProposalState;
  by: string;
  createdAt: string;
}

interface ProposalRow {
  id: number;
  project_id: number;
  task_id: number | null;
  settings: string;
  item_url: string | null;
  state: ProposalState;
  by: string;
  created_at: string;
}

const proposalOf = (r: ProposalRow): Proposal => ({
  id: r.id,
  projectId: r.project_id,
  taskId: r.task_id,
  settings: JSON.parse(r.settings) as SyncSettings,
  itemUrl: r.item_url,
  state: r.state,
  by: r.by,
  createdAt: r.created_at,
});

export function addProposal(
  store: Store,
  p: {
    projectId: number;
    settings: SyncSettings;
    itemUrl: string | null;
    by: string;
  },
): number {
  return store.batch(() => {
    store.db
      .query(
        "UPDATE sync_proposals SET state = ?, decided_at = ? WHERE project_id = ? AND state = ?",
      )
      .run(
        ProposalState.replaced,
        store.now(),
        p.projectId,
        ProposalState.open,
      );
    const { lastInsertRowid } = store.db
      .query(
        `INSERT INTO sync_proposals (project_id, settings, item_url, by, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        p.projectId,
        JSON.stringify(p.settings),
        p.itemUrl,
        p.by,
        store.now(),
      );
    return Number(lastInsertRowid);
  });
}

export function setProposalTask(
  store: Store,
  id: number,
  taskId: number,
): void {
  store.db
    .query("UPDATE sync_proposals SET task_id = ? WHERE id = ?")
    .run(taskId, id);
}

export function proposalById(store: Store, id: number): Proposal | null {
  const row = store.db
    .query<ProposalRow, [number]>("SELECT * FROM sync_proposals WHERE id = ?")
    .get(id);
  return row ? proposalOf(row) : null;
}

// The open proposal a System task shows, if it still has one.
export function proposalOnTask(store: Store, taskId: number): Proposal | null {
  const row = store.db
    .query<ProposalRow, [number, string]>(
      "SELECT * FROM sync_proposals WHERE task_id = ? AND state = ? ORDER BY id DESC LIMIT 1",
    )
    .get(taskId, ProposalState.open);
  return row ? proposalOf(row) : null;
}

// The owner's approval: the proposal becomes the project's binding.
export function acceptProposal(store: Store, id: number): Proposal | null {
  const p = proposalById(store, id);
  if (!p || p.state !== ProposalState.open) {
    return null;
  }
  store.batch(() => {
    bind(store, p.projectId, p.settings, p.itemUrl);
    store.db
      .query("UPDATE sync_proposals SET state = ?, decided_at = ? WHERE id = ?")
      .run(ProposalState.accepted, store.now(), id);
  });
  return p;
}

export function rejectProposal(store: Store, id: number): boolean {
  return (
    store.db
      .query(
        "UPDATE sync_proposals SET state = ?, decided_at = ? WHERE id = ? AND state = ?",
      )
      .run(ProposalState.rejected, store.now(), id, ProposalState.open)
      .changes > 0
  );
}

// ── items ───────────────────────────────────────────────────────────────

export interface StatePick {
  state: string;
  choice: string;
  reason: string;
}

export interface Item {
  id: number;
  target: string;
  subject: string;
  projectId: number | null;
  remote: RemoteItem | null;
  // Where the target keeps it (SyncTarget.place); null when it has one place.
  place: string | null;
  hashes: Record<string, string>;
  pick: StatePick | null;
  syncedAt: string | null;
  error: string | null;
  attempts: number;
  nextAt: string | null;
}

interface ItemRow {
  id: number;
  target: string;
  subject: string;
  project_id: number | null;
  remote_id: string | null;
  url: string | null;
  place: string | null;
  hashes: string;
  pick: string | null;
  synced_at: string | null;
  error: string | null;
  attempts: number;
  next_at: string | null;
}

const itemOf = (r: ItemRow): Item => ({
  id: r.id,
  target: r.target,
  subject: r.subject,
  projectId: r.project_id,
  remote: r.remote_id && r.url ? { id: r.remote_id, url: r.url } : null,
  place: r.place,
  hashes: JSON.parse(r.hashes) as Record<string, string>,
  pick: r.pick ? (JSON.parse(r.pick) as StatePick) : null,
  syncedAt: r.synced_at,
  error: r.error,
  attempts: r.attempts,
  nextAt: r.next_at,
});

export const projectSubject = (projectId: number) => `p${projectId}`;
export const taskSubject = (taskId: number) => `t${taskId}`;

export function itemFor(
  store: Store,
  target: string,
  subject: string,
): Item | null {
  const row = store.db
    .query<ItemRow, [string, string]>(
      "SELECT * FROM sync_items WHERE target = ? AND subject = ?",
    )
    .get(target, subject);
  return row ? itemOf(row) : null;
}

// Every item written under a project's binding, its own first.
export function itemsOf(store: Store, projectId: number): Item[] {
  return store.db
    .query<ItemRow, [number]>(
      "SELECT * FROM sync_items WHERE project_id = ? ORDER BY subject NOT LIKE 'p%', id",
    )
    .all(projectId)
    .map(itemOf);
}

function saveItem(
  store: Store,
  target: string,
  subject: string,
  patch: Partial<Omit<ItemRow, "id" | "target" | "subject">>,
): void {
  store.db
    .query("INSERT OR IGNORE INTO sync_items (target, subject) VALUES (?, ?)")
    .run(target, subject);
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  if (keys.length === 0) {
    return;
  }
  store.db
    .query(
      `UPDATE sync_items SET ${keys.map((k) => `${k} = ?`).join(", ")}
       WHERE target = ? AND subject = ?`,
    )
    .run(...keys.map((k) => patch[k] ?? null), target, subject);
}

const due = (item: Item | null, at: Date) =>
  !item?.nextAt || new Date(item.nextAt).getTime() <= at.getTime();

function backoff(attempts: number): number {
  return Math.min(
    BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1),
    BACKOFF_CAP_MS,
  );
}

// ── what is synced ──────────────────────────────────────────────────────

export function projectState(p: ProjectRow): ProjectState {
  if (p.status === ProjectStatus.archived) {
    return ProjectState.archived;
  }
  return p.done_at ? ProjectState.done : ProjectState.active;
}

// A task's Riker state for sync, from the lifecycle alone. `started` holds
// once an agent ran, so a turn ending moves nothing in the tracker.
function taskState(
  task: TaskRow,
  facts: LaneFacts,
  started: boolean,
): SyncState {
  const phase = phaseOf(task, facts);
  const waits = phase === Phase.open || phase === Phase.blocked;
  return waits && started && task.kind === Kind.coding ? STARTED : phase;
}

// The tasks a bound project mirrors: each its plan links (any state, so
// the plan's links work), each still open, and each closed since the
// binding. Work only: never Home, a manager or a System task.
export function tasksInScope(
  store: Store,
  project: ProjectRow,
  boundAt: string,
): TaskRow[] {
  const linked = new Set<number>();
  for (const step of parsePlan(readPlan(store, project)).steps) {
    if (step.task !== null) {
      linked.add(step.task);
    }
    for (const a of step.addresses) {
      const m = a.match(/^task:(\d+)$/);
      if (m) {
        linked.add(Number(m[1]));
      }
    }
  }
  const all = store.db
    .query<TaskRow, [number, ...string[]]>(
      `SELECT * FROM tasks WHERE project_id = ? AND kind NOT IN (${NON_WORK.map(() => "?").join(", ")}) ORDER BY id`,
    )
    .all(project.id, ...NON_WORK);
  return all.filter(
    (t) =>
      linked.has(t.id) ||
      t.status === TaskStatus.open ||
      t.status === TaskStatus.later ||
      (t.closed_at !== null && t.closed_at > boundAt),
  );
}

const LINK = /\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const STEP_ADDRESS = /^(?:\.\/)?steps\/(\d+)\.md$|^task:(\d+)$/;

// The plan as a target carries it: every brief under its step, and each
// task link turned into that task's item URL in this target. A task with
// no item keeps its words and loses the link; a URL outside Riker is left.
export function renderPlan(
  store: Store,
  project: ProjectRow,
  urlOf: (taskId: number) => string | null,
): string {
  return mirrorPlan(store, project).replace(
    LINK,
    (whole, words: string, to: string) => {
      const m = to.match(STEP_ADDRESS);
      if (!m) {
        return whole;
      }
      const url = urlOf(Number(m[1] ?? m[2]));
      return url ? `[${words}](${url})` : words;
    },
  );
}

function hash(value: unknown): string {
  return createHash("sha1")
    .update(JSON.stringify(value))
    .digest("hex")
    .slice(0, 16);
}

// The fields whose hash moved, and the hashes to keep once they are
// written. A field left out (an ignored state, a pick not made) keeps the
// hash it had.
function changed<F extends Record<string, unknown>>(
  fields: F,
  before: Record<string, string>,
  fresh: boolean,
): { send: Partial<F>; hashes: Record<string, string> } {
  const send: Partial<F> = {};
  const hashes = { ...before };
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) {
      continue;
    }
    const h = hash(value);
    if (fresh || before[key] !== h) {
      (send as Record<string, unknown>)[key] = value;
      hashes[key] = h;
    }
  }
  return { send, hashes };
}

// ── the sync itself ─────────────────────────────────────────────────────

export interface SyncerOptions {
  store: Store;
  seams: Pick<Seams, "brain">;
  config: ConfigSource;
  targets: readonly SyncTarget[];
}

export interface TickReport {
  written: number;
  failed: number;
}

const pausedKey = (target: string) => `sync.paused.${target}`;

interface Facts {
  states: Map<number, string>;
  feedback: Map<number, string>;
  blockers: Map<number, number[]>;
  started: Set<number>;
}

// An item as the binding's place sees it: one written elsewhere has no
// remote here, and every field is new.
function itemAt(item: Item | null, place: string | null): Item | null {
  return item && item.place !== place
    ? { ...item, remote: null, hashes: {} }
    : item;
}

export class Syncer {
  private running = false;

  constructor(private readonly o: SyncerOptions) {
    const names = new Set<string>();
    for (const t of o.targets) {
      if (names.has(t.name)) {
        throw new Error(`two sync targets are called ${t.name}`);
      }
      names.add(t.name);
    }
  }

  targetNames(): string[] {
    return this.o.targets.map((t) => t.name);
  }

  target(name: string): SyncTarget | null {
    return this.o.targets.find((t) => t.name === name) ?? null;
  }

  // When a target said to wait, until when; null when it may be called.
  pausedUntil(target: string, at: Date): Date | null {
    const until = this.o.store.kvGet(pausedKey(target));
    return until && new Date(until).getTime() > at.getTime()
      ? new Date(until)
      : null;
  }

  // One pass over every bound project, or only `projectId`'s. A pass
  // already running makes this one a no-op.
  async tick(at: Date, projectId?: number): Promise<TickReport> {
    const report: TickReport = { written: 0, failed: 0 };
    if (this.running) {
      return report;
    }
    this.running = true;
    try {
      const { store } = this.o;
      const held = prsByTask(store);
      const facts: Facts = {
        states: held.states,
        feedback: held.feedback,
        blockers: store.allBlockers(),
        started: store.startedTaskIds(),
      };
      const budget = new Map<string, number>();
      for (const b of bindings(store)) {
        if (projectId !== undefined && b.projectId !== projectId) {
          continue;
        }
        const target = this.target(b.target);
        const project = store.getProject(b.projectId);
        if (!target || !project || this.pausedUntil(b.target, at)) {
          continue;
        }
        if (!budget.has(target.name)) {
          budget.set(
            target.name,
            target.writesPerTick ?? DEFAULT_WRITES_PER_TICK,
          );
        }
        try {
          await this.syncProject(target, b, project, facts, at, budget, report);
        } catch (err) {
          if (!(err instanceof SyncPaused)) {
            throw err;
          }
          store.kvSet(pausedKey(target.name), err.until.toISOString());
          log.warn("sync target paused", {
            target: target.name,
            until: err.until.toISOString(),
          });
        }
      }
      return report;
    } finally {
      this.running = false;
    }
  }

  private async syncProject(
    target: SyncTarget,
    b: Binding,
    project: ProjectRow,
    facts: Facts,
    at: Date,
    budget: Map<string, number>,
    report: TickReport,
  ): Promise<void> {
    const { store } = this.o;
    const config = this.o.config.get();
    const spend = () => (budget.get(target.name) ?? 0) > 0;
    const spent = () =>
      budget.set(target.name, (budget.get(target.name) ?? 0) - 1);

    const place = target.place?.(b.settings) ?? null;
    const here = (subject: string) =>
      itemAt(itemFor(store, target.name, subject), place);

    const pSubject = projectSubject(project.id);
    const kept = itemFor(store, target.name, pSubject);
    let pItem = itemAt(kept, place);
    // An adopted item: its URL stands in for the id until the target's
    // putProject returns the real one (SyncTarget.putProject).
    // The binding keeps that URL when its place changes: an item written
    // under it before is not adopted again.
    if (!pItem?.remote && b.itemUrl && b.itemUrl !== kept?.remote?.url) {
      saveItem(store, target.name, pSubject, {
        project_id: project.id,
        remote_id: b.itemUrl,
        url: b.itemUrl,
        place,
        hashes: "{}",
      });
      pItem = here(pSubject);
    }
    if (due(pItem, at) && spend()) {
      const urlOf = (taskId: number) =>
        itemFor(store, target.name, taskSubject(taskId))?.remote?.url ?? null;
      const planned = readPlan(store, project).trim() !== "";
      const state = await this.mapped(
        b.settings.projectStates,
        projectState(project),
        pItem,
        config,
        at,
        `project ${project.name}`,
      );
      const fields = {
        title: project.name,
        state: state.value,
        ...(planned
          ? {
              description: planOpening(store, project),
              progress: planCounts(store, project) ?? "",
              plan: renderPlan(store, project, urlOf),
            }
          : {}),
      };
      const { send, hashes } = changed(
        fields,
        pItem?.hashes ?? {},
        !pItem?.remote,
      );
      if (Object.keys(send).length > 0 || !pItem?.remote) {
        spent();
        const ok = await this.write(
          pSubject,
          target,
          project.id,
          place,
          pItem,
          hashes,
          state.pick,
          report,
          at,
          () =>
            target.putProject(
              { name: project.name, ...send },
              pItem?.remote ?? null,
              b.settings,
            ),
        );
        if (ok && !pItem?.remote) {
          const url = itemFor(store, target.name, pSubject)?.remote?.url;
          if (url) {
            store.addProjectEdge(
              project.id,
              url,
              "sync",
              `${target.name} item`,
            );
          }
        }
      }
      pItem = here(pSubject);
    }
    const parent = pItem?.remote ?? null;
    if (!parent) {
      return;
    }

    const scope = tasksInScope(store, project, b.boundAt);
    const inScope = new Set(scope.map((t) => t.id));
    for (const task of scope) {
      if (!spend()) {
        return;
      }
      const subject = taskSubject(task.id);
      const item = here(subject);
      if (!due(item, at)) {
        continue;
      }
      const ref = taskRef(task.id);
      const state = await this.mapped(
        b.settings.taskStates,
        taskState(
          task,
          {
            hasPendingAction: false,
            prState: facts.states.get(task.id) ?? null,
            feedback: facts.feedback.get(task.id) ?? null,
            blockers: facts.blockers.get(task.id)?.length ?? 0,
          },
          facts.started.has(task.id),
        ),
        item,
        config,
        at,
        `${ref} ${task.title}\n\n${taskBriefText(store, task)}`,
        task.id,
      );
      const fields = {
        title: `${ref}: ${task.title}`,
        brief: taskBriefText(store, task),
        state: state.value,
        prs: workPrs(store, task).map((p) => p.pr.url),
        parent: parent.id,
      };
      const fresh = !item?.remote;
      const { send, hashes } = changed(fields, item?.hashes ?? {}, fresh);
      if (
        Object.keys(send).length === 0 &&
        !fresh &&
        item?.projectId === project.id
      ) {
        continue;
      }
      spent();
      const { parent: parentMoved, ...rest } = send;
      const out: TaskFields = {
        ref,
        ...rest,
        ...(parentMoved !== undefined ? { parent } : {}),
      };
      const ok = await this.write(
        subject,
        target,
        project.id,
        place,
        item,
        hashes,
        state.pick,
        report,
        at,
        () => target.putTask(out, parent, item?.remote ?? null, b.settings),
      );
      if (ok && fresh) {
        const url = itemFor(store, target.name, subject)?.remote?.url;
        if (url) {
          store.addEdge(task.id, "refs", url, "sync", `${target.name} item`);
        }
      }
    }

    // A task that left for a project not bound to this target loses its
    // parent once; one bound to it is the other binding's to write.
    for (const item of itemsOf(store, project.id)) {
      const m = item.subject.match(/^t(\d+)$/);
      if (!m || inScope.has(Number(m[1])) || !item.remote || !spend()) {
        continue;
      }
      if (item.place !== place) {
        continue;
      }
      const task = store.getTask(Number(m[1]));
      if (!task || task.project_id === project.id) {
        continue;
      }
      const there = task.project_id ? bindingFor(store, task.project_id) : null;
      if (there?.target === target.name) {
        continue;
      }
      spent();
      const hashes = { ...item.hashes };
      delete hashes.parent;
      await this.write(
        item.subject,
        target,
        null,
        place,
        item,
        hashes,
        item.pick,
        report,
        at,
        () =>
          target.putTask(
            { ref: taskRef(task.id), parent: null },
            null,
            item.remote,
            b.settings,
          ),
      );
    }
  }

  // One write and what it leaves on the item. SyncPaused goes up to the
  // tick, which pauses the target; any other failure backs off here.
  private async write(
    subject: string,
    target: SyncTarget,
    projectId: number | null,
    place: string | null,
    item: Item | null,
    hashes: Record<string, string>,
    pick: StatePick | null,
    report: TickReport,
    at: Date,
    put: () => Promise<RemoteItem>,
  ): Promise<boolean> {
    const { store } = this.o;
    try {
      const remote = await put();
      saveItem(store, target.name, subject, {
        project_id: projectId,
        remote_id: remote.id,
        url: remote.url,
        place,
        hashes: JSON.stringify(hashes),
        pick: pick ? JSON.stringify(pick) : null,
        synced_at: store.now(),
        error: null,
        attempts: 0,
        next_at: null,
      });
      report.written += 1;
      return true;
    } catch (err) {
      if (err instanceof SyncPaused) {
        throw err;
      }
      const attempts = (item?.attempts ?? 0) + 1;
      saveItem(store, target.name, subject, {
        project_id: item?.projectId ?? projectId,
        error: errorMessage(err).slice(0, 500),
        attempts,
        next_at: new Date(at.getTime() + backoff(attempts)).toISOString(),
      });
      log.warn("sync write failed", {
        target: target.name,
        subject,
        attempts,
        error: errorMessage(err),
      });
      report.failed += 1;
      return false;
    }
  }

  // A Riker state through the map: the value to write (none when ignored,
  // or when a pick waits for the spend cap or fails) and the pick to keep.
  private async mapped(
    map: Record<string, string | string[]>,
    state: string,
    item: Item | null,
    config: RikerConfig,
    at: Date,
    about: string,
    taskId?: number,
  ): Promise<{ value: string | undefined; pick: StatePick | null }> {
    const entry = map[state];
    if (entry === undefined || entry === IGNORED) {
      return { value: undefined, pick: item?.pick ?? null };
    }
    if (typeof entry === "string") {
      return { value: entry, pick: null };
    }
    const kept = item?.pick;
    if (kept && kept.state === state && entry.includes(kept.choice)) {
      return { value: kept.choice, pick: kept };
    }
    if (capReached(this.o.store, config, at)) {
      return { value: undefined, pick: kept ?? null };
    }
    const pick = await this.pick(state, entry, about, taskId);
    return pick
      ? { value: pick.choice, pick }
      : { value: undefined, pick: kept ?? null };
  }

  private async pick(
    state: string,
    choices: string[],
    about: string,
    taskId?: number,
  ): Promise<StatePick | null> {
    try {
      const result = await think(this.o.store, this.o.seams, {
        prompt: [
          `Riker's state for this work is "${state}".`,
          `StatePick the one tracker state, of these only, that fits it best: ${choices.map((c) => JSON.stringify(c)).join(", ")}.`,
          "",
          about.slice(0, 4000),
        ].join("\n"),
        system:
          "You pick a tracker state for a piece of work. Answer with one of the listed states, exactly as written, and a one-line reason.",
        schema: PICK_SCHEMA,
        model: PICK_MODEL,
        spend: { role: SpendRole.sync, taskId: taskId ?? null },
      });
      const answer = result.structured as {
        choice?: unknown;
        reason?: unknown;
      } | null;
      const choice = typeof answer?.choice === "string" ? answer.choice : "";
      if (result.isError || !choices.includes(choice)) {
        log.warn("sync pick not answered", { state, task: taskId ?? null });
        return null;
      }
      const reason = typeof answer?.reason === "string" ? answer.reason : "";
      return { state, choice, reason: reason.slice(0, 300) };
    } catch (err) {
      log.warn("sync pick failed", { state, error: errorMessage(err) });
      return null;
    }
  }
}

const PICK_SCHEMA = {
  type: "object",
  properties: {
    choice: { type: "string" },
    reason: { type: "string" },
  },
  required: ["choice", "reason"],
} as const;

function taskBriefText(store: Store, task: TaskRow): string {
  return taskBrief(store, task).trim();
}
