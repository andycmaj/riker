// The one door to tmux, worktrunk and the checkouts on disk. tmux owns every
// coding agent's claude, so it outlives Riker and you can reach it from any
// client; Riker only tags what it made and reads the tags back. Identity is the
// @riker_project / @riker_task user options, never a name, so renaming a
// session or window breaks nothing. Only this file imports libtmux (alpha,
// pinned exactly): its API churn and any macOS trouble stay here. Code reaches
// a Mux through its seams (core/seams.ts); tests hand in a fake.

import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import * as Data from "effect/Data";
import { Server, TmuxServerRestartedError } from "libtmux";
import { perfOn, perfStart } from "./perf";
import {
  inspect,
  scan,
  type CheckoutState,
  type FoundCheckout,
} from "./checkouts";
import { errorMessage, logger } from "./log";
import * as proc from "./proc";
import { CMD, LEGACY, legacyOption, NAME, option, optionFormat } from "./brand";
import { shellQuote, toolsCommand } from "./self";
import { vimOnTty } from "./vim-keys";

const log = logger("mux");

export const PROJECT_OPTION = option("project");
export const TASK_OPTION = option("task");
// How a script in a task's pane calls riker-tools: a hand-started claude has no
// RIKER_* env, but its window carries this beside the task tag.
export const TOOLS_OPTION = option("tools");
// Tags aug wrote before the rename: read when the new one is not set yet, and
// copied over by copyLegacyTags (core/migrate-home.ts, and the engine's start).
const CLIENT_OPTION = option("client");
const PROJECT_READ = optionFormat("project");
const TASK_READ = optionFormat("task");

export interface MuxSession {
  id: string;
  name: string;
  projectId: number | null;
  // Riker's own viewers, never offered for adoption.
  viewer: boolean;
}

export interface MuxWindow {
  id: string;
  sessionId: string;
  name: string;
  taskId: number | null;
}

// Where a pane sits: what a hook in a hand-started claude needs to know.
export interface PaneInfo {
  windowId: string;
  windowName: string;
  sessionId: string;
  sessionName: string;
  // The pane's own process (a shell, or claude itself), for telling which
  // server a process found outside tmux lives on.
  panePid: number;
  taskId: number | null;
  projectId: number | null;
}

export interface MuxState {
  sessions: MuxSession[];
  windows: MuxWindow[];
}

export interface NewWindow {
  sessionId: string;
  name: string;
  cwd: string;
  env: Record<string, string>;
  argv: string[];
}

// A pane split off a task's own window, so whatever it runs (a diff viewer)
// shows wherever that window does, Riker's viewer included, instead of in a
// window of its own.
export interface SplitPane {
  paneId: string;
  cwd: string;
  argv: string[];
  // Fills the window until the command exits.
  zoom: boolean;
  // Gets the command's exit code, for a caller that waits on it.
  exitFile?: string;
  // Beside the pane rather than under it.
  side?: boolean;
  // Kept on the pane as @riker_side, so taggedPane finds it again.
  tag?: string;
}

export interface Worktree {
  // config's worktreeCommand: {repo_path}, {create} and {branch} filled in.
  command: string;
  repoPath: string;
  branch: string;
  create: boolean;
  env: Record<string, string>;
  // False skips worktrunk's hooks (wt switch --no-hooks): a checkout only
  // read (a review) needs no deps installed or Tilt slot taken, which is
  // most of the minute a worktree can take. setupWorktree runs them later.
  hooks: boolean;
}

export interface Mux {
  // No tmux server running is an empty state, not an error. Strict throws
  // on any other failure (a timeout) rather than answering empty, for a
  // caller that would read empty as every window gone.
  state(opts?: { strict?: boolean }): Promise<MuxState>;
  newSession(name: string, cwd: string): Promise<MuxSession>;
  tagSession(sessionId: string, projectId: number): Promise<void>;
  newWindow(w: NewWindow): Promise<MuxWindow>;
  tagWindow(windowId: string, taskId: number): Promise<void>;
  // Gives every session and window aug tagged before the rename (@aug_*) the
  // same tags under Riker's names, leaving ones already tagged alone.
  // Answers how many it tagged.
  copyLegacyTags(): Promise<number>;
  killWindow(windowId: string): Promise<void>;
  killSession(sessionId: string): Promise<void>;
  // Gives the session a new name; its windows, panes and processes stay.
  renameSession(sessionId: string, name: string): Promise<void>;
  // From names the session to take it out of: a viewer links the same
  // window, and tmux would otherwise pick whichever session it likes.
  moveWindow(
    windowId: string,
    fromSessionId: string,
    toSessionId: string,
  ): Promise<void>;
  // Types a line into the window's first pane (claude, even while a split
  // has focus), then Enter.
  sendLine(windowId: string, text: string): Promise<void>;
  // Answers the new pane's id.
  splitPane(s: SplitPane): Promise<string>;
  paneAlive(paneId: string): Promise<boolean>;
  // The window's pane splitPane tagged so, or null (no such pane or window).
  taggedPane(windowId: string, tag: string): Promise<string | null>;
  // Gives the pane the window's keys.
  selectPane(paneId: string): Promise<void>;
  // The panes of a window, or null when tmux has no such window.
  windowPanes(windowId: string): Promise<string[] | null>;
  // Whether vim or nvim has the keys in the window's active pane (the editor
  // claude opens with ctrl+g, a diff viewer split off it): k,j typed into
  // its viewer then go to vim. False when tmux or ps cannot say.
  vimFocused(windowId: string): Promise<boolean>;
  // Moves your own tmux client (the one Riker runs in) to the session, or to
  // one of its windows. The session is named because a viewer links the
  // same window, and tmux would otherwise land you in the viewer.
  // It also tells that client, on its status line, how to get back to Riker.
  switchClient(sessionId: string, windowId?: string): Promise<void>;
  // The shell line that attaches a terminal to the session (or one of its
  // windows), for when Riker is not in a client of this server to move.
  attachCommand(sessionId: string, windowId?: string): string;
  // argv for the embedded terminal: attaches a session of its own holding
  // just that window, so showing it never moves your real client.
  viewerArgv(viewerName: string, sessionId: string, windowId: string): string[];
  paneInfo(paneId: string): Promise<PaneInfo | null>;
  // The window Riker itself runs in, when that is on this server: a viewer of
  // it would show Riker showing the viewer, nested without end.
  hostWindow(): Promise<string | null>;
  // Where Riker's own terminal is, which says whether a jump can move it.
  hostServer(): Promise<HostServer>;
  // The running server's version (not the tmux on PATH: an upgrade leaves the
  // old server up until it is killed), or null with no server.
  version(): Promise<string | null>;
  // Calls onChange when windows or sessions come and go, until the signal
  // aborts or the server goes away. Resolves at once with no server.
  watch(onChange: () => void, signal: AbortSignal): Promise<void>;
  // A local or origin branch by that name.
  branchExists(repoPath: string, branch: string): Promise<boolean>;
  // How many of the branch's commits are not in the base (the local one or
  // origin's, whichever is ahead), null when git cannot say. A squash merge
  // still counts its commits.
  branchAhead(repoPath: string, branch: string): Promise<number | null>;
  // The files a checkout changed since its merge base with the base (origin's
  // when there is one, else the local one), committed or not, untracked
  // ones too; null when git cannot say.
  changedFiles(path: string): Promise<string[] | null>;
  // What is at a path: gone, a checkout and its GitHub repos, a worktree.
  inspectCheckout(path: string): CheckoutState;
  // Main checkouts under the roots, depth folders down.
  findCheckouts(roots: string[], depth: number): Promise<FoundCheckout[]>;
  // gh repo clone into dest.
  clone(repo: string, dest: string): Promise<void>;
  // Makes the worktree and answers its path.
  worktree(w: Worktree): Promise<MadeWorktree>;
  // Runs the pre-start hooks a worktree made with hooks: false skipped
  // (wt hook pre-start), before an agent that builds in it starts. env is
  // what worktree's was (RIKER=1 keeps the owner's tmux hook out).
  setupWorktree(path: string, env: Record<string, string>): Promise<void>;
  removeWorktree(repoPath: string, branch: string): Promise<void>;
}

// Any failure of a call through this door: tmux refused or printed
// nothing, git, gh or wt failed (cause is the ProcFailed). op is the
// tmux command or the method; the message is the tool's own words, which
// callers show the owner.
export class MuxFailed extends Data.TaggedError("MuxFailed")<{
  readonly op: string;
  readonly detail: string;
  readonly cause?: unknown;
}> {
  override get message(): string {
    return this.detail;
  }

  static from(op: string, cause: unknown): MuxFailed {
    return cause instanceof MuxFailed
      ? cause
      : new MuxFailed({ op, detail: errorMessage(cause), cause });
  }
}

export type MuxError = MuxFailed;

// ── shell helpers ────────────────────────────────────────────────────────

// Well under tmux's ~16KB command, with the target and flags beside it.
const SEND_KEYS_MAX = 8000;

// The window runs claude, then a login shell, so it stays open when claude
// exits and you can resume or look around.
export function windowCommand(argv: string[]): string {
  return `${argv.map(shellQuote).join(" ")}; exec "\${SHELL:-/bin/sh}" -l`;
}

// A split pane closes when its command exits; the exit code goes to a file
// first so the caller waiting on it can pass it on.
export function paneCommand(argv: string[], exitFile?: string): string {
  const command = argv.map(shellQuote).join(" ");
  return exitFile ? `${command}; echo $? > ${shellQuote(exitFile)}` : command;
}

export function fillTemplate(
  template: string,
  values: Record<string, string>,
): string[] {
  return template
    .split(/\s+/)
    .filter(Boolean)
    .map((part) =>
      part.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? ""),
    )
    .filter(Boolean);
}

export interface MadeWorktree {
  path: string;
  // What wt resolved the branch to (pr:12 becomes the PR's head branch).
  branch: string | null;
}

// wt --format json prints {path, branch, ...}; a custom command may print
// just a path on its last line.
export function parseWorktree(stdout: string): MadeWorktree | null {
  const text = stdout.trim();
  if (!text) {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed.path === "string" && parsed.path) {
      return {
        path: parsed.path,
        branch: typeof parsed.branch === "string" ? parsed.branch : null,
      };
    }
  } catch {
    // not JSON: fall through to the last line
  }
  const last = text.split("\n").pop()?.trim() ?? "";
  return last.startsWith("/") ? { path: last, branch: null } : null;
}

const WT_TIMEOUT_MS = 5 * 60_000;

// A wt switch told to skip hooks gets --no-hooks. Another command (a script
// of the owner's) reads SKIP_HOOKS in the env projects.ts gives it.
export function worktreeArgv(w: Worktree, values: Record<string, string>) {
  const argv = fillTemplate(w.command, values);
  if (
    !w.hooks &&
    basename(argv[0] ?? "") === "wt" &&
    argv.includes("switch") &&
    !argv.includes("--no-hooks")
  ) {
    argv.push("--no-hooks");
  }
  return argv;
}
const GIT_TIMEOUT_MS = 10_000;

type Git = (...args: string[]) => Promise<string | null>;

function gitIn(repoPath: string): Git {
  return async (...args) => {
    try {
      const out = await proc.run(["git", "-C", repoPath, ...args], {
        timeoutMs: GIT_TIMEOUT_MS,
      });
      return out.code === 0 ? out.stdout.trim() : null;
    } catch {
      return null;
    }
  };
}

// The repo's base (origin's HEAD, else main), its local and origin tips, and
// each branch's tip, in two calls. A pattern also matches refs under it
// (refs/heads/main/x), so only exact names count. Null when the listing
// fails.
async function baseTips(
  git: Git,
  branches: string[],
): Promise<{
  base: string;
  local?: string;
  remote?: string;
  tips: Map<string, string>;
} | null> {
  const head = await git(
    "symbolic-ref",
    "--quiet",
    "--short",
    "refs/remotes/origin/HEAD",
  );
  const base = head?.replace(/^origin\//, "") || "main";
  const localRef = `refs/heads/${base}`;
  const remoteRef = `refs/remotes/origin/${base}`;
  const wanted = new Set(branches.map((b) => `refs/heads/${b}`));
  const listed = await git(
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    localRef,
    remoteRef,
    ...wanted,
  );
  if (listed === null) {
    return null;
  }
  let local: string | undefined;
  let remote: string | undefined;
  const tips = new Map<string, string>();
  for (const line of listed.split("\n")) {
    const [ref, sha] = line.split(" ");
    if (!ref || !sha) {
      continue;
    }
    if (ref === localRef) {
      local = sha;
    }
    if (ref === remoteRef) {
      remote = sha;
    }
    if (wanted.has(ref)) {
      tips.set(ref.slice("refs/heads/".length), sha);
    }
  }
  return { base, local, remote, tips };
}
// A big repo over a slow link.
const CLONE_TIMEOUT_MS = 10 * 60_000;

// ── tmux ─────────────────────────────────────────────────────────────────

const SEP = "\t";
// state() is one list-windows: every session has a window, and a session's
// own options (the project tag) read through from a window's format. Each
// spawn costs ~15ms and the engine asks often.
const STATE_FORMAT = [
  "#{window_id}",
  "#{session_id}",
  "#{session_name}",
  PROJECT_READ,
  "#{window_name}",
  TASK_READ,
].join(SEP);

export const VIEWER_PREFIX = `${CMD}-view-`;
// What holds a viewer's first window open until the task's is linked in.
// tmux runs a one-word command through default-shell -c, and that pane dies
// the moment it is made: a shell can take the hangup before it is ready and
// then wait forever reopening its terminal (zsh does), an orphan per viewer.
// Two words, tmux execs cat itself, and cat goes with its pane.
export const PLACEHOLDER_COMMAND = ["cat", "-"];
// An aug from before the rename may still have a viewer session open.
const LEGACY_VIEWER_PREFIX = `${LEGACY.cmd}-view-`;
const WATCH_PREFIX = `${VIEWER_PREFIX}watch-`;

// How long a window's active pane is trusted while watching (TmuxMux).
const ACTIVE_CACHE_MS = 30_000;

// Structural changes worth a reconcile; pane output never is.
const WATCHED = new Set([
  "window-add",
  "window-close",
  "unlinked-window-add",
  "unlinked-window-close",
  "window-renamed",
  "unlinked-window-renamed",
  "session-renamed",
  "sessions-changed",
]);

// tmux 3.7's pane status drawing wraps a column below zero and loops for
// hours on a split window shown to two clients of different sizes, which is
// what an embedded viewer beside your own terminal makes (pane-border-status
// on). 3.8 rewrote that code. test/mux-tmux.test.ts checks this against the
// tmux it runs on.
export function viewerMayHang(version: string | null): boolean {
  return version?.startsWith("3.7") ?? false;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// tmux's own words when nothing listens on the socket.
function noServer(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  return /no server running|error connecting to/i.test(text);
}

function idOf(raw: string | undefined): number | null {
  const n = Number(raw);
  return raw && Number.isInteger(n) && n > 0 ? n : null;
}

// Shown on your client after a jump. #{prefix} is your prefix key.
export const BACK_TO_RIKER = `${CMD}: #{prefix} L goes back to ${NAME}`;

// "none": Riker is not in tmux. "other": it is in a client of another
// server than its agents'. lost: that server is alive at this very socket
// path but no longer owns it (its socket file was deleted and a second
// server started there), so nothing can reach it by path.
export type HostServer =
  | { at: "here"; windowId: string }
  | { at: "none" }
  | { at: "other"; socket: string; lost: boolean };

// $TMUX is "socket path,server pid,session".
function hostFromEnv(
  tmux = process.env.TMUX,
): { path: string; pid: number } | null {
  const [path, raw] = (tmux ?? "").split(",");
  const pid = Number(raw);
  return path && Number.isInteger(pid) && pid > 0 ? { path, pid } : null;
}

// /tmp is /private/tmp on macOS. The socket file itself may be gone, so
// only its directory is resolved.
function samePath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return join(realpathSync(dirname(p)), basename(p));
    } catch {
      return p;
    }
  };
  return real(a) === real(b);
}

function isTmux(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const run = proc.runSync(["ps", "-o", "comm=", "-p", String(pid)]);
    return run.code === 0 && /tmux/.test(run.stdout);
  } catch {
    return false;
  }
}

export interface TmuxSocket {
  socketName?: string;
  socketPath?: string;
}

// Inside a pane, $TMUX names the server the pane lives on.
export function socketFromEnv(tmux = process.env.TMUX): TmuxSocket | null {
  const path = tmux?.split(",")[0];
  return path ? { socketPath: path } : null;
}

export class TmuxMux implements Mux {
  private server: Server;
  private socket: TmuxSocket;
  // An attached agent terminal asks vimFocused on the keys typed into it,
  // and every few seconds (twice a second while vim has the keys). While
  // watch's control client is attached, tmux announces every change of a
  // window's active pane (window-pane-changed reaches it for windows in any
  // session), so the active pane's tty holds until one comes for its window.
  // The TTL is a backstop for an event missed some other way. What runs on
  // that tty is asked of ps every time: tmux says nothing when it changes.
  private activeWatched = false;
  private active = new Map<string, { tty: string | null; at: number }>();
  private activeEpoch = 0;

  // A name is config's tmuxSocket; none is your default server.
  constructor(socket?: TmuxSocket | string) {
    this.socket = typeof socket === "object" ? socket : { socketName: socket };
    this.server = this.connect();
  }

  private connect(): Server {
    const { socketName, socketPath } = this.socket;
    return new Server(
      socketPath ? { socketPath } : socketName ? { socketName } : {},
    );
  }

  // Where tmux puts this server's socket: -S as given, else
  // $TMUX_TMPDIR (or /tmp)/tmux-<uid>/<-L name or default>.
  private socketFile(): string {
    const { socketName, socketPath } = this.socket;
    if (socketPath) {
      return socketPath;
    }
    const dir = process.env.TMUX_TMPDIR || "/tmp";
    return join(
      dir,
      `tmux-${process.getuid?.() ?? 0}`,
      socketName ?? "default",
    );
  }

  // A live server's socket file can be deleted under it (macOS cleans /tmp,
  // a stray rm): the server runs on, unreachable, and the next new-session
  // starts a second server at the same path. Riker's own client is then on
  // one server and its agents on the other, and no jump can cross. When the
  // server Riker runs in is the one missing from this path, SIGUSR1 makes
  // tmux remake its socket (tmux(1)), so Riker reaches it again instead.
  private async reviveHost(): Promise<void> {
    const host = hostFromEnv();
    const path = this.socketFile();
    if (
      !host ||
      existsSync(path) ||
      !samePath(host.path, path) ||
      !isTmux(host.pid)
    ) {
      return;
    }
    log.info("tmux socket gone; asking Riker's own server to remake it", {
      pid: host.pid,
      path,
    });
    try {
      process.kill(host.pid, "SIGUSR1");
    } catch (err) {
      log.warn("could not signal tmux", { pid: host.pid, err: String(err) });
      return;
    }
    for (let i = 0; i < 40 && !existsSync(path); i++) {
      await Bun.sleep(25);
    }
  }

  // libtmux pins ids to the daemon it first met and refuses (before running
  // anything) once that tmux server has restarted; meet the new one.
  private async retry<T>(
    op: string,
    run: (server: Server) => Promise<T>,
  ): Promise<T> {
    await this.reviveHost();
    try {
      try {
        return await run(this.server);
      } catch (err) {
        if (!(err instanceof TmuxServerRestartedError)) {
          throw err;
        }
        this.server = this.connect();
        return await run(this.server);
      }
    } catch (err) {
      throw MuxFailed.from(op, err);
    }
  }

  private cmd(command: string, args: string[]): Promise<readonly string[]> {
    return this.retry(command, (server) => server.cmd(command, args));
  }

  private tmuxArgs(): string[] {
    const { socketName, socketPath } = this.socket;
    if (socketPath) {
      return ["tmux", "-S", socketPath];
    }
    return socketName ? ["tmux", "-L", socketName] : ["tmux"];
  }

  async paneInfo(paneId: string): Promise<PaneInfo | null> {
    try {
      const [line] = await this.cmd("display-message", [
        "-p",
        "-t",
        paneId,
        [
          "#{pane_id}",
          "#{pane_pid}",
          "#{window_id}",
          "#{window_name}",
          "#{session_id}",
          "#{session_name}",
          TASK_READ,
          PROJECT_READ,
        ].join(SEP),
      ]);
      if (!line) {
        return null;
      }
      const [
        id,
        pid,
        windowId,
        windowName,
        sessionId,
        sessionName,
        task,
        project,
      ] = line.split(SEP);
      // tmux answers for the current pane when the named one is gone.
      if (id !== paneId) {
        return null;
      }
      return {
        windowId,
        windowName,
        sessionId,
        sessionName,
        panePid: Number(pid) || 0,
        taskId: idOf(task),
        projectId: idOf(project),
      };
    } catch {
      return null;
    }
  }

  async version(): Promise<string | null> {
    try {
      const [line] = await this.cmd("display-message", ["-p", "#{version}"]);
      return line?.trim() || null;
    } catch {
      return null;
    }
  }

  async hostWindow(): Promise<string | null> {
    const pane = process.env.TMUX_PANE;
    const serverPid = process.env.TMUX?.split(",")[1];
    if (!pane || !serverPid) {
      return null;
    }
    try {
      // tmux answers for some other pane when this one is not on the server,
      // so both the server and the pane have to match.
      const [line] = await this.cmd("display-message", [
        "-p",
        "-t",
        pane,
        ["#{pid}", "#{pane_id}", "#{window_id}"].join(SEP),
      ]);
      const [pid, paneId, windowId] = (line ?? "").split(SEP);
      return pid === serverPid && paneId === pane && windowId ? windowId : null;
    } catch {
      return null;
    }
  }

  async hostServer(): Promise<HostServer> {
    const host = hostFromEnv();
    if (!host || !process.env.TMUX_PANE) {
      return { at: "none" };
    }
    const windowId = await this.hostWindow();
    if (windowId) {
      return { at: "here", windowId };
    }
    // Its pid answered for no server here, though the path is this one's.
    const lost = samePath(host.path, this.socketFile()) && isTmux(host.pid);
    return { at: "other", socket: host.path, lost };
  }

  async state(opts: { strict?: boolean } = {}): Promise<MuxState> {
    let lines: readonly string[];
    try {
      lines = await this.cmd("list-windows", ["-a", "-F", STATE_FORMAT]);
    } catch (err) {
      if (opts.strict && !noServer(err)) {
        throw err;
      }
      // No server on the socket yet.
      log.debug("tmux state empty", { err: String(err) });
      return { sessions: [], windows: [] };
    }
    const rows = lines.filter(Boolean).map((line) => {
      const [id, sessionId, sessionName, project, name, task] = line.split(SEP);
      return { id, sessionId, sessionName, project, name, task };
    });
    const byId = new Map<string, MuxSession>();
    for (const r of rows) {
      if (byId.has(r.sessionId)) {
        continue;
      }
      byId.set(r.sessionId, {
        id: r.sessionId,
        name: r.sessionName,
        projectId: idOf(r.project),
        viewer:
          r.sessionName.startsWith(VIEWER_PREFIX) ||
          r.sessionName.startsWith(LEGACY_VIEWER_PREFIX),
      });
    }
    const sessions = [...byId.values()];
    // A viewer lists its task's window again; report each window once,
    // under its project session.
    const viewers = new Set(sessions.filter((s) => s.viewer).map((s) => s.id));
    const seen = new Set<string>();
    const windows: MuxWindow[] = [];
    for (const r of rows) {
      if (viewers.has(r.sessionId) || seen.has(r.id)) {
        continue;
      }
      seen.add(r.id);
      windows.push({
        id: r.id,
        sessionId: r.sessionId,
        name: r.name,
        taskId: idOf(r.task),
      });
    }
    return { sessions, windows };
  }

  async newSession(name: string, cwd: string): Promise<MuxSession> {
    const session = await this.retry("new-session", (server) =>
      server.newSession({ name, startDirectory: cwd }),
    );
    return {
      id: session.id,
      name: session.name ?? name,
      projectId: null,
      viewer: false,
    };
  }

  async tagSession(sessionId: string, projectId: number): Promise<void> {
    await this.cmd("set-option", [
      "-t",
      sessionId,
      PROJECT_OPTION,
      String(projectId),
    ]);
  }

  async newWindow(w: NewWindow): Promise<MuxWindow> {
    const args = [
      "-d",
      "-P",
      "-F",
      "#{window_id}",
      "-t",
      `${w.sessionId}:`,
      "-n",
      w.name,
      "-c",
      w.cwd,
    ];
    for (const [key, value] of Object.entries(w.env)) {
      args.push("-e", `${key}=${value}`);
    }
    args.push(windowCommand(w.argv));
    const [id] = await this.cmd("new-window", args);
    if (!id) {
      throw new MuxFailed({
        op: "new-window",
        detail: "tmux new-window printed no window id",
      });
    }
    return {
      id: id.trim(),
      sessionId: w.sessionId,
      name: w.name,
      taskId: null,
    };
  }

  async tagWindow(windowId: string, taskId: number): Promise<void> {
    await this.cmd("set-option", [
      "-w",
      "-t",
      windowId,
      TASK_OPTION,
      String(taskId),
    ]);
    await this.cmd("set-option", [
      "-w",
      "-t",
      windowId,
      TOOLS_OPTION,
      toolsCommand(),
    ]);
  }

  async copyLegacyTags(): Promise<number> {
    let sessionLines: readonly string[];
    let windowLines: readonly string[];
    try {
      sessionLines = await this.cmd("list-sessions", [
        "-F",
        [
          "#{session_id}",
          `#{${PROJECT_OPTION}}`,
          `#{${legacyOption("project")}}`,
        ].join(SEP),
      ]);
      windowLines = await this.cmd("list-windows", [
        "-a",
        "-F",
        [
          "#{window_id}",
          `#{${TASK_OPTION}}`,
          `#{${legacyOption("task")}}`,
        ].join(SEP),
      ]);
    } catch (err) {
      if (noServer(err)) {
        return 0;
      }
      throw err;
    }
    let tagged = 0;
    for (const line of sessionLines) {
      const [id, now, old] = line.split(SEP);
      if (!id || now || !idOf(old)) {
        continue;
      }
      await this.tagSession(id, idOf(old)!);
      tagged++;
    }
    // A window linked into a viewer is listed twice.
    const seen = new Set<string>();
    for (const line of windowLines) {
      const [id, now, old] = line.split(SEP);
      if (!id || seen.has(id) || now || !idOf(old)) {
        continue;
      }
      seen.add(id);
      // @riker_tools from this Riker, not aug's copy (its path is gone).
      await this.tagWindow(id, idOf(old)!);
      tagged++;
    }
    return tagged;
  }

  async killWindow(windowId: string): Promise<void> {
    await this.cmd("kill-window", ["-t", windowId]);
  }

  async killSession(sessionId: string): Promise<void> {
    await this.cmd("kill-session", ["-t", sessionId]);
  }

  async renameSession(sessionId: string, name: string): Promise<void> {
    await this.cmd("rename-session", ["-t", sessionId, name]);
  }

  async moveWindow(
    windowId: string,
    fromSessionId: string,
    toSessionId: string,
  ): Promise<void> {
    await this.cmd("move-window", [
      "-d",
      "-s",
      `${fromSessionId}:${windowId}`,
      "-t",
      `${toSessionId}:`,
    ]);
  }

  async sendLine(windowId: string, text: string): Promise<void> {
    // A bare window target is its active pane, which is a diff viewer while
    // one is split off; {top-left} is too, while that split is zoomed.
    const [first] = await this.cmd("list-panes", [
      "-t",
      windowId,
      "-F",
      "#{pane_id}",
    ]);
    const target = first?.trim() || windowId;
    if (Buffer.byteLength(text) <= SEND_KEYS_MAX) {
      await this.cmd("send-keys", ["-t", target, "-l", text]);
    } else {
      await this.paste(target, text);
    }
    await this.cmd("send-keys", ["-t", target, "Enter"]);
  }

  // tmux refuses a command past about 16KB, send-keys' text included, but
  // load-buffer reads stdin in pieces: no file, and no limit. -p pastes as a
  // paste (bracketed, when the program asked for that), so claude takes it
  // whole; -d drops the buffer after.
  private async paste(target: string, text: string): Promise<void> {
    const buffer = `riker-${randomUUID()}`;
    const argv = [...this.tmuxArgs(), "load-buffer", "-b", buffer, "-"];
    const out = await proc.run(argv, { stdin: text }).catch((err: unknown) => {
      throw MuxFailed.from("load-buffer", err);
    });
    if (out.code !== 0) {
      throw new MuxFailed({
        op: "load-buffer",
        detail: `tmux load-buffer failed: ${out.stderr.trim() || `exit ${out.code}`}`,
        cause: proc.failed(argv, out),
      });
    }
    await this.cmd("paste-buffer", ["-d", "-p", "-b", buffer, "-t", target]);
  }

  async splitPane(s: SplitPane): Promise<string> {
    const args = ["-P", "-F", "#{pane_id}", "-t", s.paneId, "-c", s.cwd];
    if (s.zoom) {
      args.push("-Z");
    }
    if (s.side) {
      args.push("-h");
    }
    args.push(paneCommand(s.argv, s.exitFile));
    const [id] = await this.cmd("split-window", args);
    if (!id) {
      throw new MuxFailed({
        op: "split-window",
        detail: "tmux split-window printed no pane id",
      });
    }
    const paneId = id.trim();
    if (s.tag) {
      await this.cmd("set-option", ["-p", "-t", paneId, option("side"), s.tag]);
    }
    return paneId;
  }

  async taggedPane(windowId: string, tag: string): Promise<string | null> {
    let panes: readonly string[];
    try {
      panes = await this.cmd("list-panes", [
        "-t",
        windowId,
        "-F",
        `#{pane_id}${SEP}#{${option("side")}}`,
      ]);
    } catch {
      return null;
    }
    for (const line of panes) {
      const [id, tagged] = line.trim().split(SEP);
      if (id && tagged === tag) {
        return id;
      }
    }
    return null;
  }

  async selectPane(paneId: string): Promise<void> {
    await this.cmd("select-pane", ["-t", paneId]);
  }

  // display-message answers for a pane that is gone (it falls back to the
  // current one), so look for the id among the live ones.
  async paneAlive(paneId: string): Promise<boolean> {
    try {
      const panes = await this.cmd("list-panes", ["-a", "-F", "#{pane_id}"]);
      return panes.some((p) => p.trim() === paneId);
    } catch {
      return false;
    }
  }

  async windowPanes(windowId: string): Promise<string[] | null> {
    try {
      const panes = await this.cmd("list-panes", [
        "-t",
        windowId,
        "-F",
        "#{pane_id}",
      ]);
      return panes.map((p) => p.trim()).filter(Boolean);
    } catch {
      return null;
    }
  }

  async vimFocused(windowId: string): Promise<boolean> {
    const tty = await this.activeTty(windowId);
    return tty ? vimOnTty(tty) : false;
  }

  private async activeTty(windowId: string): Promise<string | null> {
    const known = this.active.get(windowId);
    if (
      this.activeWatched &&
      known &&
      Date.now() - known.at < ACTIVE_CACHE_MS
    ) {
      return known.tty;
    }
    const epoch = this.activeEpoch;
    const tty = await this.readActiveTty(windowId);
    // An event that came while tmux was asked makes this answer stale.
    if (this.activeWatched && epoch === this.activeEpoch) {
      this.active.set(windowId, { tty, at: Date.now() });
    }
    return tty;
  }

  private forgetActive(windowId?: string): void {
    this.activeEpoch++;
    if (windowId) {
      this.active.delete(windowId);
    } else {
      this.active.clear();
    }
  }

  private async readActiveTty(windowId: string): Promise<string | null> {
    try {
      const panes = await this.cmd("list-panes", [
        "-t",
        windowId,
        "-F",
        "#{pane_active} #{pane_tty}",
      ]);
      const active = panes.map((p) => p.trim()).find((p) => p.startsWith("1 "));
      return active?.slice(2).trim() || null;
    } catch {
      return null;
    }
  }

  async switchClient(sessionId: string, windowId?: string): Promise<void> {
    // Named before the switch: tmux finds "the current client" through the
    // session Riker's pane is in, and once moved that client is not in it, so
    // the message after would go to whichever client tmux likes (a viewer).
    const [client] = await this.cmd("display-message", [
      "-p",
      "#{client_name}",
    ]);
    const target = windowId ? `${sessionId}:${windowId}` : sessionId;
    const on = client?.trim() ? ["-c", client.trim()] : [];
    await this.cmd("switch-client", [...on, "-t", target]);
    // switch-client -l (prefix L) is tmux's own "last session": Riker's.
    await this.cmd("display-message", [
      ...on,
      "-d",
      "5000",
      BACK_TO_RIKER,
    ]).catch((err: unknown) =>
      log.debug("back-to-riker message failed", { err: String(err) }),
    );
  }

  attachCommand(sessionId: string, windowId?: string): string {
    const target = windowId ? `${sessionId}:${windowId}` : sessionId;
    return [...this.tmuxArgs(), "attach", "-t", target]
      .map(shellQuote)
      .join(" ");
  }

  viewerArgv(
    viewerName: string,
    sessionId: string,
    windowId: string,
  ): string[] {
    // A session of its own holding only the task's window, linked rather
    // than grouped (tmux 3.7's choose-tree draws nothing while any session
    // group exists): no status bar, no prefix, gone when Riker detaches.
    // TMUX is unset, since tmux refuses to nest.
    // It is still the most recent session, so a bare `tmux a` could land
    // your own terminal here with no prefix: any client but Riker's is sent
    // on to the project session. In a hook that client is hook_client (not
    // client_name), which only run-shell -C expands for -c, and the id is
    // escaped because tmux expands $VARS when the hook runs.
    const bounce =
      `if -F "#{!=:#{hook_client},#{${CLIENT_OPTION}}}" ` +
      `"run-shell -C \\"switch-client -c '#{hook_client}' -t '${sessionId.replaceAll("$", "\\\\$")}'\\""`;
    const placeholder = `${CMD}-placeholder`;
    return [
      "env",
      "-u",
      "TMUX",
      ...this.tmuxArgs(),
      "new-session",
      "-s",
      viewerName,
      "-n",
      placeholder,
      ...PLACEHOLDER_COMMAND,
      ";",
      "set-option",
      "status",
      "off",
      ";",
      "set-option",
      "prefix",
      "None",
      ";",
      "set-option",
      "destroy-unattached",
      "on",
      ";",
      "set-option",
      "-F",
      CLIENT_OPTION,
      "#{client_name}",
      // A program's OSC 52 clipboard read (nvim's, over ssh) goes unanswered
      // on tmux's defaults: set-clipboard external drops it, and get-clipboard
      // buffer replies only from a paste buffer, silent when there is none.
      // nvim then hangs 10s per paste. With these tmux asks the most recent
      // client's terminal, Riker's while you type in the viewer, and Riker
      // answers from the system clipboard. Both are server-wide, so only
      // tmux's defaults are changed and a value set on purpose is kept.
      ";",
      "if-shell",
      "-F",
      "#{==:#{set-clipboard},external}",
      "set-option -s set-clipboard on",
      ";",
      "if-shell",
      "-F",
      "#{==:#{get-clipboard},buffer}",
      "set-option -s get-clipboard request",
      // tmux's default window-size (latest) gives the window to whichever
      // client moved last, and a resize counts: the Canvas refitting while
      // you are in the window yourself shrank it under your bigger client.
      // Sized to the largest client on it right now, yours wins while you
      // are there and the Canvas gets it back once you leave.
      ";",
      "set-option",
      "-w",
      "-t",
      windowId,
      "window-size",
      "largest",
      ";",
      "set-option",
      "-w",
      "-t",
      windowId,
      "aggressive-resize",
      "on",
      ";",
      "set-hook",
      "client-attached",
      bounce,
      ";",
      "set-hook",
      "client-session-changed",
      bounce,
      ";",
      "link-window",
      "-s",
      windowId,
      "-t",
      `=${viewerName}:`,
      ";",
      "kill-window",
      "-t",
      `=${viewerName}:=${placeholder}`,
    ];
  }

  // The control client attaches to a session of Riker's own, so none of your
  // panes' output streams into Riker; tmux still reports structural changes
  // in every other session (the unlinked-* events).
  async watch(onChange: () => void, signal: AbortSignal): Promise<void> {
    const state = await this.state();
    if (state.sessions.length === 0) {
      return;
    }
    for (const s of state.sessions) {
      const pid = Number(s.name.slice(WATCH_PREFIX.length));
      if (
        s.name.startsWith(WATCH_PREFIX) &&
        pid !== process.pid &&
        !pidAlive(pid)
      ) {
        await this.cmd("kill-session", ["-t", s.id]).catch(() => []);
      }
    }
    const name = `${WATCH_PREFIX}${process.pid}`;
    const id =
      state.sessions.find((s) => s.name === name)?.id ??
      (
        await this.cmd("new-session", [
          "-d",
          "-P",
          "-F",
          "#{session_id}",
          "-s",
          name,
        ])
      )[0]?.trim();
    if (!id) {
      return;
    }
    const stream = this.server.watch({ target: id, signal });
    signal.addEventListener("abort", () => {
      void stream.close();
      void this.cmd("kill-session", ["-t", id]).catch(() => []);
    });
    // Only once tmux has accepted the attach: a change before it is never
    // announced.
    stream.ready().then(
      () => {
        if (!signal.aborted) {
          this.forgetActive();
          this.activeWatched = true;
        }
      },
      () => {},
    );
    let dropped = 0;
    try {
      for await (const event of stream) {
        if (stream.dropped !== dropped) {
          dropped = stream.dropped;
          this.forgetActive();
        }
        switch (event.kind) {
          case "window-pane-changed":
          case "window-close":
          case "unlinked-window-close":
            this.forgetActive(event.windowId);
            break;
          case "reconnecting":
            this.activeWatched = false;
            this.forgetActive();
            break;
          case "reconnected":
            this.forgetActive();
            this.activeWatched = true;
            break;
          default:
            break;
        }
        if (WATCHED.has(event.kind)) {
          onChange();
        }
      }
    } finally {
      this.activeWatched = false;
      this.forgetActive();
      await stream.close();
    }
  }

  async branchExists(repoPath: string, branch: string): Promise<boolean> {
    for (const ref of [
      `refs/heads/${branch}`,
      `refs/remotes/origin/${branch}`,
    ]) {
      const out = await proc
        .run(["git", "-C", repoPath, "rev-parse", "--verify", "--quiet", ref])
        .catch((err: unknown) => {
          throw MuxFailed.from("branchExists", err);
        });
      if (out.code === 0) {
        return true;
      }
    }
    return false;
  }

  async branchAhead(repoPath: string, branch: string): Promise<number | null> {
    const git = gitIn(repoPath);
    const read = await baseTips(git, [branch]);
    const tip = read?.tips.get(branch);
    if (!read || !tip || (!read.local && !read.remote)) {
      return null;
    }
    let baseTip = (read.local ?? read.remote)!;
    if (read.local && read.remote && read.local !== read.remote) {
      if (
        (await git("merge-base", "--is-ancestor", read.local, read.remote)) !==
        null
      ) {
        baseTip = read.remote;
      }
    }
    const count = await git("rev-list", "--count", `${baseTip}..${tip}`);
    return count === null ? null : Number(count);
  }

  async changedFiles(path: string): Promise<string[] | null> {
    const git = gitIn(path);
    const read = await baseTips(git, []);
    const baseTip = read?.remote ?? read?.local;
    if (!baseTip) {
      return null;
    }
    const since = await git("merge-base", "HEAD", baseTip);
    if (!since) {
      return null;
    }
    const [diff, untracked] = await Promise.all([
      git("diff", "--name-only", since),
      git("ls-files", "--others", "--exclude-standard"),
    ]);
    if (diff === null || untracked === null) {
      return null;
    }
    return [
      ...new Set(
        [...diff.split("\n"), ...untracked.split("\n")].filter(Boolean),
      ),
    ];
  }

  inspectCheckout(path: string): CheckoutState {
    return inspect(path);
  }

  findCheckouts(roots: string[], depth: number): Promise<FoundCheckout[]> {
    return scan(roots, depth);
  }

  async clone(repo: string, dest: string): Promise<void> {
    await this.runTool(
      "clone",
      ["gh", "repo", "clone", repo, dest],
      { timeoutMs: CLONE_TIMEOUT_MS },
      (stderr, code) =>
        stderr.trim().split("\n").pop() || `gh repo clone exited ${code}`,
    );
  }

  // A tool run to its end through the process door; a failure is a
  // MuxFailed in the tool's own words, the ProcFailed its cause.
  private async runTool(
    op: string,
    argv: string[],
    options: proc.ProcOptions,
    words: (stderr: string, code: number) => string,
  ): Promise<string> {
    const out = await proc.run(argv, options).catch((err: unknown) => {
      throw MuxFailed.from(op, err);
    });
    if (out.code !== 0) {
      throw new MuxFailed({
        op,
        detail: words(out.stderr, out.code),
        cause: proc.failed(argv, out),
      });
    }
    return out.stdout;
  }

  async worktree(w: Worktree): Promise<MadeWorktree> {
    const argv = worktreeArgv(w, {
      repo_path: w.repoPath,
      create: w.create ? "-c" : "",
      branch: w.branch,
    });
    const stdout = await this.runTool(
      "worktree",
      argv,
      // pre-start hooks (installing deps) run before this returns.
      { cwd: w.repoPath, env: w.env, timeoutMs: WT_TIMEOUT_MS },
      (stderr, code) => wtError(stderr, `${argv[0]} exited ${code}`),
    );
    const made = parseWorktree(stdout);
    if (!made) {
      throw new MuxFailed({
        op: "worktree",
        detail: `no worktree path in: ${stdout.trim().slice(0, 200)}`,
      });
    }
    return made;
  }

  async setupWorktree(
    path: string,
    env: Record<string, string>,
  ): Promise<void> {
    await this.runTool(
      "setupWorktree",
      ["wt", "-C", path, "hook", "pre-start", "-y"],
      { cwd: path, env, timeoutMs: WT_TIMEOUT_MS },
      (stderr, code) => wtError(stderr, `wt hook pre-start exited ${code}`),
    );
  }

  async removeWorktree(repoPath: string, branch: string): Promise<void> {
    await this.runTool(
      "removeWorktree",
      ["wt", "-C", repoPath, "remove", branch, "-y"],
      { timeoutMs: WT_TIMEOUT_MS },
      (stderr, code) => wtError(stderr, `wt remove exited ${code}`),
    );
  }
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

// wt puts the reason on a ✗ line, the files it is about indented under it,
// and a ↳ hint last: the last line alone is the hint, which hid the reason
// ("To list branches, run ..." for a branch that is gone).
export function wtError(stderr: string, fallback: string): string {
  let reason = "";
  const detail: string[] = [];
  const hints: string[] = [];
  for (const raw of stderr.replace(ANSI, "").split("\n")) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    if (line.startsWith("↳")) {
      hints.push(line.slice(1).trim());
    } else if (line.startsWith("✗")) {
      reason = line.slice(1).trim();
    } else if (!reason) {
      reason = line;
    } else {
      detail.push(line);
    }
  }
  if (!reason) {
    return hints.join(" ") || fallback;
  }
  const head = detail.length ? `${reason} (${detail.join(", ")})` : reason;
  return [head, ...hints].join(". ");
}

// Every call to the real tmux is timed while perf is on, as mux.<method>.
// watch is left alone: it runs until aborted, so its length says nothing.
export function timedMux(inner: Mux): Mux {
  const wrapped = new Map<string, unknown>();
  return new Proxy(inner, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (
        typeof value !== "function" ||
        typeof prop !== "string" ||
        prop === "watch"
      ) {
        return value;
      }
      const known = wrapped.get(prop);
      if (known) {
        return known;
      }
      const fn = value as (...args: unknown[]) => unknown;
      const op = `mux.${prop}`;
      const call = (...args: unknown[]): unknown => {
        if (!perfOn()) {
          return fn.apply(target, args);
        }
        const done = perfStart(op);
        try {
          const out = fn.apply(target, args);
          if (out instanceof Promise) {
            return out.finally(() => done());
          }
          done();
          return out;
        } catch (err) {
          done({ ok: false });
          throw err;
        }
      };
      wrapped.set(prop, call);
      return call;
    },
  });
}
