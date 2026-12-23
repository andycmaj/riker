// The project journal (docs/session-digests-design.md): a plain text file
// per project under Riker's home, newest first, one entry per finished
// session and one line per other task event. The engine is its only
// writer. The file is the owner's too: Riker writes only between its own
// markers and never rewrites an entry it already wrote.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { RikerConfig } from "./config";
import {
  digestLinks,
  digestWanted,
  noteWatched,
  journalSwitch,
  lines,
  storySwitch,
} from "./digests";
import { watchSession } from "./digest-watcher";
import { EndReason } from "./lifecycle";
import { logger } from "./log";
import { paths } from "./paths";
import { mergeText } from "./proposals";
import { storyFromDigest } from "./story";
import type { Seams } from "./seams";
import { type Store, taskRef } from "./store";
import {
  DigestBy,
  ProjectEventKind,
  TaskEventKind,
  TaskStatus,
  type DigestRow,
  type PlanVersionRow,
  type ProjectEventRow,
  type ProjectRow,
  type TaskEventRow,
  type TaskRow,
} from "./types";

const log = logger("journal");

export const MARK = {
  statusBegin: "<!-- riker:status -->",
  statusEnd: "<!-- /riker:status -->",
  begin: "<!-- riker:journal -->",
  end: "<!-- /riker:journal -->",
  entry: (month: string) => `<!-- riker:entry ${month} -->`,
} as const;

const ENTRY_LINE = /^<!-- riker:entry (\d{4}-\d{2}) -->$/;

export const JOURNAL_LINK_TITLE = "Journal";

// ── where ───────────────────────────────────────────────────────────────

export function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "project"
  );
}

// A project's folder: its journal now, its tasks' documents later
// (tasks/<REF>/ beside it). Kept by id once made, so a rename does not
// strand the file.
export function projectDir(store: Store, project: ProjectRow): string {
  const key = `journal.dir.${project.id}`;
  const known = store.kvGet(key);
  if (known) {
    return known;
  }
  const dir = join(paths.home(), "projects", slug(project.name));
  store.kvSet(key, dir);
  return dir;
}

export const DirMove = {
  // No folder yet: the next entry makes it under the new name.
  none: "none",
  moved: "moved",
  // A folder of that name is there already: the old one stays in use.
  taken: "taken",
} as const;
export type DirMove = (typeof DirMove)[keyof typeof DirMove];

// A renamed project's folder takes the new name. The old path is left as a
// link to the new one, because agents already running were told it; the
// project's docs that pointed into it point at the new path.
export function renameProjectDir(
  store: Store,
  project: ProjectRow,
  name: string,
): { move: DirMove; from: string | null; to: string } {
  const key = `journal.dir.${project.id}`;
  const from = store.kvGet(key);
  const to = join(paths.home(), "projects", slug(name));
  if (!from || from === to) {
    return { move: DirMove.none, from, to: from ?? to };
  }
  if (!existsSync(from)) {
    store.kvSet(key, to);
    return { move: DirMove.none, from, to };
  }
  if (existsSync(to)) {
    return { move: DirMove.taken, from, to };
  }
  mkdirSync(dirname(to), { recursive: true });
  renameSync(from, to);
  try {
    symlinkSync(to, from, "dir");
  } catch (err) {
    log.warn("could not leave a link at the old journal folder", { from, err });
  }
  store.kvSet(key, to);
  relinkDocs(store, project.id, from, to);
  return { move: DirMove.moved, from, to };
}

// A doc's URL may be stored as file://<path> or as the bare path.
function relinkDocs(
  store: Store,
  projectId: number,
  from: string,
  to: string,
): void {
  for (const link of store.linksForProject(projectId)) {
    const scheme = link.url.startsWith("file://") ? "file://" : "";
    const path = link.url.slice(scheme.length);
    if (path !== from && !path.startsWith(`${from}/`)) {
      continue;
    }
    const url = `${scheme}${to}${path.slice(from.length)}`;
    store.removeProjectEdge(projectId, link.url);
    store.addProjectEdge(projectId, url, link.added_by, link.title);
  }
}

export function journalFile(store: Store, project: ProjectRow): string {
  return join(projectDir(store, project), "journal.md");
}

export function archiveFile(
  store: Store,
  project: ProjectRow,
  month: string,
): string {
  return join(projectDir(store, project), "journal", `${month}.md`);
}

// ── what it says ────────────────────────────────────────────────────────

// Local time, as the owner reads a clock.
export function stamp(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function monthOf(iso: string): string {
  return stamp(iso).slice(0, 7);
}

const OUTCOME_WORDS: Record<string, string> = {
  ready: "ready for review",
  blocked: "blocked",
  waiting: "waiting on the owner",
  stopped: "stopped before it finished",
};

function list(label: string, field: string): string | null {
  const items = lines(field);
  if (!items.length) {
    return null;
  }
  if (items.length === 1 && label !== "Learned" && label !== "Next") {
    return `${label}: ${items[0]}`;
  }
  return `${label}:\n${items.map((i) => `- ${i}`).join("\n")}`;
}

export function renderEntry(task: TaskRow, d: DigestRow): string {
  const links = digestLinks(d);
  const linkParts = [
    links.pr ? `PR ${links.pr}` : null,
    links.branch ? `branch ${links.branch}` : null,
    ...(links.docs ?? []).map(
      (l) => `doc ${l.title ? `${l.title} ` : ""}${l.url}`,
    ),
  ].filter(Boolean);
  const parts = [
    `${stamp(d.at)}  ${taskRef(task.id)}  ${task.title}  (${d.by === "agent" ? "agent" : "written up by the watcher"})\nOutcome: ${OUTCOME_WORDS[d.outcome] ?? d.outcome}`,
    list("Did", d.did),
    list("Decisions", d.decisions),
    list("Learned", d.learned),
    list("Blocked", d.blocked),
    list("Questions", d.questions),
    list("Next", d.next),
    linkParts.length ? `Links: ${linkParts.join(", ")}` : null,
  ];
  return parts.filter(Boolean).join("\n\n");
}

const EVENT_WORDS: Partial<Record<TaskEventKind, (e: TaskEventRow) => string>> =
  {
    [TaskEventKind.created]: () => "made",
    [TaskEventKind.done]: (e) =>
      e.detail ? `done (closed by ${e.detail})` : "done",
    [TaskEventKind.dropped]: () => "dropped",
    [TaskEventKind.later]: () => "put away for later",
    [TaskEventKind.reopened]: () => "reopened",
    [TaskEventKind.merged]: () => "merged",
    [TaskEventKind.unmerged]: () => "merge undone",
    [TaskEventKind.finished]: (e) =>
      `agent finished${e.detail ? `: ${e.detail}` : ""}`,
    [TaskEventKind.ended]: () => "session ended",
    [TaskEventKind.blocked]: () => "blocked",
    [TaskEventKind.unblocked]: () => "unblocked",
    [TaskEventKind.started]: (e) =>
      e.detail === "auto"
        ? "agent started by itself"
        : `agent started by ${starter(e.detail ?? "owner")}`,
  };

function starter(by: string): string {
  return by === "owner" ? "the owner" : writer(by);
}

export function renderLine(
  task: TaskRow,
  e: TaskEventRow,
  words?: string,
): string {
  const said = words ?? EVENT_WORDS[e.kind]?.(e) ?? e.kind;
  return `${stamp(e.at)}  ${taskRef(task.id)}  ${said}  (${task.title})`;
}

// Lines a version added and took out against the one before it: a line
// diff's counts (longest common subsequence), so a moved line is one of
// each.
export function lineChanges(
  before: string,
  after: string,
): { added: number; removed: number } {
  const a = before ? before.trimEnd().split("\n") : [];
  const b = after ? after.trimEnd().split("\n") : [];
  let prev = Array.from({ length: b.length + 1 }, () => 0);
  for (let i = 1; i <= a.length; i++) {
    const row = Array.from({ length: b.length + 1 }, () => 0);
    for (let j = 1; j <= b.length; j++) {
      row[j] =
        a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], row[j - 1]);
    }
    prev = row;
  }
  const same = prev[b.length];
  return { added: b.length - same, removed: a.length - same };
}

// Who wrote a version, as the journal says it: an asker names a manager or
// an agent by its task's ref.
function writer(by: string): string {
  return by.startsWith("manager ") ? "the manager" : by;
}

// A version in a few words: "rewritten by the manager, +6 -2".
export function versionWords(store: Store, v: PlanVersionRow): string {
  const before =
    v.n > 1 ? (store.planVersion(v.project_id, v.n - 1)?.text ?? "") : "";
  const { added, removed } = lineChanges(before, v.text);
  const did =
    v.reverts !== null
      ? `put back to version ${v.reverts}`
      : v.n === 1
        ? "written"
        : "rewritten";
  return `${did} by ${writer(v.by)}, +${added} -${removed}`;
}

// A plan version's line: the plan has no ref, so its version stands there.
export function planLine(store: Store, v: PlanVersionRow): string {
  return `${stamp(v.at)}  plan v${v.n}  ${versionWords(store, v)}`;
}

// One line per open task in the project: where its latest digest left it.
export function statusLines(store: Store, project: ProjectRow): string[] {
  const open = store
    .listTasks()
    .filter((t) => t.project_id === project.id && t.status === TaskStatus.open);
  return open.map((t) => {
    const d = store.latestDigest(t.id);
    const ref = taskRef(t.id);
    if (!d) {
      return `${ref}  ${t.title}: no session written up yet`;
    }
    const next = lines(d.next)[0];
    return `${ref}  ${t.title}: ${OUTCOME_WORDS[d.outcome] ?? d.outcome}${next ? `; next: ${next}` : ""}`;
  });
}

// The project's standing, as its manager or the owner last wrote it: first
// in the status block, one line.
export function standingLine(project: ProjectRow): string[] {
  const text = lines(project.standing).join("; ");
  return text
    ? [
        `Standing (${stamp(project.standing_at ?? project.updated_at)}): ${text}`,
      ]
    : [];
}

// ── placing it in the file ──────────────────────────────────────────────

function between(
  text: string,
  begin: string,
  end: string,
): { start: number; stop: number } | null {
  const a = text.indexOf(begin);
  if (a < 0) {
    return null;
  }
  const b = text.indexOf(end, a + begin.length);
  if (b < 0) {
    return null;
  }
  return { start: a + begin.length, stop: b };
}

export interface Placed {
  text: string;
  // Entries of earlier months taken out of the block, by month, newest first.
  rolled: Map<string, string[]>;
  // The markers were gone and were put back.
  remarked: boolean;
}

// Split a journal block into its entries, each with its month; text before
// the first entry marker (the owner's) stays first.
function entriesOf(block: string): {
  lead: string;
  entries: { month: string; text: string }[];
} {
  const entries: { month: string; text: string }[] = [];
  const leadLines: string[] = [];
  let cur: { month: string; lines: string[] } | null = null;
  for (const line of block.split("\n")) {
    const m = line.trim().match(ENTRY_LINE);
    if (m) {
      if (cur) {
        entries.push({ month: cur.month, text: cur.lines.join("\n") });
      }
      cur = { month: m[1], lines: [line] };
    } else if (cur) {
      cur.lines.push(line);
    } else {
      leadLines.push(line);
    }
  }
  if (cur) {
    entries.push({ month: cur.month, text: cur.lines.join("\n") });
  }
  return { lead: leadLines.join("\n"), entries };
}

function tidy(text: string): string {
  return text.replace(/^\n+|\n+$/g, "");
}

function joinBlock(lead: string, entries: string[]): string {
  const body = [tidy(lead), ...entries.map(tidy)].filter(Boolean).join("\n\n");
  return body ? `\n${body}\n` : "\n";
}

// The file with one more entry, the status block rewritten, and earlier
// months rolled out. Text outside the markers is left as it was.
export function placeEntry(
  file: string,
  opts: {
    title: string;
    entry: string;
    month: string;
    status: string[] | null;
  },
): Placed {
  let text = file;
  let remarked = false;
  if (!between(text, MARK.begin, MARK.end)) {
    remarked = file.trim().length > 0;
    const head = file.trim() ? "" : `${opts.title}\n\n`;
    const status = opts.status
      ? `${MARK.statusBegin}\n${MARK.statusEnd}\n\n`
      : "";
    text = `${head}${status}${MARK.begin}\n${MARK.end}\n${file.trim() ? `\n${file}` : ""}`;
  }
  if (opts.status) {
    let s = between(text, MARK.statusBegin, MARK.statusEnd);
    if (!s) {
      const at = text.indexOf(MARK.begin);
      text = `${text.slice(0, at)}${MARK.statusBegin}\n${MARK.statusEnd}\n\n${text.slice(at)}`;
      s = between(text, MARK.statusBegin, MARK.statusEnd)!;
    }
    const body = opts.status.length
      ? `\nNow:\n${opts.status.map((l) => `- ${l}`).join("\n")}\n`
      : "\n";
    text = `${text.slice(0, s.start)}${body}${text.slice(s.stop)}`;
  }
  const j = between(text, MARK.begin, MARK.end)!;
  const { lead, entries } = entriesOf(text.slice(j.start, j.stop));
  const rolled = new Map<string, string[]>();
  const kept: string[] = [];
  for (const e of entries) {
    if (e.month === opts.month) {
      kept.push(e.text);
    } else {
      rolled.set(e.month, [...(rolled.get(e.month) ?? []), e.text]);
    }
  }
  const fresh = `${MARK.entry(opts.month)}\n${opts.entry}`;
  text = `${text.slice(0, j.start)}${joinBlock(lead, [fresh, ...kept])}${text.slice(j.stop)}`;
  return { text, rolled, remarked };
}

// Entries rolled out of the journal, laid on top of a month's file.
export function placeRolled(
  file: string,
  title: string,
  entries: string[],
): string {
  let text = file;
  if (!between(text, MARK.begin, MARK.end)) {
    text = `${file.trim() ? `${file.trimEnd()}\n\n` : `${title}\n\n`}${MARK.begin}\n${MARK.end}\n`;
  }
  const j = between(text, MARK.begin, MARK.end)!;
  const { lead, entries: had } = entriesOf(text.slice(j.start, j.stop));
  return `${text.slice(0, j.start)}${joinBlock(lead, [...entries, ...had.map((e) => e.text)])}${text.slice(j.stop)}`;
}

// ── writing ─────────────────────────────────────────────────────────────

function readOr(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

// Whole file or nothing: an editor never sees half a write.
function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.riker-tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

// The journal is a doc of its project, so every brief there names it.
function register(store: Store, project: ProjectRow, file: string): void {
  const url = `file://${file}`;
  if (store.projectLink(project.id, url)) {
    return;
  }
  store.addProjectEdge(project.id, url, "riker", JOURNAL_LINK_TITLE);
}

export function writeJournal(
  store: Store,
  project: ProjectRow,
  entry: string,
  at: string,
): string {
  const file = journalFile(store, project);
  const month = monthOf(at);
  const placed = placeEntry(readOr(file), {
    title: `${project.name}: journal`,
    entry,
    month,
    status: [
      ...standingLine(store.getProject(project.id) ?? project),
      ...statusLines(store, project),
    ],
  });
  for (const [m, entries] of placed.rolled) {
    const archive = archiveFile(store, project, m);
    writeAtomic(
      archive,
      placeRolled(readOr(archive), `${project.name}: journal, ${m}`, entries),
    );
  }
  writeAtomic(file, placed.text);
  if (placed.remarked) {
    log.info("journal markers were gone; put back at the top", {
      project: project.id,
    });
  }
  register(store, project, file);
  return file;
}

// ── the engine's part ───────────────────────────────────────────────────

const CURSOR = "journal.events";

// A finished session's digest: the one `done` wrote just before the event.
function digestFor(
  store: Store,
  task: TaskRow,
  e: TaskEventRow,
): DigestRow | null {
  const d = store.latestDigest(task.id);
  if (!d) {
    return null;
  }
  const gap = Date.parse(e.at) - Date.parse(d.at);
  return gap >= -1000 && gap < 60_000 ? d : null;
}

// The agent wrote this run of the session up with done (its entry is the
// `finished` one). A resumed session keeps its id, so only a digest since
// the session last ended counts.
function doneSince(store: Store, sessionId: string, e: TaskEventRow): boolean {
  const before = store.sessionEndedBefore(sessionId, e.id)?.at ?? "";
  return store
    .digestsForSession(sessionId)
    .some((d) => d.by === DigestBy.agent && d.at > before);
}

// What one event adds: an entry, a line, or nothing.
async function heard(
  store: Store,
  seams: Seams,
  config: RikerConfig,
  e: TaskEventRow,
): Promise<void> {
  const task = store.getTask(e.task_id);
  if (!task) {
    return;
  }
  const project = task.project_id ? store.getProject(task.project_id) : null;
  const journal = journalSwitch(config, project).on && project !== null;

  if (e.kind === TaskEventKind.ended) {
    const session = e.detail ? store.getSession(e.detail) : null;
    if (!session) {
      noteWatched(store, e.id, "its session is gone");
      return;
    }
    if (session.end_reason === EndReason.restart) {
      noteWatched(store, e.id, "its session ended on a restart");
      return;
    }
    if (doneSince(store, session.id, e)) {
      noteWatched(store, e.id, null);
      return;
    }
    if (!digestWanted(store, config, task)) {
      noteWatched(store, e.id, "no write-up is wanted");
      return;
    }
    const watched = await watchSession(store, seams, config, task, session);
    noteWatched(store, e.id, watched.digest ? null : watched.why);
    if (watched.digest && storySwitch(store, config, task).on) {
      storyFromDigest(store, watched.digest);
    }
    if (!journal || !project) {
      return;
    }
    writeJournal(
      store,
      project,
      watched.digest
        ? renderEntry(task, watched.digest)
        : renderLine(task, e, `session ended; ${watched.why}`),
      e.at,
    );
    return;
  }
  if (!journal || !project) {
    return;
  }
  if (e.kind === TaskEventKind.finished) {
    const d = digestFor(store, task, e);
    writeJournal(
      store,
      project,
      d ? renderEntry(task, d) : renderLine(task, e),
      e.at,
    );
    return;
  }
  if (EVENT_WORDS[e.kind]) {
    writeJournal(store, project, renderLine(task, e), e.at);
  }
}

let running = false;

const PLAN_CURSOR = "journal.plans";

// A plan version's line, when its project's journal is on.
function heardPlan(store: Store, config: RikerConfig, v: PlanVersionRow): void {
  const project = store.getProject(v.project_id);
  if (project && journalSwitch(config, project).on) {
    writeJournal(store, project, planLine(store, v), v.at);
  }
}

const PROJECT_CURSOR = "journal.projects";

const PROJECT_WORDS: Record<ProjectEventKind, string> = {
  [ProjectEventKind.autoOn]:
    "auto-start turned on: the plan starts its next ready step by itself",
  [ProjectEventKind.autoOff]:
    "auto-start turned off: no step starts without you",
  [ProjectEventKind.done]: "marked done by you",
  [ProjectEventKind.reopened]: "reopened by you",
};

export function projectLine(e: ProjectEventRow): string {
  return `${stamp(e.at)}  project  ${PROJECT_WORDS[e.kind] ?? e.kind}`;
}

// The owner's toggle of a project's switch, when its journal is on.
function heardProject(
  store: Store,
  config: RikerConfig,
  e: ProjectEventRow,
): void {
  const project = store.getProject(e.project_id);
  if (project && journalSwitch(config, project).on) {
    writeJournal(store, project, projectLine(e), e.at);
  }
}

// Where a cursor stands, or null on a first look, which starts it at the
// newest row: history writes nothing.
function cursorAt(
  store: Store,
  key: string,
  newest: () => number,
): number | null {
  const cursor = store.kvGet(key);
  if (cursor === null) {
    store.kvSet(key, String(newest()));
    return null;
  }
  return Number(cursor);
}

// Task events and plan versions since the last look, each with its own
// cursor, written in the order they happened. One at a time; a watcher
// call in the middle holds the rest until it is back. With both features
// off everywhere and no plan's manager to write steps up for, it writes
// nothing, and forgets its cursors once: what happens while off is never
// written up, and turning one on is a first look again.
export async function journalTick(
  store: Store,
  seams: Seams,
  config: RikerConfig,
): Promise<number> {
  if (running) {
    return 0;
  }
  running = true;
  try {
    if (
      !config.journal.enabled &&
      !config.story.enabled &&
      !store.anyDigestSwitchOn() &&
      !store.anyOpenManager()
    ) {
      for (const key of [CURSOR, PLAN_CURSOR, PROJECT_CURSOR]) {
        if (store.kvGet(key) !== null) {
          store.kvDelete(key);
        }
      }
      return 0;
    }
    const events = cursorAt(store, CURSOR, store.lastTaskEventId);
    const versions = cursorAt(store, PLAN_CURSOR, store.lastPlanVersionId);
    const toggles = cursorAt(store, PROJECT_CURSOR, store.lastProjectEventId);
    const items = [
      ...(events === null ? [] : store.taskEventsAfter(events)).map((e) => ({
        at: e.at,
        run: async () => {
          try {
            await heard(store, seams, config, e);
          } catch (err) {
            log.error("journal event failed", {
              event: e.id,
              task: e.task_id,
              err: err instanceof Error ? err.name : "error",
            });
            if (e.kind === TaskEventKind.ended) {
              noteWatched(store, e.id, "the write-up failed");
            }
          }
          store.kvSet(CURSOR, String(e.id));
        },
      })),
      ...(versions === null ? [] : store.planVersionsAfter(versions)).map(
        (v) => ({
          at: v.at,
          run: () => {
            try {
              heardPlan(store, config, v);
            } catch (err) {
              log.error("journal plan version failed", {
                project: v.project_id,
                version: v.n,
                err: err instanceof Error ? err.name : "error",
              });
            }
            store.kvSet(PLAN_CURSOR, String(v.id));
            return Promise.resolve();
          },
        }),
      ),
      ...(toggles === null ? [] : store.projectEventsAfter(toggles)).map(
        (e) => ({
          at: e.at,
          run: () => {
            heardProject(store, config, e);
            store.kvSet(PROJECT_CURSOR, String(e.id));
            return Promise.resolve();
          },
        }),
      ),
    ];
    // Stable: each source stays in its own order.
    items.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    for (const item of items) {
      await item.run();
    }
    return items.length;
  } finally {
    running = false;
  }
}

export function journalExists(store: Store, project: ProjectRow): boolean {
  return existsSync(journalFile(store, project));
}

// ── reading it ──────────────────────────────────────────────────────────

const STAMPED = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}  /;

// The file as markdown for V's reader. It is written as plain lines, which
// markdown would run together: the markers go, the title and the status
// block become headings, a session's first line a heading of its own and
// an event's line a list item. Text the owner wrote passes through.
export function journalMarkdown(file: string): string {
  const src = file.split("\n").filter((l) => !/^\s*<!--.*-->\s*$/.test(l));
  const out: string[] = [];
  const nextText = (i: number) => src.slice(i + 1).find((l) => l.trim()) ?? "";
  src.forEach((line, i) => {
    if (line === "Now:") {
      out.push("## Now");
    } else if (STAMPED.test(line)) {
      out.push(
        nextText(i).startsWith("Outcome:") ? `### ${line}` : `- ${line}`,
      );
    } else if (
      !out.some((l) => l.trim()) &&
      line.trim() &&
      !line.startsWith("#")
    ) {
      out.push(`# ${line}`);
    } else {
      out.push(line);
    }
  });
  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// The journal's file and what it says now, or null before its first entry.
export function readJournal(
  store: Store,
  project: ProjectRow,
): { file: string; text: string } | null {
  const file = journalFile(store, project);
  if (!existsSync(file)) {
    return null;
  }
  return { file, text: readOr(file) };
}

export const JournalSave = {
  unchanged: "unchanged",
  saved: "saved",
  // The engine wrote while the owner edited; both kept.
  merged: "merged",
  // Both touched the same lines: nothing written.
  conflict: "conflict",
} as const;
export type JournalSave = (typeof JournalSave)[keyof typeof JournalSave];

// The owner's edit, made on a copy of the file as it was at `base`. The
// engine may have written an entry since; saving the copy whole would drop
// it, so the edit goes over the file as it is now (git merge-file).
export function saveJournalEdit(
  store: Store,
  project: ProjectRow,
  base: string,
  edited: string,
): JournalSave {
  if (edited === base) {
    return JournalSave.unchanged;
  }
  const file = journalFile(store, project);
  const now = readOr(file);
  const merged = mergeText(edited, base, now);
  if (merged === null) {
    return JournalSave.conflict;
  }
  writeAtomic(file, merged);
  return now === base ? JournalSave.saved : JournalSave.merged;
}
