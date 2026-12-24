// A finished session written up once (docs/session-digests-design.md): the
// project journal (core/journal.ts) and the task's story (core/story.ts)
// both read it. The agent writes one with `riker-tools done`; the watcher
// (core/digest-watcher.ts) writes one for a session that ended without.

import { statSync } from "node:fs";
import type { RikerConfig } from "./config";
import { sameAsFiled } from "./knowledge-search";
import { inAPlan, stepBrief } from "./plan";
import { taskPr } from "./pr";
import type { Seams } from "./seams";
import { type Store, taskRef } from "./store";
import { subjectKey } from "./subjects";
import {
  DigestBy,
  DigestOutcome,
  type DigestLinks,
  type DigestRow,
  type ProjectRow,
  type SessionRow,
  type TaskRow,
} from "./types";

// ── switches ────────────────────────────────────────────────────────────

// Where a switch's value came from: the row's own, the project's, config.
export const SwitchFrom = {
  task: "task",
  project: "project",
  config: "config",
} as const;
export type SwitchFrom = (typeof SwitchFrom)[keyof typeof SwitchFrom];

export interface Switch {
  on: boolean;
  from: SwitchFrom;
}

export function set(v: number | null | undefined): v is number {
  return v === 0 || v === 1;
}

export function journalSwitch(
  config: RikerConfig,
  project: ProjectRow | null,
): Switch {
  if (project && set(project.journal)) {
    return { on: project.journal === 1, from: SwitchFrom.project };
  }
  return { on: config.journal.enabled, from: SwitchFrom.config };
}

// Pure, for a view that read the project through the read model.
export function storySwitchOf(
  config: RikerConfig,
  task: TaskRow,
  project: ProjectRow | null,
): Switch {
  if (set(task.story)) {
    return { on: task.story === 1, from: SwitchFrom.task };
  }
  return projectStoryDefault(config, project);
}

// What a project's tasks' stories follow when a task says nothing.
export function projectStoryDefault(
  config: RikerConfig,
  project: ProjectRow | null,
): Switch {
  if (project && set(project.story)) {
    return { on: project.story === 1, from: SwitchFrom.project };
  }
  return { on: config.story.enabled, from: SwitchFrom.config };
}

export function storySwitch(
  store: Store,
  config: RikerConfig,
  task: TaskRow,
): Switch {
  return storySwitchOf(
    config,
    task,
    task.project_id ? store.getProject(task.project_id) : null,
  );
}

export function journalOn(
  store: Store,
  config: RikerConfig,
  task: TaskRow,
): boolean {
  if (!task.project_id) {
    return false;
  }
  return journalSwitch(config, store.getProject(task.project_id)).on;
}

// A digest is made when either reader wants it, or the task is a plan
// step: its manager writes the step's Outcome from it.
export function digestWanted(
  store: Store,
  config: RikerConfig,
  task: TaskRow,
): boolean {
  return (
    storySwitch(store, config, task).on ||
    journalOn(store, config, task) ||
    stepBrief(store, task) !== null ||
    inAPlan(store, task)
  );
}

// What the watcher made of a session's end, by its `ended` event: written
// up (a digest, its own or the agent's), or why not. A done wake waits on
// it (core/manager.ts). Only the newest are kept: a wait outlives no more.
const WATCHED = "digest.watched";
const WATCHED_KEPT = 50;

function watchedMap(store: Store): Record<string, string | null> {
  try {
    return JSON.parse(store.kvGet(WATCHED) ?? "{}") as Record<
      string,
      string | null
    >;
  } catch {
    return {};
  }
}

export function noteWatched(
  store: Store,
  endedEventId: number,
  why: string | null,
): void {
  const map: Record<string, string | null> = {
    ...watchedMap(store),
    [String(endedEventId)]: why,
  };
  const kept = Object.keys(map)
    .sort((a, b) => Number(b) - Number(a))
    .slice(0, WATCHED_KEPT);
  store.kvSet(
    WATCHED,
    JSON.stringify(Object.fromEntries(kept.map((id) => [id, map[id]]))),
  );
}

// null while the watcher has not had its say; `why` null when it is
// written up.
export function watchedOf(
  store: Store,
  endedEventId: number,
): { why: string | null } | null {
  const map = watchedMap(store);
  return endedEventId in map ? { why: map[endedEventId] } : null;
}

// A task's last write-up as its manager reads it on a done wake: what it
// did, decided, learned and left next; null when it wrote none.
export function writeUp(store: Store, taskId: number): string | null {
  const d = store.latestDigest(taskId);
  if (!d) {
    return null;
  }
  const part = (label: string, field: string) => {
    const items = lines(field);
    return items.length
      ? `${label}:\n${items.map((l) => `- ${l}`).join("\n")}`
      : "";
  };
  const out = [
    part("Did", d.did),
    part("Decisions", d.decisions),
    part("Learned", d.learned),
    part("Next", d.next),
    part("Blocked", d.blocked),
    part("Questions", d.questions),
  ].filter(Boolean);
  return out.length ? out.join("\n") : null;
}

// "story: on (project)": what the Canvas and info views say.
export function switchWords(name: string, s: Switch): string {
  return `${name}: ${s.on ? "on" : "off"} (${s.from})`;
}

// A switch as the owner sets it: on, off, or back to the level above.
export const SwitchValue = {
  on: "on",
  off: "off",
  default: "default",
} as const;
export type SwitchValue = (typeof SwitchValue)[keyof typeof SwitchValue];

export function switchColumn(v: SwitchValue): number | null {
  return v === SwitchValue.on ? 1 : v === SwitchValue.off ? 0 : null;
}

// ── secrets ─────────────────────────────────────────────────────────────

const REDACTED = "[redacted]";

// Obvious secret shapes. Not a scanner: a guard against an agent pasting a
// token into what it learned.
const SECRET_SHAPES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g,
];

const SECRET_VALUE =
  /\b(password|passwd|token|secret|api[_-]?key)(\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi;

export function redact(text: string): string {
  let out = text;
  for (const shape of SECRET_SHAPES) {
    out = out.replace(shape, REDACTED);
  }
  return out.replace(
    SECRET_VALUE,
    (_m, key: string, sep: string) => `${key}${sep}${REDACTED}`,
  );
}

// ── lists ───────────────────────────────────────────────────────────────

// A list field holds one item per line: given as repeated flags or as one
// text with lines or "- " bullets.
export function toLines(v: string | string[] | undefined): string[] {
  const items = Array.isArray(v) ? v : v ? [v] : [];
  return items
    .flatMap((i) => i.split("\n"))
    .map((l) => l.replace(/^\s*[-*•]\s+/, "").trim())
    .filter(Boolean);
}

export function lines(field: string): string[] {
  return field ? field.split("\n").filter(Boolean) : [];
}

// riker-tools done's list flags, one item each: citty keeps only the last
// value of a flag given twice.
export function repeated(
  rawArgs: string[],
  name: string,
): string[] | undefined {
  const out: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === `--${name}` && i + 1 < rawArgs.length) {
      out.push(rawArgs[++i]);
    } else if (a.startsWith(`--${name}=`)) {
      out.push(a.slice(name.length + 3));
    }
  }
  return out.length ? out : undefined;
}

// ── what the agent says at done ─────────────────────────────────────────

export interface DigestArgs {
  summary: string;
  goal?: string | string[];
  did?: string | string[];
  decision?: string | string[];
  learned?: string | string[];
  next?: string | string[];
  blocked?: string | string[];
  question?: string | string[];
  outcome?: string;
  // Learned lines (by their text) that restate an entry this session
  // already filed with knowledge add: filedThisSession, worked out before
  // done's write.
  filed?: Record<string, number>;
}

const KNOWLEDGE_LINE = /^knowledge:\s*([\w .-]+?)\s*:\s*(.+)$/i;

export interface Learned {
  text: string;
  topic: string | null;
}

// A learned line written `knowledge:<topic>: <text>` also goes to Knowledge.
export function parseLearned(line: string): Learned {
  const m = line.match(KNOWLEDGE_LINE);
  return m
    ? { text: m[2].trim(), topic: m[1].trim() }
    : { text: line, topic: null };
}

function outcomeOf(v: string | undefined): DigestOutcome {
  const known = Object.values(DigestOutcome) as string[];
  return v && known.includes(v) ? (v as DigestOutcome) : DigestOutcome.ready;
}

// The links a session leaves: the task's PR and branch, and the docs
// linked to the task since the session started.
export function sessionLinks(
  store: Store,
  task: TaskRow,
  session: SessionRow | null,
): DigestLinks {
  const links: DigestLinks = {};
  const pr = taskPr(store, task);
  if (pr) {
    links.pr = pr.url;
  }
  if (task.branch) {
    links.branch = task.branch;
  }
  const since = session?.started_at ?? "";
  const prKey = pr ? subjectKey(pr.url) : null;
  const docs = store
    .linksForTask(task.id)
    .filter((l) => l.created_at >= since && l.subject_key !== prKey)
    .map((l) => ({ url: l.url, title: l.title }));
  if (docs.length) {
    links.docs = docs;
  }
  return links;
}

// The learned lines that restate an entry the agent filed with knowledge
// add in this session (agents were told to do both): by text, the entry.
export async function filedThisSession(
  store: Store,
  seams: Pick<Seams, "embedder">,
  task: TaskRow,
  session: SessionRow | null,
  learned: string[],
): Promise<Record<string, number>> {
  const asks = learned.map(parseLearned).filter((l) => l.topic);
  if (asks.length === 0) {
    return {};
  }
  const author = `agent ${taskRef(task.id)}`;
  const since = session?.started_at ?? "";
  const filed = store
    .listKnowledge()
    .filter((e) => e.author === author && e.created_at >= since);
  if (filed.length === 0) {
    return {};
  }
  const e = await seams.embedder({}).catch(() => null);
  const out: Record<string, number> = {};
  for (const l of asks) {
    const id = await sameAsFiled({ topic: l.topic!, text: l.text }, filed, e);
    if (id !== null) {
      out[l.text] = id;
    }
  }
  return out;
}

// Knowledge entries for the learned lines that ask for one: the line keeps
// its text and the entry's id, so nothing is written twice. A line that
// restates an entry this session already filed points at that one.
function knowledgeFrom(
  store: Store,
  task: TaskRow,
  learned: string[],
  filed: Record<string, number> = {},
): { lines: string[]; ids: number[] } {
  const ref = taskRef(task.id);
  const ids: number[] = [];
  const out = learned.map((line) => {
    const l = parseLearned(line);
    if (!l.topic) {
      return l.text;
    }
    const same = filed[l.text];
    if (same !== undefined && store.getKnowledge(same)?.retired_at === null) {
      ids.push(same);
      return `(Knowledge #${same}) ${l.text}`;
    }
    const title = l.text.length > 80 ? `${l.text.slice(0, 79)}…` : l.text;
    const row = store.addKnowledge(
      l.topic,
      title,
      `${l.text}\n\nFrom ${ref} (${task.title}).`,
      `agent ${ref}`,
    );
    ids.push(row.id);
    return `(Knowledge #${row.id}) ${l.text}`;
  });
  return { lines: out, ids };
}

// How far the transcript had got at done, so a watcher on a later run of
// the same session reads only what came after.
export function transcriptSize(session: SessionRow | null): number | null {
  if (!session?.transcript_path) {
    return null;
  }
  try {
    return statSync(session.transcript_path).size;
  } catch {
    return null;
  }
}

// The agent's own digest, at done. Null when neither the journal nor the
// story wants one for this task.
export function digestFromDone(
  store: Store,
  config: RikerConfig,
  task: TaskRow,
  session: SessionRow | null,
  args: DigestArgs,
): DigestRow | null {
  if (!digestWanted(store, config, task)) {
    return null;
  }
  const clean = (v: string | string[] | undefined) => toLines(v).map(redact);
  const did = clean(args.did);
  const knowledge = knowledgeFrom(store, task, clean(args.learned), args.filed);
  return store.addDigest({
    task_id: task.id,
    session_id: session?.id ?? null,
    by: DigestBy.agent,
    outcome: outcomeOf(args.outcome),
    goals: clean(args.goal).join("\n"),
    did: (did.length ? did : [redact(args.summary)]).join("\n"),
    decisions: clean(args.decision).join("\n"),
    learned: knowledge.lines.join("\n"),
    next: clean(args.next).join("\n"),
    blocked: clean(args.blocked).join("\n"),
    questions: clean(args.question).join("\n"),
    links: JSON.stringify(sessionLinks(store, task, session)),
    knowledge: JSON.stringify(knowledge.ids),
    covers_to: transcriptSize(session),
  });
}

export function digestLinks(d: DigestRow): DigestLinks {
  try {
    return JSON.parse(d.links) as DigestLinks;
  } catch {
    return {};
  }
}
