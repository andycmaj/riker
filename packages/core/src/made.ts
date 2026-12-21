// What an agent made that the owner should be able to reach from its task:
// a document written to disk, a Claude artifact or doc, a page or canvas a
// connector created, a draft. Claude Code's PostToolUse hook ("made") hands
// each call here; a headless turn hands its tool results here too. What
// comes back is a link (core/links.ts) the task holds as a `refs` edge, one
// per Subject, so writing a file twenty times links it once.
//
// A file is a document by where it is and what it is, never by reading it:
// - a document's extension (prose, a table, an office file, a page);
// - not temp or scratch (the OS temp folder, a `scratchpad`), not a
//   dependency or build folder, not Claude's or Riker's own state (but a
//   Claude plan, a task's work folder and Riker's drafts are documents);
// - inside a git checkout it is source unless this call created it and it
//   is prose (.md and kin) outside test and tooling folders: an edit to a
//   README, or a new component.html, is a source change, while a new
//   docs/design.md is the agent's write-up.
//
// A file made some other way (a screenshot a browser tool saved, a log a
// test run wrote) fires no hook, so each Stop and session end also scans
// the task's work dirs (its worktree and its work folder, never anywhere
// else) for files born since the last scan: media, logs and the documents
// above, but what git tracks (`foundDocuments`).

import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, sep } from "node:path";
import { paths } from "./paths";

export interface MadeCall {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
}

export interface MadeLink {
  url: string;
  title: string;
}

// The tools the hook fires on. Reads, listings and comments name things the
// agent did not make, so they are left out by name.
export const FILE_TOOLS = ["Write", "Edit", "MultiEdit"] as const;

const CONNECTOR_TOOLS = [
  "Artifact",
  "mcp__.*Claude_Docs__(batch|create)",
  "mcp__claude-artifacts__(publish_version|publish_files|edit_version|create_from_type)",
  "mcp__.*Notion__notion-(create-pages|duplicate-page|create-database)",
  "mcp__.*Slack__slack_(create_canvas|send_message_draft|create_list)",
  "mcp__.*Google_(Docs|Sheets|Slides|Drive)__.*(create|copy).*",
];

export const MADE_TOOLS = `^(${[...FILE_TOOLS, ...CONNECTOR_TOOLS].join("|")})$`;

// A PR an agent opens is the task's work, not a link: `gh pr create` prints
// its URL, which the hook takes (`madePrs`). The hook fires only on that
// command (Claude Code's `if`, in permission-rule form), so other Bash
// calls start no process.
export const PR_CREATE_IF = "Bash(gh pr create*)";

const MADE = new RegExp(MADE_TOOLS);

export function isMadeTool(tool: string): boolean {
  return MADE.test(tool);
}

// The link a call made, or null when it made nothing worth linking.
// `files: false` takes connectors only (a headless turn keeps its files on
// the turn already: What it made).
export interface MadeOptions {
  files?: boolean;
  // Folders whose files are scratch; the OS temp folders by default.
  tempRoots?: string[];
}

export function madeLink(
  call: MadeCall,
  opts: MadeOptions = {},
): MadeLink | null {
  const tool = call.tool_name ?? "";
  if (!isMadeTool(tool)) {
    return null;
  }
  if ((FILE_TOOLS as readonly string[]).includes(tool)) {
    return opts.files === false ? null : fileLink(call, opts.tempRoots);
  }
  return connectorLink(call);
}

// ---- files ----

const DOC_EXT = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".rst",
  ".adoc",
  ".org",
  ".txt",
  ".html",
  ".htm",
  ".csv",
  ".tsv",
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
]);

// Screenshots, recordings and logs: evidence an agent leaves.
const MEDIA_EXT = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".heic",
  ".bmp",
  ".tif",
  ".tiff",
  ".mp4",
  ".mov",
  ".m4v",
  ".webm",
]);

const LOG_EXT = new Set([".log"]);

// Inside a checkout only prose counts, since a page or a table there is as
// likely the code's own.
const PROSE_EXT = new Set([".md", ".markdown", ".rst", ".adoc", ".org"]);

// What the scan takes inside a checkout beside prose: media, a PDF and a
// log the repo does not track are not the code's.
const FOUND_EXT = new Set([...MEDIA_EXT, ...LOG_EXT, ".pdf"]);

// Where a repo keeps its own images: a new one there is an asset.
const REPO_ASSET_DIRS = new Set([
  "src",
  "lib",
  "app",
  "public",
  "static",
  "assets",
  "images",
  "img",
  "icons",
  "res",
  "resources",
]);

const NOISE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  "vendor",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".next",
  "scratchpad",
]);

// In a checkout: what tooling and tests keep, not write-ups.
const REPO_NOISE_DIRS = new Set([
  "test",
  "tests",
  "__tests__",
  "__snapshots__",
  "fixtures",
  "testdata",
  ".github",
  ".changeset",
  ".claude",
  ".husky",
  "tmp",
  "temp",
  "scratch",
]);

// Files every repo keeps: a new one is still the code's, not a write-up.
const REPO_FILES =
  /^(readme|changelog|changes|history|license|licence|copying|contributing|code_of_conduct|security|agents|claude|gemini|skill|codeowners|authors|notice)(\.[a-z]+)?$/i;

function fileLink(call: MadeCall, temp?: string[]): MadeLink | null {
  const input = call.tool_input ?? {};
  const raw = typeof input.file_path === "string" ? input.file_path : "";
  if (!raw || !isAbsolute(raw)) {
    return null;
  }
  const path = real(raw);
  if (!isDocument(path, created(call), temp)) {
    return null;
  }
  return { url: path, title: basename(path) };
}

// Whether this call brought the file into being: Write says so in its
// result ({ type: "create" }). An Edit changes a file that was there.
function created(call: MadeCall): boolean {
  if (call.tool_name !== "Write") {
    return false;
  }
  const res = call.tool_response;
  return (
    typeof res === "object" &&
    res !== null &&
    (res as { type?: unknown }).type === "create"
  );
}

// `found`: the scan found it, born this session and untracked (git's word
// is asked after), not a Write's own file.
export function isDocument(
  path: string,
  createdNow: boolean,
  temp: string[] = tempRoots(),
  found = false,
): boolean {
  const ext = extname(path).toLowerCase();
  if (!DOC_EXT.has(ext) && !MEDIA_EXT.has(ext) && !LOG_EXT.has(ext)) {
    return false;
  }
  // Riker's home first: a test's, or a fixture's, may sit in temp.
  const own = ownState(path);
  if (own === false) {
    return false;
  }
  if (own === null && underAny(path, temp)) {
    return false;
  }
  const parts = path.split(sep);
  if (parts.some((p) => NOISE_DIRS.has(p))) {
    return false;
  }
  const repo = checkoutOf(path);
  if (!repo) {
    return true;
  }
  const prose = PROSE_EXT.has(ext);
  if (!createdNow || !(prose || (found && FOUND_EXT.has(ext)))) {
    return false;
  }
  if (REPO_FILES.test(basename(path))) {
    return false;
  }
  const inside = path
    .slice(repo.length + 1)
    .split(sep)
    .slice(0, -1)
    .map((p) => p.toLowerCase());
  if (inside.some((p) => REPO_NOISE_DIRS.has(p))) {
    return false;
  }
  return prose || !inside.some((p) => REPO_ASSET_DIRS.has(p));
}

// ---- the scan ----

// A turn that saves a hundred screenshots links the first few; the rest
// are a folder the agent can name.
export const MAX_FOUND = 20;
// Bounds on the walk, since it runs in a hook.
const MAX_DEPTH = 8;
const MAX_ENTRIES = 20_000;

export interface FoundOptions {
  tempRoots?: string[];
  // git ls-files over the candidates; a test fakes it.
  tracked?: (repo: string, files: string[]) => Set<string> | null;
}

// The documents under these roots born at or after `since` (ms), oldest
// first, at most MAX_FOUND: each a file isDocument takes as found, that
// git does not track. A file under no root is never looked at.
export function foundDocuments(
  roots: string[],
  since: number,
  opts: FoundOptions = {},
): MadeLink[] {
  const temp = opts.tempRoots ?? tempRoots();
  const tracked = opts.tracked ?? gitTracked;
  const born: { path: string; at: number }[] = [];
  const seen = new Set<string>();
  let entries = 0;
  const walk = (dir: string, depth: number) => {
    let list;
    try {
      list = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      if (++entries > MAX_ENTRIES) {
        return;
      }
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (
          depth < MAX_DEPTH &&
          !e.name.startsWith(".") &&
          !NOISE_DIRS.has(e.name)
        ) {
          walk(path, depth + 1);
        }
        continue;
      }
      if (!e.isFile() || seen.has(path)) {
        continue;
      }
      const at = bornAt(path);
      if (at === null || at < since) {
        continue;
      }
      seen.add(path);
      if (isDocument(path, true, temp, true)) {
        born.push({ path, at });
      }
    }
  };
  for (const root of new Set(roots.map(real))) {
    walk(root, 0);
  }
  const keep = untracked(
    born.map((b) => b.path),
    tracked,
  );
  return born
    .filter((b) => keep.has(b.path))
    .sort((a, b) => a.at - b.at || a.path.localeCompare(b.path))
    .slice(0, MAX_FOUND)
    .map((b) => ({ url: b.path, title: basename(b.path) }));
}

// When the file came to be: its birth time where the disk keeps one, else
// its last write (Linux without statx reports no birth).
function bornAt(path: string): number | null {
  try {
    const st = statSync(path);
    return st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
  } catch {
    return null;
  }
}

// The paths no checkout tracks. One git call per checkout, only when there
// is a candidate in it; when git cannot answer, the checkout's are dropped.
function untracked(
  paths: string[],
  tracked: NonNullable<FoundOptions["tracked"]>,
): Set<string> {
  const byRepo = new Map<string, string[]>();
  const keep = new Set<string>();
  for (const p of paths) {
    const repo = checkoutOf(p);
    if (!repo) {
      keep.add(p);
      continue;
    }
    byRepo.set(repo, [...(byRepo.get(repo) ?? []), p]);
  }
  for (const [repo, files] of byRepo) {
    const known = tracked(repo, files);
    if (!known) {
      continue;
    }
    for (const f of files) {
      if (!known.has(f)) {
        keep.add(f);
      }
    }
  }
  return keep;
}

function gitTracked(repo: string, files: string[]): Set<string> | null {
  const rel = files.map((f) => f.slice(repo.length + 1));
  const res = Bun.spawnSync(
    ["git", "--literal-pathspecs", "-C", repo, "ls-files", "-z", "--", ...rel],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  if (res.exitCode !== 0) {
    return null;
  }
  return new Set(
    res.stdout
      .toString()
      .split("\0")
      .filter(Boolean)
      .map((r) => join(repo, r)),
  );
}

// Claude's and Riker's own folders hold state, not deliverables, but for
// the places an agent is told to put its work. Null: neither folder.
function ownState(path: string): boolean | null {
  const claude = join(homedir(), ".claude");
  if (under(path, claude)) {
    return under(path, join(claude, "plans"));
  }
  const home = paths.home();
  if (!under(path, home) && !under(path, real(home))) {
    return null;
  }
  const rel = (root: string) =>
    under(path, root) ? path.slice(root.length + 1) : null;
  const inHome = rel(home) ?? rel(real(home)) ?? "";
  const [top, task, sub] = inHome.split(sep);
  if (top === "drafts") {
    return true;
  }
  // A task's work folder is its scratch repo; its launch files are Riker's.
  return top === "work" && !!task && sub !== "launch";
}

function tempRoots(): string[] {
  const roots = new Set<string>();
  for (const t of [tmpdir(), "/tmp", "/var/tmp", "/private/tmp"]) {
    roots.add(t);
    roots.add(real(t));
  }
  return [...roots];
}

// The checkout a file sits in: the nearest folder above it with a .git
// (a folder, or the file a worktree has). No git process: hooks are short.
function checkoutOf(path: string): string | null {
  let dir = dirname(path);
  for (;;) {
    if (existsSync(join(dir, ".git"))) {
      return dir;
    }
    const up = dirname(dir);
    if (up === dir) {
      return null;
    }
    dir = up;
  }
}

function under(path: string, root: string): boolean {
  return (
    path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
  );
}

function underAny(path: string, roots: string[]): boolean {
  return roots.some((r) => under(path, r));
}

// The path as it is on disk, so /tmp and /private/tmp, or a linked folder,
// fold into one link. A file not there yet keeps its folder's real path.
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}

// ---- pull requests ----

const PR_CREATE = /(^|[\s;&|(])gh\s+pr\s+create\b/;
// gh prints the new PR's URL on a line of its own; one that exists already
// is named at the end of its error.
const PR_LINE =
  /^\s*(https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+)\s*$/gm;
const PR_EXISTS =
  /already exists:?\s*(https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+)/g;

// The PRs a `gh pr create` call opened (or found open for its branch),
// read from its output. Any other call made none.
export function madePrs(call: MadeCall): string[] {
  const command = str(call.tool_input?.command);
  if (call.tool_name !== "Bash" || !command || !PR_CREATE.test(command)) {
    return [];
  }
  const res = call.tool_response;
  const part = (key: string) =>
    typeof res === "object" && res !== null
      ? text((res as Record<string, unknown>)[key] ?? "")
      : "";
  const out = typeof res === "string" ? res : part("stdout");
  const err = typeof res === "string" ? res : part("stderr");
  const urls = new Set<string>();
  for (const m of out.matchAll(PR_LINE)) {
    urls.add(m[1]);
  }
  for (const m of err.matchAll(PR_EXISTS)) {
    urls.add(m[1]);
  }
  return [...urls];
}

// ---- connectors ----

const ARTIFACT_URL = /https:\/\/claude\.ai\/(?:code\/)?artifacts?\/[\w-]+/;
const ANY_URL = /https?:\/\/[^\s"'<>()[\]\\|`]+/g;

function text(v: unknown): string {
  return typeof v === "string" ? v : (JSON.stringify(v) ?? "");
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function fileTitle(file: unknown): string | null {
  const f = str(file);
  return f ? basename(f).replace(/\.[^.]+$/, "") || null : null;
}

// The first URL in the result on one of these hosts.
function urlOn(v: unknown, hosts: RegExp): string | null {
  for (const m of text(v).matchAll(ANY_URL)) {
    const url = m[0].replace(/[.,;:!?*_~]+$/, "");
    try {
      if (hosts.test(new URL(url).host)) {
        return url;
      }
    } catch {
      // not a URL after all
    }
  }
  return null;
}

function connectorLink(call: MadeCall): MadeLink | null {
  const tool = call.tool_name ?? "";
  const input = call.tool_input ?? {};
  const res = call.tool_response;
  const artifactUrl = () =>
    str(input.url)?.match(ARTIFACT_URL)?.[0] ??
    text(res).match(ARTIFACT_URL)?.[0] ??
    null;
  const made = (url: string | null, title: string) =>
    url ? { url, title } : null;

  if (tool === "Artifact") {
    const action = input.action ?? "publish";
    if (action !== "publish" || input.asset) {
      return null;
    }
    return made(
      artifactUrl(),
      str(input.title) ?? fileTitle(input.file_path) ?? "Claude artifact",
    );
  }
  if (/^mcp__.*Claude_Docs__/.test(tool)) {
    const container = (input.container ?? {}) as {
      create?: { name?: unknown };
    };
    return made(artifactUrl(), str(container.create?.name) ?? "Claude doc");
  }
  if (tool.startsWith("mcp__claude-artifacts__")) {
    const files = Array.isArray(input.files) ? input.files : [];
    const index = files.find(
      (f) => (f as { as?: unknown })?.as === "index.html",
    ) as { path?: unknown } | undefined;
    return made(
      artifactUrl(),
      str(input.title) ??
        str(input.artifact_title) ??
        fileTitle(index?.path) ??
        "Claude artifact",
    );
  }
  if (/Notion__/.test(tool)) {
    const pages = Array.isArray(input.pages) ? input.pages : [];
    const first = (pages[0] ?? {}) as { properties?: Record<string, unknown> };
    const title =
      str(first.properties?.title) ??
      str(first.properties?.Name) ??
      str(input.title) ??
      "Notion page";
    return made(urlOn(res, /(^|\.)notion\.(so|site)$/), title);
  }
  if (/Slack__/.test(tool)) {
    const title = tool.endsWith("send_message_draft")
      ? "Slack draft"
      : (str(input.title) ??
        (tool.endsWith("create_list") ? "Slack list" : "Slack canvas"));
    return made(urlOn(res, /(^|\.)slack\.com$/), title);
  }
  if (/Google_/.test(tool)) {
    return made(
      urlOn(res, /^(docs|drive)\.google\.com$/),
      str(input.title) ?? str(input.name) ?? "Google doc",
    );
  }
  return null;
}
