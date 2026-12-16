// Projects: one tmux session each, one window (and worktree, and claude) per
// task. tmux owns the processes; this module makes and tags them, keeps the
// DB in step with what tmux reports, and never trusts a name over a tag.

import { ENV_FLAG, envName, NAME, TOOLS_NAME } from "./brand";
import { toolsMissing } from "./self";
import { homedir } from "node:os";
import {
  codingCwd,
  codingLaunch,
  dropLaunchFiles,
  type CodingLaunch,
} from "./agents";
import type { RikerConfig } from "./config";
import { EndReason, sessionEnded, sessionStarted } from "./lifecycle";
import { logger } from "./log";
import {
  VIEWER_PREFIX,
  viewerMayHang,
  type MuxSession,
  type MuxState,
} from "./mux";
import type { MadeCheckout } from "./action-runs";
import { paths } from "./paths";
import { readyReview, type ReviewStart } from "./pr-head";
import { checkMapped, pathNeed, repoPath, type PathNeed } from "./repos";
import { type Store, taskRef, projectRepos } from "./store";
import {
  SessionKind,
  TaskStatus,
  TurnRole,
  type ProjectRow,
  type SessionRow,
  type TaskRow,
} from "./types";
import type { Seams } from "./seams";

const log = logger("projects");

export function slug(text: string, max = 40): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/, "");
  return s || "task";
}

// Never take over a session you made: an untagged name in use gets a suffix.
export function freeSessionName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) {
    return base;
  }
  for (let n = 2; ; n++) {
    if (!taken.has(`${base}-${n}`)) {
      return `${base}-${n}`;
    }
  }
}

// The env contract: every command Riker spawns for a task carries these, so
// your own wt and tmux hooks can test $RIKER and skip what Riker already does.
export function rikerEnv(
  task: TaskRow,
  project: ProjectRow | null,
  branch: string | null,
): Record<string, string> {
  return {
    [ENV_FLAG]: "1",
    [envName("HOME")]: paths.home(),
    [envName("TASK_ID")]: String(task.id),
    ...(project ? { [envName("PROJECT")]: String(project.id) } : {}),
    ...(branch ? { [envName("BRANCH")]: branch } : {}),
  };
}

// ── sessions ─────────────────────────────────────────────────────────────

function liveSessionFor(state: MuxState, projectId: number): MuxSession | null {
  return (
    state.sessions.find((s) => s.projectId === projectId && !s.viewer) ?? null
  );
}

export async function createProject(
  store: Store,
  seams: Pick<Seams, "mux">,
  config: RikerConfig,
  opts: {
    name: string;
    repo?: string | null;
    solo?: boolean;
  },
): Promise<ProjectRow> {
  const state = await seams.mux.state();
  const name = freeSessionName(
    slug(opts.name),
    new Set(state.sessions.map((s) => s.name)),
  );
  const cwd = repoPath(config, opts.repo ?? null) ?? homedir();
  const session = await seams.mux.newSession(name, cwd);
  const project = store.createProject({
    name: opts.name,
    tmuxSession: session.name,
    repos: opts.repo ? [opts.repo] : [],
    solo: opts.solo,
  });
  try {
    await seams.mux.tagSession(session.id, project.id);
  } catch (err) {
    store.deleteProject(project.id);
    await seams.mux.killSession(session.id).catch(() => {});
    throw err;
  }
  log.info("project created", { project: project.id, session: session.name });
  return project;
}

// Names compare as lookup's findProject reads them: case and punctuation
// aside.
function nameKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

// A new name, and its live session renamed to match. tmux keeps the
// session's windows, panes and claudes; Riker finds the session by its tag,
// so nothing that runs in it notices. Without a live session, the next one
// made takes the new name.
export async function renameProject(
  store: Store,
  seams: Pick<Seams, "mux">,
  projectId: number,
  name: string,
): Promise<ProjectRow> {
  const project = store.getProject(projectId);
  if (!project) {
    throw new Error(`no project ${projectId}`);
  }
  const clean = name.trim();
  if (!clean) {
    throw new Error("a project needs a name");
  }
  const want = nameKey(clean);
  const clash = store
    .listProjects()
    .find(
      (p) =>
        p.id !== projectId &&
        (nameKey(p.name) === want || nameKey(p.tmux_session) === want),
    );
  if (clash) {
    throw new Error(`there is already a project ${clash.name}`);
  }
  const state = await seams.mux.state();
  const live = liveSessionFor(state, projectId);
  const taken = new Set(
    state.sessions.filter((s) => s.id !== live?.id).map((s) => s.name),
  );
  const base = slug(clean);
  let session = live?.name ?? project.tmux_session;
  if (slug(session) !== base || taken.has(session)) {
    session = freeSessionName(base, taken);
    if (live) {
      await seams.mux.renameSession(live.id, session);
    }
  }
  store.updateProject(projectId, { name: clean, tmux_session: session });
  log.info("project renamed", {
    project: projectId,
    from: project.name,
    to: clean,
    session,
  });
  return store.getProject(projectId) ?? project;
}

// Live sessions that are not projects yet and not Riker's own viewers.
export async function adoptableSessions(
  seams: Pick<Seams, "mux">,
): Promise<MuxSession[]> {
  const state = await seams.mux.state();
  return state.sessions.filter((s) => !s.viewer && s.projectId === null);
}

export async function adoptSession(
  store: Store,
  seams: Pick<Seams, "mux">,
  sessionId: string,
): Promise<ProjectRow> {
  const state = await seams.mux.state();
  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session) {
    throw new Error(`no tmux session ${sessionId}`);
  }
  if (session.projectId !== null) {
    throw new Error(`${session.name} is already a project`);
  }
  const project = store.createProject({
    name: session.name,
    tmuxSession: session.name,
  });
  try {
    await seams.mux.tagSession(session.id, project.id);
  } catch (err) {
    store.deleteProject(project.id);
    throw err;
  }
  log.info("project adopted", { project: project.id, session: session.name });
  return project;
}

// The project's live session, made again (and re-tagged) if you killed it.
async function ensureSession(
  store: Store,
  seams: Pick<Seams, "mux">,
  config: RikerConfig,
  project: ProjectRow,
): Promise<MuxSession> {
  const state = await seams.mux.state();
  const live = liveSessionFor(state, project.id);
  if (live) {
    if (live.name !== project.tmux_session) {
      store.updateProject(project.id, { tmux_session: live.name });
    }
    return live;
  }
  const name = freeSessionName(
    project.tmux_session,
    new Set(state.sessions.map((s) => s.name)),
  );
  const first = projectRepos(project)[0];
  const session = await seams.mux.newSession(
    name,
    repoPath(config, first ?? null) ?? homedir(),
  );
  await seams.mux.tagSession(session.id, project.id);
  store.updateProject(project.id, { tmux_session: session.name });
  return session;
}

// ── tasks ────────────────────────────────────────────────────────────────

export interface StartOptions {
  resume?: string;
  note?: string;
  branch?: string;
  // Set when the owner declined to map the task's repo: work in scratch.
  noWorktree?: boolean;
  launchOverride?: (task: TaskRow, launch: CodingLaunch) => CodingLaunch;
  // A PR asked of the owner: its worktree is brought to the PR's head, with
  // its base fetched, before the agent starts in it.
  review?: ReviewStart;
}

export type StartResult =
  | {
      type: "started";
      session: SessionRow;
      windowId: string;
      project: ProjectRow;
      // What the owner should know: the review may show nothing, or old code.
      warning?: string;
    }
  | { type: "needs-path"; need: PathNeed }
  | { type: "failed"; error: string };

export function defaultBranch(task: TaskRow): string {
  return slug(task.title);
}

export async function startTask(
  store: Store,
  seams: Pick<Seams, "mux">,
  config: RikerConfig,
  taskId: number,
  opts: StartOptions = {},
): Promise<StartResult> {
  let task = store.getTask(taskId);
  if (!task) {
    return { type: "failed", error: `no task ${taskId}` };
  }
  // The brief and hooks name riker-tools; an agent handed a path that is gone
  // fails every call, and the owner never sees why.
  const gone = toolsMissing();
  if (gone) {
    return {
      type: "failed",
      error: `${TOOLS_NAME} is gone (${gone}): restart ${NAME} from a checkout that has it`,
    };
  }
  task = dropGoneWorktree(store, seams, task);
  const problem =
    task.repo && !opts.noWorktree && !task.worktree
      ? checkMapped(store, seams, config, task.repo)
      : null;
  if (task.repo && problem) {
    return {
      type: "needs-path",
      need: await pathNeed(seams, config, task.repo, problem),
    };
  }
  const path = repoPath(config, task.repo);

  try {
    let project = task.project_id ? store.getProject(task.project_id) : null;
    if (!project || project.status !== "active") {
      project = await createProject(store, seams, config, {
        name: task.title,
        repo: task.repo,
        solo: true,
      });
      store.updateTask(task.id, { project_id: project.id });
    }
    const session = await ensureSession(store, seams, config, project);

    // A claude still running keeps its window; one that has exited left a
    // shell behind, which a fresh window replaces.
    const latest = store.latestSession(task.id);
    const existing = await liveWindow(seams, task.id);
    if (existing && latest?.kind === SessionKind.tmux && !latest.ended_at) {
      if (opts.note) {
        await typeLine(seams, existing, opts.note);
      }
      return { type: "started", session: latest, windowId: existing, project };
    }
    if (existing) {
      await seams.mux.killWindow(existing);
    }

    let cwd = task.worktree;
    let branch = task.branch;
    // A review reads the PR: worktrunk's hooks (deps, a Tilt slot) are for
    // an agent that builds, and are most of the time a worktree takes.
    const hooks = !opts.review;
    let setupWarning: string | null = null;
    if (!cwd && path && !opts.noWorktree) {
      branch = opts.branch ?? task.branch ?? defaultBranch(task);
      // pr:N and branches that exist are switched to; anything else is new.
      const made = await makeWorktree(
        store,
        seams,
        config,
        task,
        project,
        path,
        branch,
        !(await branchThere(seams, path, branch)),
        hooks,
      );
      cwd = made.path;
      branch = made.branch;
    } else if (cwd && hooks && task.worktree_bare) {
      setupWarning = await setupBareWorktree(store, seams, task, project, cwd);
    }
    // A worktree an action made before the project existed (ensureCheckout).
    if (cwd && task.repo) {
      store.addProjectRepo(project.id, task.repo);
    }
    // Said on the thread before the brief is written, so the agent hears it.
    const ready =
      cwd && opts.review
        ? await readyReview(cwd, opts.review, [branch, task.branch])
        : null;
    if (ready) {
      store.addTurn({
        taskId: task.id,
        role: TurnRole.trigger,
        body: ready.line,
      });
    }
    task = store.getTask(task.id)!;

    let launch = codingLaunch(store, config, task, {
      resume: opts.resume,
      note: opts.note,
    });
    launch = { ...launch, cwd: cwd ?? codingCwd(config, task) };
    if (opts.launchOverride) {
      launch = opts.launchOverride(task, launch);
    }
    const window = await seams.mux.newWindow({
      sessionId: session.id,
      name: branch ?? taskRef(task.id),
      cwd: launch.cwd,
      env: { ...rikerEnv(task, project, branch), ...launch.env },
      argv: launch.argv,
    });
    await seams.mux.tagWindow(window.id, task.id);

    const row = recordStart(store, task, launch, window.id, opts.resume);
    return {
      type: "started",
      session: row,
      windowId: window.id,
      project,
      ...(ready?.warning || setupWarning
        ? { warning: [setupWarning, ready?.warning].filter(Boolean).join("; ") }
        : {}),
    };
  } catch (err) {
    log.error("start failed", { task: taskId, err });
    return {
      type: "failed",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// A worktree removed by hand (or with its repo moved) is made again on
// the same branch, rather than claude starting in a folder that is gone.
function dropGoneWorktree(
  store: Store,
  seams: Pick<Seams, "mux">,
  task: TaskRow,
): TaskRow {
  if (
    !task.worktree ||
    seams.mux.inspectCheckout(task.worktree).kind !== "missing"
  ) {
    return task;
  }
  store.addTurn({
    taskId: task.id,
    role: TurnRole.trigger,
    body: `Its worktree ${task.worktree} was gone: making it again${task.branch ? ` on ${task.branch}` : ""}.`,
  });
  store.updateTask(task.id, { worktree: null, worktree_bare: 0 });
  return store.getTask(task.id)!;
}

function branchThere(
  seams: Pick<Seams, "mux">,
  path: string,
  branch: string,
): Promise<boolean> {
  return branch.startsWith("pr:")
    ? Promise.resolve(true)
    : seams.mux.branchExists(path, branch);
}

// hooks: false makes it with worktrunk's hooks skipped (a checkout only
// read), and marks the task so a coding start runs them first.
async function makeWorktree(
  store: Store,
  seams: Pick<Seams, "mux">,
  config: RikerConfig,
  task: TaskRow,
  project: ProjectRow | null,
  path: string,
  branch: string,
  create: boolean,
  hooks: boolean,
): Promise<{ path: string; branch: string }> {
  const made = await seams.mux.worktree({
    command: config.worktreeCommand,
    repoPath: path,
    branch,
    create,
    hooks,
    env: {
      ...rikerEnv(task, project, branch),
      ...(hooks ? {} : { [envName("SKIP_HOOKS")]: "1" }),
    },
  });
  const out = { path: made.path, branch: made.branch ?? branch };
  // wt switch answers the main checkout when its branch is out there: the
  // owner's own, set up already and never Riker's to set up.
  const bare =
    !hooks && seams.mux.inspectCheckout(out.path).kind === "worktree" ? 1 : 0;
  store.updateTask(task.id, {
    branch: out.branch,
    worktree: out.path,
    worktree_bare: bare,
  });
  if (project && task.repo) {
    store.addProjectRepo(project.id, task.repo);
  }
  return out;
}

// A worktree made for a review, now wanted by an agent that builds: its
// pre-start hooks run first. Best effort, like the hooks themselves: a
// failure is the owner's to hear, and the agent starts anyway.
async function setupBareWorktree(
  store: Store,
  seams: Pick<Seams, "mux">,
  task: TaskRow,
  project: ProjectRow | null,
  cwd: string,
): Promise<string | null> {
  try {
    await seams.mux.setupWorktree(cwd, rikerEnv(task, project, task.branch));
    store.updateTask(task.id, { worktree_bare: 0 });
    return null;
  } catch (err) {
    log.warn("worktree setup failed", { task: task.id, err });
    const why = err instanceof Error ? err.message : String(err);
    return `its worktree's setup hooks failed (${why}): run wt hook pre-start there`;
  }
}

export type CheckoutResult =
  // made: the worktree this call made, for a cancel to take back.
  | { type: "ready"; task: TaskRow; made?: MadeCheckout }
  | { type: "needs-path"; need: PathNeed }
  | { type: "failed"; error: string };

// The task's worktree, made on its branch when it has none, with no agent
// started: what an action that reads the change needs (the guide on a
// review that just arrived). Only a branch that exists (pr:N, or one already
// pushed or made) is checked out; a new one would hold no change to read.
export async function ensureCheckout(
  store: Store,
  seams: Pick<Seams, "mux">,
  config: RikerConfig,
  taskId: number,
): Promise<CheckoutResult> {
  let task = store.getTask(taskId);
  if (!task) {
    return { type: "failed", error: `no task ${taskId}` };
  }
  task = dropGoneWorktree(store, seams, task);
  if (task.worktree) {
    return { type: "ready", task };
  }
  if (!task.repo) {
    return {
      type: "failed",
      error: `${taskRef(taskId)} has no repo to check out`,
    };
  }
  const problem = checkMapped(store, seams, config, task.repo);
  if (problem) {
    return {
      type: "needs-path",
      need: await pathNeed(seams, config, task.repo, problem),
    };
  }
  const path = repoPath(config, task.repo);
  if (!path) {
    return { type: "failed", error: `${task.repo} has no checkout` };
  }
  const branch = task.branch ?? defaultBranch(task);
  try {
    if (!(await branchThere(seams, path, branch))) {
      return {
        type: "failed",
        error: `nothing to review yet: ${task.repo} has no branch ${branch} (start the agent first)`,
      };
    }
    const project = task.project_id ? store.getProject(task.project_id) : null;
    // Only read (the guide on a review): worktrunk's hooks are skipped.
    const made = await makeWorktree(
      store,
      seams,
      config,
      task,
      project,
      path,
      branch,
      false,
      false,
    );
    const said = store.addTurn({
      taskId,
      role: TurnRole.trigger,
      body: `Made its worktree ${made.path} on ${made.branch}, with no agent started.`,
    });
    log.info("checkout made", { task: taskId, branch: made.branch });
    return {
      type: "ready",
      task: store.getTask(taskId)!,
      made: { path: made.path, branch: task.branch, turnId: said.id },
    };
  } catch (err) {
    log.error("checkout failed", { task: taskId, err });
    return {
      type: "failed",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// A worktree ensureCheckout made, taken back when the action it was made for
// is cancelled: removed (wt refuses a dirty tree), and the task's branch and
// the turn that said so put back. Kept when anything else has taken it up
// since (an agent started there). Returns why it was kept, if it was.
export async function undoCheckout(
  store: Store,
  seams: Pick<Seams, "mux">,
  config: RikerConfig,
  taskId: number,
  made: MadeCheckout,
): Promise<string | null> {
  const task = store.getTask(taskId);
  if (!task || task.worktree !== made.path) {
    return null;
  }
  if (await liveWindow(seams, taskId)) {
    return "an agent works there now";
  }
  // wt switch answers the main checkout when its branch is out there: the
  // owner's own, never Riker's to remove.
  const at = seams.mux.inspectCheckout(made.path).kind;
  const path = repoPath(config, task.repo);
  if (at !== "checkout" && at !== "missing" && task.branch && path) {
    try {
      await seams.mux.removeWorktree(path, task.branch);
    } catch (err) {
      log.warn("cancelled checkout kept", { task: taskId, err });
      return err instanceof Error ? err.message : String(err);
    }
  }
  store.batch(() => {
    store.updateTask(taskId, {
      worktree: null,
      worktree_bare: 0,
      branch: made.branch,
    });
    store.deleteTurn(made.turnId);
  });
  log.info("checkout taken back", { task: taskId });
  return null;
}

function recordStart(
  store: Store,
  task: TaskRow,
  launch: CodingLaunch,
  windowId: string,
  resume: string | undefined,
): SessionRow {
  return store.batch(() => {
    const session = sessionStarted(store, {
      id: launch.sessionId,
      taskId: task.id,
      kind: SessionKind.tmux,
      cwd: launch.cwd,
      startedBy: "owner",
      tmuxWindow: windowId,
    });
    store.addTurn({
      taskId: task.id,
      role: TurnRole.trigger,
      body: resume
        ? "Continued the coding session"
        : `Started a coding session in ${launch.cwd}`,
    });
    return session;
  });
}

// The window the task's claude lives in, if tmux still has it.
export async function liveWindow(
  seams: Pick<Seams, "mux">,
  taskId: number,
): Promise<string | null> {
  const state = await seams.mux.state();
  return state.windows.find((w) => w.taskId === taskId)?.id ?? null;
}

// The window only while claude still runs in it: once claude exits, a shell
// is left behind, and a line typed there would run as a command.
export async function claudeWindow(
  store: Store,
  seams: Pick<Seams, "mux">,
  taskId: number,
): Promise<string | null> {
  const latest = store.latestSession(taskId);
  if (latest?.kind !== SessionKind.tmux || latest.ended_at) {
    return null;
  }
  return liveWindow(seams, taskId);
}

// s on a session marked ended while its claude still ran kills that claude
// and resumes the same session id in a new window. The killed one's
// SessionEnd lands after the new one started, from a pane the session has
// left: it ends nothing. When the session's window is gone too, or tmux
// cannot say, the end stands.
export async function endedElsewhere(
  store: Store,
  seams: Pick<Seams, "mux">,
  sessionId: string,
  paneId: string | undefined,
): Promise<boolean> {
  const window = store.getSession(sessionId)?.tmux_window;
  if (!paneId || !window) {
    return false;
  }
  const panes = await seams.mux.windowPanes(window);
  return panes !== null && !panes.includes(paneId);
}

// A newline would submit claude's prompt halfway through.
function typeLine(
  seams: Pick<Seams, "mux">,
  windowId: string,
  text: string,
): Promise<void> {
  return seams.mux.sendLine(windowId, text.replace(/\s*\n\s*/g, " ").trim());
}

export async function tell(
  store: Store,
  seams: Pick<Seams, "mux">,
  taskId: number,
  text: string,
): Promise<boolean> {
  const window = await claudeWindow(store, seams, taskId);
  if (!window) {
    return false;
  }
  await typeLine(seams, window, text);
  return true;
}

// Stopping keeps the worktree and the claude session id: s resumes it in a
// fresh window.
export async function stopTask(
  store: Store,
  seams: Pick<Seams, "mux">,
  taskId: number,
): Promise<void> {
  const state = await seams.mux.state();
  for (const w of state.windows.filter((w) => w.taskId === taskId)) {
    await seams.mux.killWindow(w.id);
  }
  endTmuxSessions(store, taskId, EndReason.stop);
  dropLaunchFiles(taskId);
}

export interface CloseResult {
  warnings: string[];
  archived: boolean;
}

// Closing a task: kill its window, remove its worktree (wt refuses on a
// dirty tree and keeps an unmerged branch), and archive a project-of-one
// left empty.
export async function closeTask(
  store: Store,
  seams: Pick<Seams, "mux">,
  config: RikerConfig,
  taskId: number,
): Promise<CloseResult> {
  const task = store.getTask(taskId);
  const result: CloseResult = { warnings: [], archived: false };
  if (!task) {
    return result;
  }
  const state = await seams.mux.state();
  for (const w of state.windows.filter((w) => w.taskId === taskId)) {
    try {
      await seams.mux.killWindow(w.id);
    } catch (err) {
      result.warnings.push(`kill window: ${String(err)}`);
    }
  }
  endTmuxSessions(store, taskId, EndReason.closed);
  dropLaunchFiles(taskId);
  const path = repoPath(config, task.repo);
  // wt switch answers the main checkout when its branch is out there, so a
  // task can hold the owner's own checkout: never Riker's to remove (wt
  // refuses it anyway). One already gone has nothing left to remove.
  const at = task.worktree
    ? seams.mux.inspectCheckout(task.worktree).kind
    : null;
  if (at === "checkout" || at === "missing") {
    store.updateTask(taskId, { worktree: null, worktree_bare: 0 });
  } else if (task.worktree && task.branch && path) {
    try {
      await seams.mux.removeWorktree(path, task.branch);
      store.updateTask(taskId, { worktree: null, worktree_bare: 0 });
    } catch (err) {
      result.warnings.push(
        `worktree kept: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (task.project_id) {
    const project = store.getProject(task.project_id);
    const open = store
      .tasksForProject(task.project_id)
      .filter((t) => t.id !== taskId && t.status === TaskStatus.open);
    if (project?.solo && open.length === 0) {
      await archive(store, seams, project, state);
      result.archived = true;
    }
  }
  return result;
}

export function projectIsEmpty(store: Store, projectId: number): boolean {
  return store
    .tasksForProject(projectId)
    .every(
      (t) => t.status === TaskStatus.done || t.status === TaskStatus.dropped,
    );
}

export async function archiveProject(
  store: Store,
  seams: Pick<Seams, "mux">,
  projectId: number,
): Promise<void> {
  const project = store.getProject(projectId);
  if (!project) {
    return;
  }
  await archive(store, seams, project, await seams.mux.state());
}

// Windows go first: a viewer links one, and would otherwise keep it (and its
// claude) alive after the session is gone.
async function archive(
  store: Store,
  seams: Pick<Seams, "mux">,
  project: ProjectRow,
  state: MuxState,
): Promise<void> {
  const live = liveSessionFor(state, project.id);
  if (live) {
    try {
      for (const w of state.windows.filter((w) => w.sessionId === live.id)) {
        await seams.mux.killWindow(w.id);
      }
      await seams.mux.killSession(live.id);
    } catch (err) {
      log.warn("kill session failed", { project: project.id, err });
    }
  }
  for (const task of store.tasksForProject(project.id)) {
    endTmuxSessions(store, task.id);
  }
  store.archiveProject(project.id);
}

// A window Riker did not make becomes the task's: tagged, and moved into the
// project's session, which is where Riker looks for a task's window and where
// a hand-started claude's hooks find their project.
export async function takeWindow(
  store: Store,
  seams: Pick<Seams, "mux">,
  config: RikerConfig,
  taskId: number,
  windowId: string,
): Promise<void> {
  const task = store.getTask(taskId);
  const project = task?.project_id ? store.getProject(task.project_id) : null;
  if (!project) {
    throw new Error(`${taskRef(taskId)} has no project`);
  }
  const session = await ensureSession(store, seams, config, project);
  await seams.mux.tagWindow(windowId, taskId);
  const window = (await seams.mux.state()).windows.find(
    (w) => w.id === windowId,
  );
  if (window && window.sessionId !== session.id) {
    await seams.mux.moveWindow(windowId, window.sessionId, session.id);
  }
}

// Moving a task keeps its claude running: the window moves with it.
export async function moveTask(
  store: Store,
  seams: Pick<Seams, "mux">,
  config: RikerConfig,
  taskId: number,
  projectId: number,
): Promise<void> {
  const task = store.getTask(taskId);
  const target = store.getProject(projectId);
  if (!task || !target) {
    return;
  }
  const from = task.project_id ? store.getProject(task.project_id) : null;
  const session = await ensureSession(store, seams, config, target);
  const state = await seams.mux.state();
  for (const w of state.windows.filter((w) => w.taskId === taskId)) {
    await seams.mux.moveWindow(w.id, w.sessionId, session.id);
  }
  store.updateTask(taskId, { project_id: projectId });
  if (task.repo) {
    store.addProjectRepo(projectId, task.repo);
  }
  if (from?.solo && store.tasksForProject(from.id).length === 0) {
    await archive(store, seams, from, await seams.mux.state());
  }
}

// Why Riker has no client of the agents' server to move: it is not in tmux,
// it is in another server, or its server lost its socket to a newer one
// (HostServer in mux.ts).
export const NoJump = {
  outside: "outside",
  elsewhere: "elsewhere",
  lost: "lost",
} as const;
export type NoJump = (typeof NoJump)[keyof typeof NoJump];

// What a jump did: moved your client, found no window, or (Riker not in a
// client of this server) why, and the line to run in a terminal of your own.
export type Jump =
  | "jumped"
  | "gone"
  | { attach: string; why: NoJump; socket?: string };

// switch-client moves the client Riker runs in. Outside tmux (or on another
// server) there is none, and tmux would move whichever client it likes.
async function jumpTo(
  seams: Pick<Seams, "mux">,
  sessionId: string,
  windowId?: string,
): Promise<Jump> {
  const host = await seams.mux.hostServer();
  if (host.at !== "here") {
    const attach = seams.mux.attachCommand(sessionId, windowId);
    if (host.at === "none") {
      return { attach, why: NoJump.outside };
    }
    return {
      attach,
      why: host.lost ? NoJump.lost : NoJump.elsewhere,
      socket: host.socket,
    };
  }
  await seams.mux.switchClient(sessionId, windowId);
  return "jumped";
}

export async function jump(
  seams: Pick<Seams, "mux">,
  taskId: number,
): Promise<Jump> {
  const state = await seams.mux.state();
  const window = state.windows.find((w) => w.taskId === taskId);
  if (!window) {
    return "gone";
  }
  return jumpTo(seams, window.sessionId, window.id);
}

export async function nudge(
  seams: Pick<Seams, "mux">,
  taskId: number,
  text: string,
): Promise<boolean> {
  const window = await liveWindow(seams, taskId);
  if (!window) {
    return false;
  }
  await seams.mux.sendLine(window, text);
  return true;
}

// One viewer per task: each is a session holding just that task's window,
// so several agents of one project can be viewed at once.
export async function jumpToProject(
  store: Store,
  seams: Pick<Seams, "mux">,
  config: RikerConfig,
  projectId: number,
): Promise<Jump> {
  const project = store.getProject(projectId);
  if (!project) {
    return "gone";
  }
  const session = await ensureSession(store, seams, config, project);
  return jumpTo(seams, session.id);
}

// Whether vim has the keys in the task's window (the editor claude opens,
// a diff viewer split off it), so k,j typed into its viewer reach vim.
export async function vimFocused(
  store: Store,
  seams: Pick<Seams, "mux">,
  taskId: number,
): Promise<boolean> {
  const window =
    store.latestSession(taskId)?.tmux_window ??
    (await liveWindow(seams, taskId));
  return window ? seams.mux.vimFocused(window) : false;
}

export function viewerName(taskId: number): string {
  return `${VIEWER_PREFIX}${process.pid}-${taskId}`;
}

export type Viewer = { argv: string[]; warning?: string } | { refused: string };

export async function viewerArgv(
  store: Store,
  seams: Pick<Seams, "mux">,
  taskId: number,
): Promise<Viewer | null> {
  const state = await seams.mux.state();
  const window = state.windows.find((w) => w.taskId === taskId);
  if (!window) {
    return null;
  }
  // Riker started in a pane of this very window would embed itself.
  if (window.id === (await seams.mux.hostWindow())) {
    return {
      refused: `Riker is running in ${taskRef(taskId)}'s own tmux window, so it can't show it here. Run riker from another window.`,
    };
  }
  // Strays land in the tagged project session, not whichever session listed it.
  const projectId = store.getTask(taskId)?.project_id;
  const session =
    (projectId ? liveSessionFor(state, projectId) : null)?.id ??
    window.sessionId;
  const argv = seams.mux.viewerArgv(viewerName(taskId), session, window.id);
  log.debug("viewer", { task: taskId, argv: argv.join(" ") });
  const version = await seams.mux.version();
  if (!viewerMayHang(version)) {
    return { argv };
  }
  log.warn("tmux may hang", { version });
  return {
    argv,
    warning: `tmux ${version} can hang its server when this viewer and another terminal of a different size show a split window. Upgrade tmux to 3.8 and restart its server.`,
  };
}

// ── reconcile ────────────────────────────────────────────────────────────

// However a session ends, the worktree and the claude session id stay so s
// resumes it; the reason says how it went.
function endTmuxSessions(
  store: Store,
  taskId: number,
  reason: string = EndReason.window,
): void {
  store.batch(() => {
    for (const s of store.sessionsForTask(taskId)) {
      if (s.kind === SessionKind.tmux && !s.ended_at) {
        markGone(store, s, reason);
      }
    }
  });
}

function markGone(
  store: Store,
  session: SessionRow,
  reason: string = EndReason.window,
): void {
  sessionEnded(
    store,
    { taskId: session.task_id, sessionId: session.id },
    reason,
  );
}

// Live reconcile: tmux events, debounced, while Riker runs. The watch ends
// when the server does (or never starts without one); the caller's poll
// starts it again.
export function watchTmux(
  seams: Pick<Seams, "mux">,
  onChange: () => void,
  signal: AbortSignal,
  debounceMs = 300,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(onChange, debounceMs);
  };
  signal.addEventListener("abort", () => clearTimeout(timer));
  return seams.mux.watch(changed, signal);
}

// tmux is the truth for whether a window lives: a session whose window is
// gone has stopped, and a project whose session was renamed gets the new
// name. Runs at boot, on watch events, and on a slow poll.
// A tmux that does not answer (a timeout) is not one with no windows: that
// would mark every live claude gone.
// Windows aug tagged before the rename get Riker's tags (docs/rename-riker.md,
// Phase 2): the engine does it at each start until the compat window closes.
export function copyLegacyTags(seams: Pick<Seams, "mux">): Promise<number> {
  return seams.mux.copyLegacyTags();
}

export async function reconcile(
  store: Store,
  seams: Pick<Seams, "mux">,
): Promise<void> {
  const state = await seams.mux.state({ strict: true });
  const windows = new Set(state.windows.map((w) => w.id));
  for (const s of store.liveSessions()) {
    if (s.kind !== SessionKind.tmux) {
      continue;
    }
    if (!s.tmux_window || !windows.has(s.tmux_window)) {
      markGone(store, s);
    }
  }
  for (const project of store.listProjects()) {
    const live = liveSessionFor(state, project.id);
    if (live && live.name !== project.tmux_session) {
      store.updateProject(project.id, { tmux_session: live.name });
    }
  }
}
