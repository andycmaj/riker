// What riker-tools' read commands print: tasks and projects as plain lines a
// model reads back. The Assistant and agents look things up here before they
// move anything.

import { EdgeKind } from "./edges";
import { peopleBlock } from "./people";
import { reviewWord } from "./reviews";
import type { RikerConfig } from "./config";
import {
  journalSwitch,
  projectStoryDefault,
  storySwitch,
  switchWords,
} from "./digests";
import {
  hasPlan,
  planCounts,
  planFile,
  planForTask,
  planOpening,
  stepBrief,
} from "./plan";
import { labeled } from "./rows";
import { storyBlock } from "./story";
import { transcript } from "./transcript";
import * as store from "./store";
import { noteLine } from "./task-notes";
import { timerLine, timerRef } from "./timers";
import type { ManagerInfo, RailProject } from "./rail";
import {
  AgentState,
  ProjectStatus,
  TaskStatus,
  type LinkRow,
  type ProjectRow,
  type TaskRow,
} from "./types";

function projectName(id: number | null): string | null {
  return id ? (store.getProject(id)?.name ?? null) : null;
}

export function taskLine(t: TaskRow): string {
  const facts = [
    t.kind,
    t.status,
    t.status === TaskStatus.later && t.remind_at
      ? `until ${t.remind_at.slice(0, 10)}`
      : "",
    t.priority !== "regular" ? t.priority : "",
    `agent ${t.agent_state}`,
  ].filter(Boolean);
  const project = projectName(t.project_id);
  return `${store.taskRef(t.id)} [${facts.join(", ")}] ${t.title}${project ? ` (project ${project})` : ""}`;
}

// What a coding agent's Claude Code status line shows: the task header's
// ref, title and priority, as plain text the prompt tool colors itself.
export const STATUS_TITLE_MAX = 60;

export function statusLine(t: TaskRow): string {
  const title =
    t.title.length > STATUS_TITLE_MAX
      ? `${t.title.slice(0, STATUS_TITLE_MAX - 1)}…`
      : t.title;
  const priority = t.priority !== "regular" ? ` · ${t.priority}` : "";
  return `${store.taskRef(t.id)} ${title}${priority}`;
}

export interface TaskFilter {
  all?: boolean;
  project?: string;
  query?: string;
}

export function findTasks(filter: TaskFilter = {}): TaskRow[] {
  const project = filter.project ? findProject(filter.project) : null;
  if (filter.project && !project) {
    return [];
  }
  const words = (filter.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return store.listTasks().filter((t) => {
    if (
      !filter.all &&
      t.status !== TaskStatus.open &&
      t.status !== TaskStatus.later
    ) {
      return false;
    }
    if (project && t.project_id !== project.id) {
      return false;
    }
    const text = `${store.taskRef(t.id)} ${t.title} ${t.summary}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

export function linkLine(l: LinkRow): string {
  return l.title ? `${l.title} ${l.url}` : l.url;
}

// One of a task's Subjects: how the task has it (its edges' kinds), its
// key, what it is called and its state, and where it opens when the key
// does not say.
export function subjectLine(s: store.TaskSubject): string {
  const { subject } = s;
  const title = subject.title ?? s.note;
  const opens =
    subject.url && !subject.key.endsWith(subject.url) ? ` ${subject.url}` : "";
  return [
    `- ${s.kinds.join(", ")} ${subject.key}`,
    title ? ` "${title}"` : "",
    subject.state ? ` (${subject.state})` : "",
    opens,
  ].join("");
}

// Every Subject a task has, for a brief: what it came from, the threads it
// follows, the PRs it holds, its links.
export function subjectsBlock(taskId: number): string {
  const lines = store.subjectsOfTask(taskId).map(subjectLine);
  return [
    lines.length ? ["Subjects:", ...lines].join("\n") : "",
    reviewsBlock(taskId),
  ]
    .filter(Boolean)
    .join("\n");
}

// Reviews on the PRs a task works on that still wait on it
// (core/reviews.ts): `riker-tools feedback` reads them whole.
function reviewsBlock(taskId: number): string {
  const lines = store
    .edgesOfTask(taskId, [EdgeKind.worksOn])
    .flatMap((e) => store.reviewsOfPr(e.to_key))
    .filter((r) => !r.meta.handled)
    .map((r) => {
      const open = r.meta.threads.filter((t) => !t.resolved).length;
      return `- ${r.key} @${r.meta.author} ${reviewWord(r.state)}${open ? `, ${open} open threads` : ""}: ${r.title ?? ""}`;
    });
  return lines.length ? ["Reviews waiting on you:", ...lines].join("\n") : "";
}

// What a URL or key reaches within two edges: the tasks, then the Subjects.
export function relatedText(urlOrKey: string): string {
  const found = store.related(urlOrKey);
  const hops = (n: number) => `${n} ${n === 1 ? "hop" : "hops"}`;
  const head = found.start
    ? `${found.start.key}${found.start.title ? ` "${found.start.title}"` : ""}${found.start.state ? ` (${found.start.state})` : ""}`
    : `${urlOrKey}: not a Subject Riker has seen`;
  const tasks = found.tasks.map((t) => `- ${hops(t.hops)}: ${taskLine(t)}`);
  const subjects = found.subjects.map(
    (s) =>
      `- ${hops(s.hops)}: ${s.key}${s.title ? ` "${s.title}"` : ""}${s.state ? ` (${s.state})` : ""}`,
  );
  return [
    head,
    tasks.length ? ["Tasks:", ...tasks].join("\n") : "",
    subjects.length ? ["Subjects:", ...subjects].join("\n") : "",
  ]
    .filter(Boolean)
    .join("\n");
}

// A task's brief as its detail shows it: a plan step's file first, then
// where the task came from; else its summary.
function briefLines(t: TaskRow): string[] {
  const step = stepBrief(t);
  if (!step) {
    return t.summary ? [labeled("Summary", t.summary)] : [];
  }
  return [
    labeled(`From the plan (${step.file})`, step.text),
    t.summary ? labeled("Came from", t.summary) : "",
  ];
}

// The board drops a task's notes when it closes; its detail keeps the latest.
const TASK_NOTES = 10;

export function taskDetail(
  t: TaskRow,
  turns = 12,
  config?: RikerConfig,
): string {
  const story = storyBlock(t.id);
  const facts = [
    taskLine(t),
    ...briefLines(t),
    t.repo ? `Repo: ${t.repo}${t.branch ? ` on ${t.branch}` : ""}` : "",
    t.worktree ? `Worktree: ${t.worktree}` : "",
    subjectsBlock(t.id),
    peopleBlock(t.id) ?? "",
    t.waiting_on ? `Waiting on: ${t.waiting_on}` : "",
    t.agent_says ? `Agent says: ${t.agent_says}` : "",
    ...store
      .timersForTask(t.id)
      .map(
        (timer) =>
          `Timer ${timerRef(timer.id)}: ${timerLine(timer, new Date())}`,
      ),
    config ? `Switches: ${switchWords("story", storySwitch(config, t))}` : "",
    story ? `\n${story}\n` : "",
  ].filter(Boolean);
  const notes = store
    .notesForTask(t.id)
    .slice(-TASK_NOTES)
    .map(
      (n) =>
        `Note ${n.created_at.slice(0, 16)} ${n.author} [${n.label}]${n.for_task_id ? ` for ${store.taskRef(n.for_task_id)}` : ""}: ${n.body}`,
    );
  const left = store
    .notesLeftFor(t.id)
    .map((n) => `Left for its agent: ${noteLine(n)}`);
  const said = transcript(store.turnsForTask(t.id).slice(-turns));
  return [[...facts, ...notes, ...left].join("\n"), said]
    .filter(Boolean)
    .join("\n\n");
}

const isOpen = (t: TaskRow) =>
  t.status === TaskStatus.open || t.status === TaskStatus.later;

export function projectSummary(p: ProjectRow): RailProject {
  const open = store.tasksForProject(p.id).filter(isOpen);
  return {
    project: p,
    open: open.length,
    working: open.filter((t) => t.agent_state === AgentState.working).length,
    repos: store.projectRepos(p),
    manager: managerInfo(p.id),
  };
}

export function managerInfo(projectId: number): ManagerInfo | null {
  const manager = store.managerOf(projectId);
  if (!manager) {
    return null;
  }
  return {
    id: manager.id,
    state: manager.agent_state,
    // Moves when a turn finishes: tasks, not the sessions every step bumps.
    lastAt: manager.updated_at,
  };
}

export function railProjects(): RailProject[] {
  return store
    .listProjects()
    .filter((p) => p.status === ProjectStatus.active)
    .map(projectSummary);
}

export function projectLine(p: ProjectRow): string {
  const s = projectSummary(p);
  const plan = planCounts(p);
  return `${p.name} [${p.status}${p.solo ? ", solo" : ""}] repos: ${s.repos.length ? s.repos.join(", ") : "none"}; ${s.open} open task${s.open === 1 ? "" : "s"}${s.working ? `, ${s.working} working` : ""}${plan ? `; ${plan}` : ""}`;
}

// What `riker-tools project <name>` prints: what it is for (its plan's
// opening, or a bucket's old brief), its standing, docs and open work.
export function projectDetail(p: ProjectRow, config?: RikerConfig): string {
  const links = store.linksForProject(p.id);
  const open = store.tasksForProject(p.id).filter(isOpen);
  return [
    projectLine(p),
    config ? projectSwitches(config, p) : "",
    purposeBlock(p),
    standingBlock(p),
    managerLine(p),
    links.length
      ? `\nDocs:\n${links.map((l) => `- ${linkLine(l)}`).join("\n")}`
      : "",
    open.length
      ? `\nOpen tasks:\n${open.map((t) => `  ${taskLine(t)}`).join("\n")}`
      : "\nNo open tasks.",
  ]
    .filter(Boolean)
    .join("\n");
}

// What the project is for: a plan-driven project's plan opening and where
// the plan is, else a bucket's brief while it still has one.
function purposeBlock(p: ProjectRow): string {
  if (hasPlan(p)) {
    const opening = planOpening(p);
    return `\nPlan: ${planFile(p)}${opening ? `\n${opening}` : ""}`;
  }
  return [
    "\nNo plan: a bucket of tasks.",
    p.brief ? `Brief (from before plans):\n${p.brief}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

// Where the project stands, as its manager or the owner last wrote it.
export function standingBlock(p: ProjectRow): string {
  return p.standing
    ? `\nStanding (${p.standing_at?.slice(0, 16) ?? "earlier"}):\n${p.standing}`
    : "";
}

// Whom to ask about it: Home is told the project has a manager to tell.
function managerLine(p: ProjectRow): string {
  const manager = store.managerOf(p.id);
  return manager
    ? `Manager: ${store.taskRef(manager.id)} (tell it with: move tell ${store.taskRef(manager.id)} --text ...)`
    : "";
}

// What the project's journal and its tasks' stories default to, and why.
export function projectSwitches(config: RikerConfig, p: ProjectRow): string {
  return `Switches: ${switchWords("journal", journalSwitch(config, p))}, ${switchWords("stories", projectStoryDefault(config, p))}`;
}

// A project as the Assistant gets it when the owner names it: what it is
// for, its standing and docs. Its open work is a `project <name>` away.
export function projectBrief(p: ProjectRow): string {
  const links = store.linksForProject(p.id);
  return [
    projectLine(p),
    purposeBlock(p),
    standingBlock(p),
    managerLine(p),
    links.length
      ? `\nDocs:\n${links.map((l) => `- ${linkLine(l)}`).join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

// The project a task is in, as its agent's brief tells it: the plan's
// opening, the other steps beside the task's own, the outline and where
// the plan and the step's brief are, or a bucket's old brief while it has
// one; then the project's docs.
export function projectContext(task: TaskRow): string {
  const p = task.project_id ? store.getProject(task.project_id) : null;
  if (!p) {
    return "";
  }
  const links = store.linksForProject(p.id);
  const plan = planForTask(task, p);
  const brief = plan ? "" : p.brief;
  if (!brief && !plan && !links.length) {
    return "";
  }
  return [
    `## The project: ${p.name}`,
    brief,
    plan,
    ...links.map((l) => `Project doc: ${linkLine(l)}`),
  ]
    .filter(Boolean)
    .join("\n");
}

// By name or tmux session, ignoring case and punctuation.
export function findProject(name: string): ProjectRow | null {
  const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const want = key(name);
  return (
    store
      .listProjects()
      .find((p) => key(p.name) === want || key(p.tmux_session) === want) ?? null
  );
}
