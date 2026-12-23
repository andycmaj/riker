// Whether a plan-driven project starts its next step's agent by itself, and
// which (docs/plans-design.md, Plans that progress themselves). The owner's
// `auto_start` switch turns it on; the check is code, never the manager's
// call, and reads the plan as the manager last left it.
//
// A step is ready when it is made, its task is the project's own coding task
// that never ran, nothing blocks it and it waits on no one, every step
// before it in its section is done (status done: merged is not enough), its
// brief says what, where and why, it carries no hold, its start by itself
// never failed, and no live agent is changing what its Where names. The
// first ready step in plan order starts, one per check, and only while none
// of the plan's agents runs, a slot is free and the day's cap is not
// reached. Every reason is kept in words, for the Plan tab and the manager.

import type { RikerConfig } from "./config";
import { HELD_FOR_START } from "./lifecycle";
import type { Mux } from "./mux";
import {
  parsePlan,
  readPlan,
  stepBrief,
  taskOfAddress,
  type PlanStep,
} from "./plan";
import { capReached } from "./spend";
import { type Store, taskRef, projectRepos } from "./store";
import {
  AgentState,
  Kind,
  StartCause,
  TaskEventKind,
  TaskStatus,
  type ProjectRow,
  type TaskRow,
} from "./types";

export interface StepVerdict {
  step: PlanStep;
  // The step's own task, when its title links one.
  task: TaskRow | null;
  // The step before it in its section, by its tasks' refs or its words;
  // null for a section's first.
  after: string | null;
  // Why it does not start by itself, in words; empty when it is ready.
  why: string[];
  // Its turn in its section: every step before it there is done.
  next: boolean;
}

export interface AutoReading {
  on: boolean;
  // The step this check starts, when one may.
  ready: StepVerdict | null;
  // Each step not done, in plan order, with why it is not ready.
  steps: StepVerdict[];
  // What keeps every step from starting now; null when nothing does.
  blocked: string | null;
}

export interface ReadyDeps {
  config: RikerConfig;
  // Where a step's overlap with work in flight is read (git, behind wt).
  mux: Mux;
  // A slot under maxActiveAgents is free: an auto-start never queues.
  slotFree?: boolean;
}

// ── failed starts ───────────────────────────────────────────────────────
//
// A start by itself that failed (it needed a repo, a path, a branch) is
// skipped until the owner starts that task; kept in kv across restarts.

const FAILED = "auto.failed";

function failures(store: Store): Record<string, string> {
  try {
    return JSON.parse(store.kvGet(FAILED) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

function keepFailures(store: Store, f: Record<string, string>): void {
  if (Object.keys(f).length) {
    store.kvSet(FAILED, JSON.stringify(f));
  } else if (store.kvGet(FAILED) !== null) {
    store.kvDelete(FAILED);
  }
}

export function autoFailed(store: Store, taskId: number): string | null {
  return failures(store)[taskId] ?? null;
}

export function markAutoFailed(
  store: Store,
  taskId: number,
  why: string,
): void {
  keepFailures(store, { ...failures(store), [taskId]: why });
}

const UNATTENDED: ReadonlySet<string> = new Set(Object.values(StartCause));

// Every launch of a task's agent says so here, from the driver, so no way
// of asking for one can leave it out. A step whose start by itself failed is
// skipped until someone starts it, which this is unless no one asked.
export function agentStarted(store: Store, taskId: number, by: string): void {
  store.addTaskEvent(taskId, TaskEventKind.started, by);
  if (!UNATTENDED.has(by)) {
    clearAutoFailed(store, taskId);
  }
}

function clearAutoFailed(store: Store, taskId: number): void {
  const f = failures(store);
  if (taskId in f) {
    delete f[taskId];
    keepFailures(store, f);
  }
}

// ── the brief ───────────────────────────────────────────────────────────

const LABELS = [
  "what to change",
  "where",
  "why",
  "constraints",
  "related",
  "owner's words",
];

// A brief's paragraphs by their label line (BRIEF_STYLE), lowercased.
export function briefParts(text: string): Map<string, string> {
  const parts = new Map<string, string>();
  let label: string | null = null;
  for (const raw of text.split("\n")) {
    const said = raw
      .trim()
      .replace(/[:*#]+$/g, "")
      .replace(/^[#*\s]+/, "")
      .toLowerCase();
    if (LABELS.includes(said)) {
      label = said;
      parts.set(label, parts.get(label) ?? "");
    } else if (label) {
      parts.set(label, `${parts.get(label)}\n${raw}`.trim());
    }
  }
  return parts;
}

const URL = /\bhttps?:\/\/\S+/g;
const PATHISH =
  /[\w.@~-]+(?:\/[\w.@~-]+)+\/?|\b[\w-]+\.(?:[a-z]{1,5})\b(?![\w/])/gi;

// What a Where paragraph names: owner/repo keys it knows, and paths.
export function whereNames(
  where: string,
  repos: readonly string[],
): { repos: string[]; paths: string[] } {
  const known = new Set(repos.map((r) => r.toLowerCase()));
  const found = [...where.replace(URL, " ").matchAll(PATHISH)].map((m) =>
    m[0].replace(/[.,;:)]+$/, ""),
  );
  const named = [...new Set(found)].filter(Boolean);
  return {
    repos: named.filter((n) => known.has(n.toLowerCase())),
    paths: named.filter((n) => !known.has(n.toLowerCase())),
  };
}

// Why a brief is not enough to start from, or null.
export function briefGap(
  text: string | null,
  repos: readonly string[],
): string | null {
  if (text === null || !text.trim()) {
    return "it has no brief file";
  }
  const parts = briefParts(text);
  const missing = ["what to change", "where", "why"].filter(
    (l) => !parts.get(l)?.trim(),
  );
  if (missing.length) {
    return `its brief has no ${missing.map(labelWords).join(", ")}`;
  }
  const names = whereNames(parts.get("where") ?? "", repos);
  if (!names.repos.length && !names.paths.length) {
    return "its brief's Where names no path or repo";
  }
  return null;
}

const labelWords = (l: string) =>
  l === "what to change" ? "What to change" : l[0].toUpperCase() + l.slice(1);

// ── overlap ─────────────────────────────────────────────────────────────

const segments = (p: string) => p.split("/").filter((s) => s && s !== ".");

// `a` in order inside `b`, not necessarily side by side: `core/plan.ts`
// names `packages/core/src/plan.ts`.
function within(a: string[], b: string[]): boolean {
  let at = 0;
  for (const s of b) {
    if (s === a[at]) {
      at++;
    }
    if (at === a.length) {
      return true;
    }
  }
  return at === a.length;
}

// A path a brief names touches a changed file: the file itself (by its
// last segment and the folders named before it), or a folder holding it.
export function touches(path: string, file: string): boolean {
  const p = segments(path);
  const f = segments(file);
  if (!p.length || !f.length) {
    return false;
  }
  const last = p[p.length - 1];
  const isFile = !path.endsWith("/") && /\.[\w]+$/.test(last);
  if (isFile) {
    return f[f.length - 1] === last && within(p.slice(0, -1), f.slice(0, -1));
  }
  return within(p, f.slice(0, -1));
}

const LIVE: readonly string[] = [
  AgentState.working,
  AgentState.idle,
  AgentState.waiting,
];

const sameRepo = (a: string | null, b: string | null) =>
  a !== null && b !== null && a.toLowerCase() === b.toLowerCase();

// Live coding agents in `repo` other than `taskId`'s, any project.
function liveIn(store: Store, repo: string, taskId: number): TaskRow[] {
  return store
    .listTasks()
    .filter(
      (t) =>
        t.id !== taskId &&
        t.kind === Kind.coding &&
        LIVE.includes(t.agent_state) &&
        t.worktree !== null &&
        sameRepo(t.repo, repo),
    );
}

// What a live agent is changing that the step's Where names, in words;
// null when nothing.
async function overlap(
  store: Store,
  task: TaskRow,
  repo: string | null,
  where: { repos: string[]; paths: string[] },
  changedOf: (path: string) => Promise<string[] | null>,
): Promise<string | null> {
  if (!repo) {
    return null;
  }
  const whole = where.repos.some((r) => sameRepo(r, repo));
  for (const other of liveIn(store, repo, task.id)) {
    const changed = await changedOf(other.worktree!);
    if (!changed?.length) {
      continue;
    }
    const ref = taskRef(other.id);
    if (whole && !where.paths.length) {
      return `touches ${repo}, ${ref} is changing it`;
    }
    const hit = where.paths.find((p) => changed.some((f) => touches(p, f)));
    if (hit) {
      return `touches ${hit}, ${ref} is changing it`;
    }
  }
  return null;
}

// ── the check ───────────────────────────────────────────────────────────

// Done for the step after it: each task done, not merely merged (one with
// several PRs can be part merged). Dropped work is not waited on.
function doneForNext(step: PlanStep, tasks: TaskRow[]): boolean {
  const live = tasks.filter((t) => t.status !== TaskStatus.dropped);
  if (live.length) {
    return live.every((t) => t.status === TaskStatus.done);
  }
  return tasks.length > 0 || step.checked;
}

function tasksOf(store: Store, step: PlanStep): TaskRow[] {
  const out: TaskRow[] = [];
  for (const a of step.addresses) {
    const t = taskOfAddress(store, a);
    if (t && !out.some((x) => x.id === t.id)) {
      out.push(t);
    }
  }
  return out;
}

const sameSection = (a: PlanStep, b: PlanStep) =>
  a.section.join("\n") === b.section.join("\n");

// A step's name for another's reason: its task's ref, else its words.
function stepName(step: PlanStep, tasks: TaskRow[]): string {
  const open = tasks.filter((t) => t.status !== TaskStatus.done);
  return open.length
    ? open.map((t) => taskRef(t.id)).join(", ")
    : `"${step.text}"`;
}

function stepRefs(step: PlanStep, tasks: TaskRow[]): string {
  return tasks.length
    ? tasks.map((t) => taskRef(t.id)).join(", ")
    : `"${step.text}"`;
}

// Every reason the step is not ready that the store and its brief say,
// overlap aside.
function reasons(
  store: Store,
  project: ProjectRow,
  step: PlanStep,
  task: TaskRow | null,
  before: { step: PlanStep; tasks: TaskRow[] }[],
): string[] {
  const why: string[] = [];
  if (step.task === null) {
    why.push(
      step.addresses.length
        ? "its work is outside Riker"
        : "not made yet: no task to start",
    );
  } else if (!task) {
    why.push(`task:${step.task} is gone`);
  } else if (task.project_id !== project.id) {
    why.push(`${taskRef(task.id)} is in another project`);
  } else {
    if (task.status === TaskStatus.later) {
      why.push("put away for later");
    }
    if (task.kind !== Kind.coding) {
      why.push(`a ${task.kind} task: no agent to start`);
    } else if (store.latestSession(task.id)) {
      why.push("its agent ran before: yours to resume");
    } else if (task.agent_state === AgentState.queued && !heldForStart(task)) {
      why.push("already waiting for a slot");
    } else if (task.agent_state !== AgentState.none && !heldForStart(task)) {
      why.push("its agent ran before: yours to resume");
    }
    const blockers = store.blockersOf(task.id);
    if (blockers.length) {
      why.push(`blocked by ${blockers.map((b) => taskRef(b)).join(", ")}`);
    }
    if (task.waiting_on) {
      why.push(`waits on ${task.waiting_on}`);
    }
  }
  const waits = before.filter(
    (b) => sameSection(b.step, step) && !doneForNext(b.step, b.tasks),
  );
  if (waits.length) {
    why.push(`waits on ${stepName(waits[0].step, waits[0].tasks)} being done`);
  }
  if (task && task.project_id === project.id) {
    const gap = briefGap(
      stepBrief(store, task)?.text ?? null,
      repoKeys(project),
    );
    if (gap) {
      why.push(gap);
    }
  }
  if (step.hold) {
    why.push("held: yours to start");
  }
  const failed = task ? autoFailed(store, task.id) : null;
  if (failed) {
    why.push(`its start by itself failed (${failed}): start it yourself`);
  }
  return why;
}

function repoKeys(project: ProjectRow): string[] {
  return projectRepos(project);
}

// A new coding task waits for a Start: queued, but nothing in the queue.
const heldForStart = (t: TaskRow) =>
  t.agent_state === AgentState.queued && t.queue_reason === HELD_FOR_START;

// A plan agent at work: running, idle or asking at its prompt, or waiting
// for a slot. One that said done (ready) or was stopped does not count.
function runningAgent(tasks: TaskRow[]): TaskRow | null {
  return (
    tasks.find(
      (t) =>
        t.status === TaskStatus.open &&
        (LIVE.includes(t.agent_state) ||
          (t.agent_state === AgentState.queued && !heldForStart(t))),
    ) ?? null
  );
}

export async function readyStep(
  store: Store,
  project: ProjectRow,
  deps: ReadyDeps,
): Promise<AutoReading> {
  const fresh = store.getProject(project.id) ?? project;
  if (!fresh.auto_start) {
    return { on: false, ready: null, steps: [], blocked: null };
  }
  const plan = parsePlan(readPlan(store, fresh));
  const all = plan.steps.map((step) => ({ step, tasks: tasksOf(store, step) }));
  const steps: StepVerdict[] = [];
  all.forEach(({ step, tasks }, i) => {
    if (doneForNext(step, tasks)) {
      return;
    }
    const task = step.task !== null ? store.getTask(step.task) : null;
    const before = all.slice(0, i);
    const prev = before.filter((b) => sameSection(b.step, step)).at(-1);
    steps.push({
      step,
      task,
      after: prev ? stepRefs(prev.step, prev.tasks) : null,
      why: reasons(store, fresh, step, task, before),
      next: before.every(
        (b) => !sameSection(b.step, step) || doneForNext(b.step, b.tasks),
      ),
    });
  });

  const m = deps.mux;
  const diffs = new Map<string, Promise<string[] | null>>();
  const changedOf = (path: string) => {
    let d = diffs.get(path);
    if (!d) {
      d = m.changedFiles(path).catch(() => null);
      diffs.set(path, d);
    }
    return d;
  };
  for (const v of steps) {
    if (v.why.length || !v.task) {
      continue;
    }
    const where = whereNames(
      briefParts(stepBrief(store, v.task)?.text ?? "").get("where") ?? "",
      repoKeys(fresh),
    );
    const repo = v.task.repo ?? repoKeys(fresh)[0] ?? null;
    const hit = await overlap(store, v.task, repo, where, changedOf);
    if (hit) {
      v.why.push(hit);
    }
  }

  const running = runningAgent(all.flatMap((a) => a.tasks));
  const blocked = running
    ? `${taskRef(running.id)}'s agent is at work: one at a time`
    : capReached(store, deps.config)
      ? "the day's spend cap is reached"
      : deps.slotFree === false
        ? `no free agent slot (${deps.config.maxActiveAgents} at once)`
        : null;
  const ready = blocked ? null : (steps.find((v) => !v.why.length) ?? null);
  return { on: true, ready, steps, blocked };
}

// ── what Riker says of a start ──────────────────────────────────────────

const named = (v: StepVerdict) =>
  v.task ? `${taskRef(v.task.id)} (${v.step.text})` : `"${v.step.text}"`;

// The next held step after `v`, in plan order.
function nextHold(reading: AutoReading, v: StepVerdict): StepVerdict | null {
  const at = reading.steps.indexOf(v);
  return reading.steps.slice(at + 1).find((s) => s.step.hold) ?? null;
}

// The manager's trigger line for a start by itself: why it went, and where
// the plan stops next.
export function startedLine(reading: AutoReading, v: StepVerdict): string {
  const hold = nextHold(reading, v);
  return [
    `Started ${named(v)} by itself: ${v.after ? `${v.after} done` : "first in its section"}, nothing blocks it, its brief has what, where and why.`,
    hold
      ? `Next hold: ${hold.step.text}.`
      : "No hold after it: the plan runs on to its end.",
    "p,a turns auto-start off.",
  ].join(" ");
}

export function failedLine(v: StepVerdict, why: string): string {
  return `Could not start ${named(v)} by itself: ${why}. It is skipped until the owner starts it.`;
}

// ── what the Plan tab shows ─────────────────────────────────────────────

export interface AutoView {
  // The line over the plan; null while auto-start is off.
  line: string | null;
  // Why a step whose turn it is cannot go, by its line in the file.
  why: Map<number, string>;
}

const HELD = "held: yours to start";
const WAITS = /^waits on (.+) being done$/;

export function autoView(reading: AutoReading): AutoView {
  const why = new Map<number, string>();
  if (!reading.on) {
    return { line: null, why };
  }
  for (const v of reading.steps) {
    const said = v.why.filter((w) => w !== HELD);
    if (v.next && said.length) {
      why.set(v.step.line, said.join("; "));
    }
  }
  // The step that goes next: one ready (held back only by the project's
  // own wait, if any), else the plan's first not done.
  const go = reading.steps.find((v) => !v.why.length);
  const first = go ?? reading.steps[0];
  const head = !first
    ? "every step is done"
    : go
      ? `next: ${first.step.text}`
      : first.step.hold
        ? `waiting at hold: ${first.step.text}`
        : first.why.length === 1 && WAITS.test(first.why[0])
          ? `next: ${first.step.text} when ${first.why[0].match(WAITS)![1]} is done`
          : `next: ${first.step.text}, not ready`;
  return {
    line: ["auto-start on", head, reading.blocked].filter(Boolean).join(" · "),
    why,
  };
}
