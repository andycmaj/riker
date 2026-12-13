// A project's plan (docs/plans-design.md): one Markdown file beside its
// journal, the project's course. A project with a plan that is not empty is
// plan-driven; one without is a bucket of tasks. A checklist line is a step,
// and its Markdown links are its work: `task:N` for a Riker task, or a URL
// outside Riker (a PR, a page). A step's state is read from its work when
// shown, never written back: the checkbox is the writer's word.
//
// The file is the plan. `plan_versions` keeps each text it held, so a write
// names the version it was drafted from, and one drafted from an older
// version goes to the owner to reconcile instead of landing. Every version,
// a revert's too, sets the project's `plans` edges to what that text links
// (`addVersion`); the journal writes a line for each from the rows
// (core/journal.ts).
//
// A project's brief (written before it had a plan) goes into the plan's
// opening on the plan's next write, and the brief is cleared: the opening
// says what the project is for.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { projectDir } from "./journal";
import { mergeText } from "./proposals";
import * as store from "./store";
import { subjectKey, taskNode } from "./subjects";
import {
  Kind,
  TaskStatus,
  type PlanVersionRow,
  type ProjectRow,
  type TaskRow,
} from "./types";

export interface PlanStep {
  // 1-based, in the file.
  line: number;
  text: string;
  checked: boolean;
  addresses: string[];
  // The headings it sits under, outermost first (no `#` title).
  section: string[];
}

export interface PlanSection {
  path: string[];
  level: number;
  // 1-based, the heading's line, and the last line before the next heading
  // at its level or above.
  start: number;
  end: number;
}

export interface Plan {
  text: string;
  title: string | null;
  // What the project is for: the text before the first section.
  opening: string;
  sections: PlanSection[];
  steps: PlanStep[];
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const STEP = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/;
const LINK = /\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const FENCE = /^\s*(```|~~~)/;
const TASK_ADDRESS = /^task:(\d+)$/;

export function parsePlan(text: string): Plan {
  const lines = text.split("\n");
  const sections: PlanSection[] = [];
  const steps: PlanStep[] = [];
  const stack: { level: number; title: string }[] = [];
  const opening: string[] = [];
  let title: string | null = null;
  let fenced = false;
  lines.forEach((raw, i) => {
    const line = i + 1;
    if (FENCE.test(raw)) {
      fenced = !fenced;
    }
    const heading = fenced ? null : raw.match(HEADING);
    if (heading && heading[1].length === 1 && !sections.length) {
      title ??= heading[2];
      return;
    }
    if (heading) {
      const level = heading[1].length;
      while (stack.length && stack[stack.length - 1].level >= level) {
        stack.pop();
      }
      stack.push({ level, title: heading[2] });
      for (const s of sections) {
        if (s.end === 0 && s.level >= level) {
          s.end = line - 1;
        }
      }
      sections.push({
        path: stack.map((h) => h.title),
        level,
        start: line,
        end: 0,
      });
      return;
    }
    if (!sections.length) {
      opening.push(raw);
    }
    const step = fenced ? null : raw.match(STEP);
    if (step) {
      steps.push({
        line,
        text: step[2].replace(LINK, "").replace(/\s+/g, " ").trim(),
        checked: step[1] !== " ",
        addresses: [...step[2].matchAll(LINK)].map((m) => m[1]),
        section: stack.map((h) => h.title),
      });
    }
  });
  for (const s of sections) {
    if (s.end === 0) {
      s.end = lines.length;
    }
  }
  return { text, title, opening: opening.join("\n").trim(), sections, steps };
}

// ── the file and its versions ───────────────────────────────────────────

export function planFile(project: ProjectRow): string {
  return join(projectDir(project), "plan.md");
}

export function readPlan(project: ProjectRow): string {
  const file = planFile(project);
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

export function hasPlan(project: ProjectRow): boolean {
  return readPlan(project).trim() !== "";
}

// What the project is for, as its plan says it; empty for a bucket.
export function planOpening(project: ProjectRow): string {
  const text = readPlan(project);
  return text.trim() ? parsePlan(text).opening : "";
}

// The plan with a brief laid into its opening, after the writer's own
// opening and before the first section, unless the opening already says it.
export function withBrief(text: string, brief: string): string {
  const said = brief.trim();
  const plan = parsePlan(text);
  if (!said || plan.opening.includes(said)) {
    return text;
  }
  const lines = text.trimEnd().split("\n");
  const at = plan.sections.length ? plan.sections[0].start - 1 : lines.length;
  const head = lines.slice(0, at).join("\n").trimEnd();
  const rest = lines.slice(at).join("\n").trim();
  return [head, said, rest].filter(Boolean).join("\n\n") + "\n";
}

// What the owner's editor opens on: the plan, or for a bucket with a brief,
// a first plan whose opening is that brief.
export function planSeed(project: ProjectRow): string {
  const text = readPlan(project);
  if (text.trim() || !project.brief.trim()) {
    return text;
  }
  return withBrief(`# ${project.name}\n`, project.brief);
}

// The version the file holds now. A file changed outside Riker since its
// last version becomes a version of its own, by the owner.
export function currentPlan(project: ProjectRow): {
  text: string;
  version: number;
} {
  const text = readPlan(project);
  const last = store.latestPlanVersion(project.id);
  if (last && last.text === text) {
    return { text, version: last.n };
  }
  if (!last && !text.trim()) {
    return { text, version: 0 };
  }
  return { text, version: addVersion(project, text, "you").n };
}

// The one way a version is kept: its row, and the project's edges to what
// it links.
function addVersion(
  project: ProjectRow,
  text: string,
  by: string,
  reverts: number | null = null,
): PlanVersionRow {
  const version = store.addPlanVersion(project.id, text, by, reverts);
  store.setPlanEdges(
    project.id,
    parsePlan(text).steps.flatMap((s) => s.addresses),
    by,
  );
  return version;
}

function writeFile(project: ProjectRow, text: string): void {
  const file = planFile(project);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

export type PlanWrite =
  | { ok: true; version: PlanVersionRow }
  | { ok: false; task: TaskRow; version: number };

// Writes a whole new plan drafted from version `base`. One drafted from an
// older version does not land: a task in the project carries it to the
// owner, with what merging it over the plan as it is now would give.
export function writePlan(
  project: ProjectRow,
  text: string,
  by: string,
  base: number,
): PlanWrite {
  const now = currentPlan(project);
  if (base !== now.version) {
    return {
      ok: false,
      task: reconcileTask(project, text.trimEnd() + "\n", by, base, now),
      version: now.version,
    };
  }
  const next = withBrief(text, project.brief).trimEnd() + "\n";
  const last = store.latestPlanVersion(project.id);
  return store.batch((): PlanWrite => {
    if (project.brief) {
      store.updateProject(project.id, { brief: "" });
    }
    // The same text again is no new version.
    if (last && next === now.text) {
      return { ok: true, version: last };
    }
    writeFile(project, next);
    return { ok: true, version: addVersion(project, next, by) };
  });
}

export type PlanRevert =
  | { ok: true; version: PlanVersionRow }
  | { ok: false; why: string };

// Puts version `n` back as a new version: history only grows, so a revert
// is undone by another. An edit made outside Riker since the last version
// is kept as a version of its own first (currentPlan).
export function revertPlan(
  project: ProjectRow,
  n: number,
  by: string,
): PlanRevert {
  const old = store.planVersion(project.id, n);
  if (!old) {
    const last = store.latestPlanVersion(project.id)?.n ?? 0;
    return {
      ok: false,
      why: last
        ? `${project.name}'s plan has versions 1 to ${last}, not ${n}`
        : `${project.name} has no plan to put back`,
    };
  }
  const now = currentPlan(project);
  if (now.text === old.text) {
    return {
      ok: false,
      why:
        now.version === n
          ? `${project.name}'s plan is at version ${n} already`
          : `${project.name}'s plan (version ${now.version}) already says what version ${n} did`,
    };
  }
  writeFile(project, old.text);
  return { ok: true, version: addVersion(project, old.text, by, n) };
}

function reconcileTask(
  project: ProjectRow,
  text: string,
  by: string,
  base: number,
  now: { text: string; version: number },
): TaskRow {
  const dir = join(projectDir(project), "plan-drafts");
  mkdirSync(dir, { recursive: true });
  const stem = `v${base}-to-v${now.version}-${Date.now()}`;
  const draft = join(dir, `${stem}.md`);
  writeFileSync(draft, text);
  const from = store.planVersion(project.id, base)?.text ?? "";
  const merged = mergeText(now.text, from, text);
  const mergedFile = merged === null ? null : join(dir, `${stem}-merged.md`);
  if (mergedFile && merged !== null) {
    writeFileSync(mergedFile, merged);
  }
  return store.createTask({
    title: `Reconcile ${project.name}'s plan: ${by}'s rewrite crossed an edit`,
    kind: Kind.task,
    channel: "owner",
    projectId: project.id,
    summary: [
      `${by} rewrote ${project.name}'s plan from version ${base}, but it is at version ${now.version} now, so the rewrite did not land.`,
      `The plan: ${planFile(project)}\nThe rewrite: ${draft}`,
      mergedFile
        ? `Its changes laid over the plan as it is now merge cleanly: ${mergedFile}. Copy it in on the project's Plan tab (p,E edits the plan), or ask the manager to write it.`
        : "Its changes and the edit since touch the same lines: read both and keep what stands (p,E edits the plan).",
      "Close this task once the plan says what it should.",
    ].join("\n\n"),
  });
}

// ── reading it against the work ─────────────────────────────────────────

export function taskOfAddress(address: string): TaskRow | null {
  const m = address.match(TASK_ADDRESS);
  if (m) {
    return store.getTask(Number(m[1]));
  }
  const key = subjectKey(address);
  return key ? store.openTaskWith(key) : null;
}

const finished = (t: TaskRow) =>
  t.status === TaskStatus.done || Boolean(t.merged_at);

export function taskState(t: TaskRow): string {
  if (t.merged_at && t.status !== TaskStatus.done) {
    return "merged";
  }
  if (t.status !== TaskStatus.open) {
    return t.status;
  }
  return t.agent_state === "none" ? "open" : `open, agent ${t.agent_state}`;
}

export interface StepWork {
  step: PlanStep;
  tasks: TaskRow[];
  // `task:N` addresses that name no task Riker has.
  loose: string[];
  // URLs outside Riker that no task holds (a page, someone else's PR).
  outside: string[];
  done: boolean;
}

export function stepWork(step: PlanStep): StepWork {
  const tasks: TaskRow[] = [];
  const loose: string[] = [];
  const outside: string[] = [];
  for (const a of step.addresses) {
    const t = taskOfAddress(a);
    if (t) {
      if (!tasks.some((x) => x.id === t.id)) {
        tasks.push(t);
      }
    } else if (TASK_ADDRESS.test(a)) {
      loose.push(a);
    } else {
      outside.push(a);
    }
  }
  const live = tasks.filter((t) => t.status !== TaskStatus.dropped);
  return {
    step,
    tasks,
    loose,
    outside,
    done: live.length ? live.every(finished) : step.checked,
  };
}

export interface PlanReading {
  plan: Plan;
  work: StepWork[];
  done: number;
  // Open tasks in the project that no step links.
  unplanned: TaskRow[];
  // Where the plan and its work disagree, in words.
  disagree: string[];
}

export function readAgainstWork(
  project: ProjectRow,
  text: string,
): PlanReading {
  const plan = parsePlan(text);
  const work = plan.steps.map(stepWork);
  const linked = new Set(work.flatMap((w) => w.tasks.map((t) => t.id)));
  const unplanned = store
    .tasksForProject(project.id)
    .filter((t) => t.status === TaskStatus.open && !linked.has(t.id));
  const disagree: string[] = [];
  for (const w of work) {
    const at = `line ${w.step.line} "${w.step.text}"`;
    for (const a of w.loose) {
      disagree.push(`${at} links ${a}: no such task`);
    }
    const live = w.tasks.filter((t) => t.status !== TaskStatus.dropped);
    if (!live.length) {
      continue;
    }
    if (w.step.checked && !w.done) {
      disagree.push(
        `${at} is ticked, but ${live
          .filter((t) => !finished(t))
          .map((t) => store.taskRef(t.id))
          .join(", ")} is not done`,
      );
    } else if (!w.step.checked && w.done) {
      disagree.push(`${at} is not ticked, but its work is done`);
    }
  }
  return {
    plan,
    work,
    done: work.filter((w) => w.done).length,
    unplanned,
    disagree,
  };
}

const workWords = (w: StepWork) =>
  [
    ...w.tasks.map((t) => `${store.taskRef(t.id)} ${taskState(t)}`),
    ...w.loose.map((a) => `${a} missing`),
  ].join("; ");

// The plan as the manager reads it: the text as written, then each linked
// step's work, then what needs its eye.
export function planBlock(project: ProjectRow): string {
  const now = currentPlan(project);
  if (!now.text.trim()) {
    return "\nNo plan: this project is a bucket of tasks. When it has a course of several steps, write one with move plan.";
  }
  const r = readAgainstWork(project, now.text);
  const linked = r.work.filter((w) => w.tasks.length || w.loose.length);
  return [
    `\nPlan (version ${now.version}, ${r.done}/${r.work.length} steps done; ${planFile(project)}):`,
    "````markdown",
    now.text.trimEnd(),
    "````",
    linked.length
      ? `\nWork on its steps:\n${linked.map((w) => `- line ${w.step.line} ${w.step.text}: ${workWords(w)}`).join("\n")}`
      : "",
    r.disagree.length || r.unplanned.length
      ? `\nThe plan and the work disagree:\n${[
          ...r.disagree,
          ...r.unplanned.map(
            (t) =>
              `${store.taskRef(t.id)} (${t.title}) is open and no step links it`,
          ),
        ]
          .map((l) => `- ${l}`)
          .join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function outline(plan: Plan): string {
  return plan.sections
    .map(
      (s) =>
        `${"  ".repeat(Math.max(0, s.level - 2))}- ${s.path[s.path.length - 1]}`,
    )
    .join("\n");
}

// The step that links a task: by `task:N`, or by the URL of a Subject the
// task holds, closed or not (a merged PR's task has closed by then).
export function stepFor(plan: Plan, task: TaskRow): PlanStep | undefined {
  const me = taskNode(task.id);
  let held: Set<string> | null = null;
  const holds = (address: string): boolean => {
    const key = subjectKey(address);
    if (!key) {
      return false;
    }
    held ??= new Set(store.edgesOfTask(task.id).map((e) => e.to_key));
    return held.has(key);
  };
  return plan.steps.find((s) =>
    s.addresses.some((a) => a === me || (!TASK_ADDRESS.test(a) && holds(a))),
  );
}

// The plan as a task in the project reads it: what the project is for, the
// section that links the task, the outline, and where the rest is.
export function planForTask(task: TaskRow, project: ProjectRow): string {
  const text = readPlan(project);
  if (!text.trim()) {
    return "";
  }
  const plan = parsePlan(text);
  const mine = stepFor(plan, task);
  const lines = text.split("\n");
  const section = mine
    ? [...plan.sections]
        .reverse()
        .find((s) => s.start < mine.line && mine.line <= s.end)
    : undefined;
  return [
    plan.opening ? `The project's plan opens:\n${plan.opening}` : "",
    mine
      ? `This task is the plan's step "${mine.text}"${
          section
            ? `, under ${section.path.join(" > ")}:\n${lines
                .slice(section.start - 1, section.end)
                .join("\n")
                .trim()}`
            : "."
        }`
      : "No step in the plan links this task yet.",
    plan.sections.length ? `The plan's outline:\n${outline(plan)}` : "",
    `The whole plan: ${planFile(project)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

// How far a plan-driven project is, in a few words; null for a bucket.
export function planCounts(project: ProjectRow): string | null {
  const text = readPlan(project);
  if (!text.trim()) {
    return null;
  }
  const r = readAgainstWork(project, text);
  const unplanned = r.unplanned.length
    ? `, ${r.unplanned.length} unplanned task${r.unplanned.length === 1 ? "" : "s"}`
    : "";
  return `plan ${r.done}/${r.work.length} steps done${unplanned}`;
}

// The plan's top sections, for Home: the shape of each project's course.
export function planHeadings(project: ProjectRow): string[] {
  const plan = parsePlan(readPlan(project));
  const top = Math.min(...plan.sections.map((s) => s.level));
  return plan.sections
    .filter((s) => s.level === top)
    .map((s) => s.path[s.path.length - 1]);
}

// The plan as the project's Plan tab draws it, a line per line of the
// file: the title, headings, steps with their work, and prose as written
// (a link shows its text). A fenced block is prose, headings and all.
export type PlanLine =
  | { kind: "title"; line: number; text: string }
  | { kind: "heading"; line: number; text: string; level: number }
  | { kind: "step"; line: number; work: StepWork; disagrees: boolean }
  | { kind: "prose"; line: number; text: string }
  | { kind: "blank"; line: number };

export function planLines(reading: PlanReading): PlanLine[] {
  const { plan } = reading;
  const steps = new Map(reading.work.map((w) => [w.step.line, w]));
  const headings = new Set(plan.sections.map((s) => s.start));
  const out: PlanLine[] = [];
  let fenced = false;
  plan.text
    .trimEnd()
    .split("\n")
    .forEach((raw, i) => {
      const line = i + 1;
      const fence = FENCE.test(raw);
      const prose = fenced || fence;
      if (fence) {
        fenced = !fenced;
      }
      const work = steps.get(line);
      const heading = prose ? null : raw.match(HEADING);
      if (work) {
        out.push({ kind: "step", line, work, disagrees: disagrees(work) });
      } else if (heading && headings.has(line)) {
        out.push({
          kind: "heading",
          line,
          text: heading[2],
          level: heading[1].length,
        });
      } else if (
        heading &&
        heading[1].length === 1 &&
        line < firstSection(plan)
      ) {
        out.push({ kind: "title", line, text: heading[2] });
      } else if (!raw.trim()) {
        if (out.length && out[out.length - 1].kind !== "blank") {
          out.push({ kind: "blank", line });
        }
      } else {
        out.push({
          kind: "prose",
          line,
          text: prose ? raw : raw.replace(LINK_TEXT, "$1"),
        });
      }
    });
  return out;
}

const LINK_TEXT = /\[([^\]]*)\]\([^)]*\)/g;

const firstSection = (plan: Plan) =>
  plan.sections[0]?.start ?? Number.POSITIVE_INFINITY;

// The checkbox says one thing and the work another (readAgainstWork words
// the same for the manager).
function disagrees(w: StepWork): boolean {
  const live = w.tasks.some((t) => t.status !== TaskStatus.dropped);
  return live && w.step.checked !== w.done;
}

// A project's plan read against its work; null for a bucket.
export function projectPlan(projectId: number): PlanReading | null {
  const project = store.getProject(projectId);
  const text = project ? readPlan(project) : "";
  return project && text.trim() ? readAgainstWork(project, text) : null;
}
