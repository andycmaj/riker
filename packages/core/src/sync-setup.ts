// Setting up, or editing, a project's sync: an interview in a System
// task's own tmux window, like onboarding's. The agent reads the target's
// shape through `sync_describe`, drafts the binding with the owner, and
// hands it in with `sync_propose`; it waits on the same task until the
// owner's y binds the project (core/sync.ts). The agent never binds.
//
// One setup task per project, found through kv both ways, so the brief
// knows its project and the project row finds its open task.

import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { paths } from "./paths";
import { toolsCommand } from "./self";
import type { Store } from "./store";
import type { SyncSettings } from "./sync-target";
import { bindingFor, IGNORED, itemsOf, SYNC_STATES, type Syncer } from "./sync";
import { Kind, TaskStatus, type ProjectRow, type TaskRow } from "./types";
import { taskRef } from "./rows";

const byProject = (projectId: number) => `sync.setup.project.${projectId}`;
const byTask = (taskId: number) => `sync.setup.task.${taskId}`;

export const SYNC_SETUP_START =
  "Start the sync setup: read the target first, then ask me what you could not find.";

// The project a setup task is for, or null for any other task.
export function setupProject(store: Store, task: TaskRow): number | null {
  if (task.kind !== Kind.system) {
    return null;
  }
  const id = Number(store.kvGet(byTask(task.id)) ?? 0);
  return id || null;
}

// The project's setup task while it is still open.
export function openSetupTask(store: Store, projectId: number): TaskRow | null {
  const id = Number(store.kvGet(byProject(projectId)) ?? 0);
  const task = id ? store.getTask(id) : null;
  return task && task.status === TaskStatus.open ? task : null;
}

export function linkSetupTask(
  store: Store,
  projectId: number,
  taskId: number,
): void {
  store.kvSet(byProject(projectId), String(taskId));
  store.kvSet(byTask(taskId), String(projectId));
}

// Where the interview writes its draft: a real path, since the agent's
// Write tool and the move both read it.
export function syncDraftFile(projectId: number): string {
  const dir = join(paths.drafts(), "sync");
  mkdirSync(dir, { recursive: true });
  return join(realpathSync(dir), `${projectId}.json`);
}

export function syncSetupBrief(store: Store, task: TaskRow): string {
  const projectId = setupProject(store, task);
  const project = projectId ? store.getProject(projectId) : null;
  if (!project) {
    return `This System task (${taskRef(task.id)}) sets up a project's sync, but its project is gone. Tell the owner and stop.`;
  }
  const binding = bindingFor(store, project.id);
  const draft = syncDraftFile(project.id);
  return [
    `You are setting up how Riker mirrors the project "${project.name}" to a tracker outside Riker (${taskRef(task.id)}). The owner asked for this. Riker writes the project and its tasks there one way and never reads anything back.`,
    "",
    binding
      ? `The project is already bound. You are editing its binding; start from it:\n\n\`\`\`json\n${JSON.stringify(binding.settings, null, 2)}\n\`\`\``
      : "The project has no binding yet.",
    "",
    "1. Read the targets this Riker has, then the one the owner picks, without guessing its fields or states:",
    `   ${toolsCommand("move", "sync_describe")} lists the targets; ${toolsCommand("move", "sync_describe", "--target", "<name>", "--where", "'<json>'")} lists that target's places, fields and states (--where narrows it: the repo, the board).`,
    "2. Ask the owner only what you could not read: which place, and how Riker's states map to the target's.",
    `   A task's Riker states, from its lifecycle: ${SYNC_STATES.join(", ")} (an open or blocked coding task whose agent was started). A project's: active, done (only when the owner marks it), archived.`,
    `   Each maps to one target state, to a list of two or more (a small model picks one per task when its state moves), or to "${IGNORED}" (Riker writes no state; the team moves it by hand). Every state needs an entry.`,
    "3. Draft the binding as JSON with the Write tool:",
    `   ${draft}`,
    "   ```json",
    '   { "target": "<name>", "taskStates": { "<riker state>": "<state>" | ["<state>", "<state>"] | "ignored" }, "projectStates": { ... }, "targetSettings": { ...what the target asked for } }',
    "   ```",
    `4. Hand it in: ${toolsCommand("move", "sync_propose", "--project", JSON.stringify(project.name), "--file", draft)} (add --item <url> to adopt an item the project already has there). Riker checks it and says what is wrong; fix it and hand it in again. Handing in again replaces the draft.`,
    "5. Tell the owner the binding waits on this task in riker: end this session (/exit), read it on the task, then approve (y) or reject (x). Nothing syncs until they approve.",
    "Never put a token in the draft: a target keeps its own.",
  ].join("\n");
}

export function setupTitle(project: ProjectRow, editing: boolean): string {
  return editing
    ? `Sync: edit ${project.name}'s configuration`
    : `Sync: set up ${project.name}`;
}

// What the owner reads on the setup task before approving: where it goes,
// who can see it, and every map entry.
export function proposalText(
  project: ProjectRow,
  settings: SyncSettings,
  summary: string,
  itemUrl: string | null,
): string {
  const entry = (v: string | string[]) =>
    Array.isArray(v) ? `one of ${v.join(" / ")} (a model picks)` : v;
  const lines = (map: Record<string, string | string[]>) =>
    Object.entries(map).map(([k, v]) => `- ${k}: ${entry(v)}`);
  return [
    `Sync ${project.name} to ${settings.target}: ${summary}`,
    "",
    "Approving it lets Riker write, with no further ask, this project's name, state, plan opening, progress and plan, and each of its tasks' title, brief, state and PRs. Nothing is read back.",
    ...(itemUrl ? ["", `The project's item: ${itemUrl}`] : []),
    "",
    "Task states:",
    ...lines(settings.taskStates),
    "",
    "Project states:",
    ...lines(settings.projectStates),
    "",
    "Target settings:",
    "```json",
    JSON.stringify(settings.targetSettings, null, 2),
    "```",
    "",
    "y approves it and binds the project; x rejects it.",
  ].join("\n");
}

export interface SyncItemView {
  subject: string;
  label: string;
  url: string | null;
  syncedAt: string | null;
  error: string | null;
  attempts: number;
  pick: string | null;
}

export interface SyncView {
  target: string;
  summary: string | null;
  boundAt: string;
  pausedUntil: string | null;
  lastSync: string | null;
  items: SyncItemView[];
  failing: number;
}

// A bound project's sync as the project detail and riker-tools show it.
export function syncView(
  store: Store,
  projectId: number,
  syncer: Syncer | null,
  at: Date,
): SyncView | null {
  const b = bindingFor(store, projectId);
  if (!b) {
    return null;
  }
  const target = syncer?.target(b.target) ?? null;
  const items = itemsOf(store, projectId).map((i): SyncItemView => {
    const m = i.subject.match(/^t(\d+)$/);
    const task = m ? store.getTask(Number(m[1])) : null;
    return {
      subject: i.subject,
      label: task ? `${taskRef(task.id)} ${task.title}` : "the project",
      url: i.remote?.url ?? null,
      syncedAt: i.syncedAt,
      error: i.error,
      attempts: i.attempts,
      pick: i.pick
        ? `${i.pick.state} -> ${i.pick.choice}: ${i.pick.reason}`
        : null,
    };
  });
  const synced = items
    .map((i) => i.syncedAt)
    .filter((s): s is string => s !== null)
    .sort();
  return {
    // With no syncer (a read command), whether it is installed is unknown.
    target: target || !syncer ? b.target : `${b.target} (not installed)`,
    summary: target ? target.summary(b.settings) : null,
    boundAt: b.boundAt,
    pausedUntil: syncer?.pausedUntil(b.target, at)?.toISOString() ?? null,
    lastSync: synced.at(-1) ?? null,
    items,
    failing: items.filter((i) => i.error !== null).length,
  };
}

// A bound project's sync in a few lines: the summary for the project's
// detail, every item for `riker-tools sync`.
export function syncLines(view: SyncView, every: boolean): string[] {
  const head = [
    `Sync: ${view.target}${view.summary ? `, ${view.summary}` : ""}; bound ${view.boundAt.slice(0, 10)}`,
    `  ${view.items.length} item${view.items.length === 1 ? "" : "s"}, ${view.failing} failing, last write ${view.lastSync?.slice(0, 16) ?? "never"}${view.pausedUntil ? `; paused until ${view.pausedUntil.slice(0, 16)}` : ""}`,
  ];
  const items = view.items.filter((i) => every || i.error !== null);
  return [
    ...head,
    ...items.map(
      (i) =>
        `  - ${i.label}: ${i.url ?? "not written yet"}${i.error ? ` (failing, try ${i.attempts}: ${i.error})` : ""}${every && i.pick ? `\n    picked ${i.pick}` : ""}`,
    ),
  ];
}
