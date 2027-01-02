// A project's plan (docs/plans-design.md): one Markdown file beside its
// journal, the project's course. A project with a plan that is not empty is
// plan-driven; one without is a bucket of tasks.
//
// The file holds whatever the owner and the manager write (the opening,
// notes, links to the design) and one Steps section between
// `<!-- riker:steps -->` and `<!-- /riker:steps -->`: the only place steps
// are read. Headings inside it are the steps' sections. A checklist line
// there is a step, and its Markdown links are its work: a made step's title
// links its brief, `steps/N.md` (task N; `task:N` reads the same), and any
// other link is a URL outside Riker (a PR, a page). A step's state is read
// from its work when shown, never written back: the checkbox is the
// writer's word.
//
// A made step's brief is its own file under the project's `steps/`, the
// task's brief and the step's source of truth, with no history. A step not
// made yet, or whose work is only outside Riker, keeps its description as
// an indented body under its line; a made one's body is its Outcome.
//
// The file is the plan. `plan_versions` keeps each text it held, so a write
// names the version it was drafted from, and one drafted from an older
// version goes to the owner to reconcile instead of landing. Every version,
// a revert's too, sets the project's `plans` edges to what that text links
// (`addVersion`); the journal writes a line for each from the rows
// (core/journal.ts).
//
// A step line marked `<!-- riker:hold -->` never starts by itself: a
// project that starts its next ready step (core/auto-start.ts) waits there
// for the owner. The owner and the manager may add one; only the owner
// lifts one, so a manager's write that drops a hold does not land.
//
// A project's brief (written before it had a plan) goes into the plan's
// opening on the plan's next write, and the brief is cleared: the opening
// says what the project is for.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { projectDir } from "./journal";
import { mergeText } from "./proposals";
import { type Store, taskRef } from "./store";
import { subjectKey, taskNode } from "./subjects";
import {
  Kind,
  TaskStatus,
  type PlanVersionRow,
  type ProjectRow,
  type TaskRow,
} from "./types";

export const STEPS_OPEN = "<!-- riker:steps -->";
export const STEPS_CLOSE = "<!-- /riker:steps -->";

export interface PlanStep {
  // 1-based, in the file: its line, and the last line of its body.
  line: number;
  end: number;
  text: string;
  checked: boolean;
  // `steps/N.md` reads as `task:N`.
  addresses: string[];
  // The headings inside the Steps section it sits under, outermost first.
  section: string[];
  // The task whose brief file its title links; null for a step not made.
  task: number | null;
  // Its indented body, dedented: a description, or a made step's Outcome.
  body: string;
  // The bullet's own indent, in characters.
  indent: number;
  // Marked `<!-- riker:hold -->`: it waits for the owner's start.
  hold: boolean;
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
  // What the project is for: the text before the first section or the
  // Steps section.
  opening: string;
  sections: PlanSection[];
  steps: PlanStep[];
  // The Steps section's marker lines (1-based); null when it has none. A
  // section left open runs to the end of the file.
  stepsAt: { open: number; close: number } | null;
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const STEP = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
const LINK = /\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const FENCE = /^\s*(```|~~~)/;
const TASK_ADDRESS = /^task:(\d+)$/;
const STEP_FILE = /^(?:\.\/)?steps\/(\d+)\.md$/;
export const HOLD = "<!-- riker:hold -->";
const HOLD_MARK = /<!--\s*riker:hold\s*-->/g;

// A link's address as the plan means it: a step file is its task.
function address(raw: string): string {
  const file = raw.match(STEP_FILE);
  return file ? taskNode(Number(file[1])) : raw;
}

const indentOf = (raw: string) => raw.length - raw.trimStart().length;

function dedent(lines: string[]): string {
  const at = Math.min(
    ...lines.filter((l) => l.trim()).map(indentOf),
    Number.POSITIVE_INFINITY,
  );
  const cut = Number.isFinite(at) ? at : 0;
  return lines
    .map((l) => l.slice(Math.min(cut, indentOf(l))))
    .join("\n")
    .trim();
}

const isMarker = (raw: string, marker: string) => raw.trim() === marker;

export function parsePlan(text: string): Plan {
  const lines = text.split("\n");
  const sections: PlanSection[] = [];
  const steps: PlanStep[] = [];
  const stack: { level: number; title: string; line: number }[] = [];
  const opening: string[] = [];
  const bodies = new Map<PlanStep, string[]>();
  let title: string | null = null;
  let fenced = false;
  let stepsAt: { open: number; close: number } | null = null;
  let inSteps = false;
  let openingDone = false;
  let current: PlanStep | null = null;
  lines.forEach((raw, i) => {
    const line = i + 1;
    if (!fenced && !stepsAt && isMarker(raw, STEPS_OPEN)) {
      stepsAt = { open: line, close: lines.length + 1 };
      inSteps = true;
      openingDone = true;
      current = null;
      return;
    }
    if (!fenced && inSteps && isMarker(raw, STEPS_CLOSE)) {
      stepsAt!.close = line;
      inSteps = false;
      current = null;
      return;
    }
    const fence = FENCE.test(raw);
    const heading = fenced || fence ? null : raw.match(HEADING);
    const step = !inSteps || fenced || fence ? null : raw.match(STEP);
    if (fence) {
      fenced = !fenced;
    }
    if (current && !heading && !step) {
      const mine: PlanStep = current;
      if (!raw.trim() || indentOf(raw) > mine.indent) {
        bodies.get(mine)!.push(raw);
        return;
      }
      current = null;
    }
    current = null;
    if (heading && heading[1].length === 1 && !sections.length) {
      title ??= heading[2];
      return;
    }
    if (heading) {
      openingDone = true;
      const level = heading[1].length;
      while (stack.length && stack[stack.length - 1].level >= level) {
        stack.pop();
      }
      stack.push({ level, title: heading[2], line });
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
    if (!openingDone) {
      opening.push(raw);
    }
    if (step) {
      const said = step[3].replace(HOLD_MARK, " ");
      const links = [...said.matchAll(LINK)];
      const file = links.find((m) => STEP_FILE.test(m[2]));
      const made: PlanStep = {
        line,
        end: line,
        text: said
          .replace(LINK, (whole, words: string, to: string) =>
            STEP_FILE.test(to) ? words : "",
          )
          .replace(/\s+/g, " ")
          .trim(),
        checked: step[2] !== " ",
        addresses: links.map((m) => address(m[2])),
        section: stack
          .filter((h) => stepsAt && h.line > stepsAt.open)
          .map((h) => h.title),
        task: file ? Number(file[2].match(STEP_FILE)![1]) : null,
        body: "",
        indent: step[1].length,
        hold: step[3] !== said,
      };
      steps.push(made);
      bodies.set(made, []);
      current = made;
    }
  });
  for (const s of sections) {
    if (s.end === 0) {
      s.end = lines.length;
    }
  }
  for (const [step, body] of bodies) {
    while (body.length && !body[body.length - 1].trim()) {
      body.pop();
    }
    step.end = step.line + body.length;
    step.body = dedent(body);
  }
  return {
    text,
    title,
    opening: opening.join("\n").trim(),
    sections,
    steps,
    stepsAt,
  };
}

// The Steps section's text between its markers, trimmed; null when the
// plan has none.
export function stepsSection(text: string): string | null {
  const at = parsePlan(text).stepsAt;
  if (!at) {
    return null;
  }
  return text
    .split("\n")
    .slice(at.open, at.close - 1)
    .join("\n")
    .trim();
}

// `text` with its Steps section's lines replaced by `section`; the rest of
// the file as written. A plan with no Steps section gets one at its end.
export function spliceSteps(text: string, section: string): string {
  const lines = text.trimEnd().split("\n");
  const at = parsePlan(text).stepsAt;
  const fenced = [STEPS_OPEN, "", section.trim(), "", STEPS_CLOSE];
  if (!at) {
    return [...lines, "", ...fenced].join("\n").trim() + "\n";
  }
  return (
    [
      ...lines.slice(0, at.open - 1),
      ...fenced,
      ...lines.slice(Math.min(at.close, lines.length)),
    ].join("\n") + "\n"
  );
}

// A plan with no Steps section, its checklist fenced into one: from the
// heading over its first checklist line (that line, when only the title is
// above it) to the end of the last one's body, so the sections around it
// stay prose. Null when it has a Steps section or no checklist line.
export function fenceSteps(text: string): string | null {
  if (parsePlan(text).stepsAt) {
    return null;
  }
  const lines = text.split("\n");
  let fenced = false;
  let titled = false;
  let heading: number | null = null;
  let open: number | null = null;
  let last = -1;
  lines.forEach((raw, i) => {
    if (FENCE.test(raw)) {
      fenced = !fenced;
      return;
    }
    if (fenced) {
      return;
    }
    const h = raw.match(HEADING);
    if (h) {
      if (h[1].length === 1 && !titled && heading === null) {
        titled = true;
      } else {
        heading = i;
      }
      return;
    }
    if (STEP.test(raw)) {
      open ??= heading ?? i;
      last = i;
    }
  });
  if (open === null) {
    return null;
  }
  const indent = indentOf(lines[last]);
  let end = last;
  for (let j = last + 1; j < lines.length; j++) {
    const raw = lines[j];
    if (raw.trim() && (indentOf(raw) <= indent || HEADING.test(raw))) {
      break;
    }
    if (raw.trim()) {
      end = j;
    }
  }
  const head = lines.slice(0, open).join("\n").trimEnd();
  const steps = lines
    .slice(open, end + 1)
    .join("\n")
    .replace(/^\n+/, "")
    .trimEnd();
  const tail = lines
    .slice(end + 1)
    .join("\n")
    .trim();
  return (
    [head, STEPS_OPEN, steps, STEPS_CLOSE, tail].filter(Boolean).join("\n\n") +
    "\n"
  );
}

// What a manager's draft says the Steps section is: the text between its
// markers when it has them, else all of it.
export function draftedSteps(text: string): string {
  const clean = stripBriefs(text);
  return stepsSection(clean) ?? clean.trim();
}

// ── the file and its versions ───────────────────────────────────────────

export function planFile(store: Store, project: ProjectRow): string {
  return join(projectDir(store, project), "plan.md");
}

export function readPlan(store: Store, project: ProjectRow): string {
  const file = planFile(store, project);
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

export function hasPlan(store: Store, project: ProjectRow): boolean {
  return readPlan(store, project).trim() !== "";
}

// What the project is for, as its plan says it; empty for a bucket.
export function planOpening(store: Store, project: ProjectRow): string {
  const text = readPlan(store, project);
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
  const at =
    Math.min(
      plan.sections[0]?.start ?? Number.POSITIVE_INFINITY,
      plan.stepsAt?.open ?? Number.POSITIVE_INFINITY,
      lines.length + 1,
    ) - 1;
  const head = lines.slice(0, at).join("\n").trimEnd();
  const rest = lines.slice(at).join("\n").trim();
  return [head, said, rest].filter(Boolean).join("\n\n") + "\n";
}

// What the owner's editor opens on: the plan, or for a bucket a first plan,
// its opening the bucket's brief if it has one, and an empty Steps section
// for its steps.
export function planSeed(store: Store, project: ProjectRow): string {
  const text = readPlan(store, project);
  if (text.trim()) {
    return text;
  }
  const empty = `# ${project.name}\n\n${STEPS_OPEN}\n\n${STEPS_CLOSE}\n`;
  return withBrief(empty, project.brief);
}

// The version the file holds now. A file changed outside Riker since its
// last version becomes a version of its own, by the owner.
export function currentPlan(
  store: Store,
  project: ProjectRow,
): {
  text: string;
  version: number;
} {
  const text = readPlan(store, project);
  const last = store.latestPlanVersion(project.id);
  if (last && last.text === text) {
    return { text, version: last.n };
  }
  if (!last && !text.trim()) {
    return { text, version: 0 };
  }
  return { text, version: addVersion(store, project, text, "you").n };
}

// The one way a version is kept: its row, and the project's edges to what
// it links.
function addVersion(
  store: Store,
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

function writeFile(store: Store, project: ProjectRow, text: string): void {
  const file = planFile(store, project);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

export type PlanWrite =
  | { ok: true; version: PlanVersionRow }
  | { ok: false; task: TaskRow; version: number }
  | { ok: false; why: string };

// Writes a whole new plan drafted from version `base`. One drafted from an
// older version does not land: a task in the project carries it to the
// owner, with what merging it over the plan as it is now would give.
export function writePlan(
  store: Store,
  project: ProjectRow,
  text: string,
  by: string,
  base: number,
): PlanWrite {
  const now = currentPlan(store, project);
  const mine = stripBriefs(text).trimEnd() + "\n";
  if (base !== now.version) {
    return {
      ok: false,
      task: reconcileTask(store, project, mine, by, base, now),
      version: now.version,
    };
  }
  return land(store, project, mine, by, now);
}

// Writes the Steps section drafted from version `base` into the plan as it
// is now: the rest of the file is the owner's and the manager's prose, and
// an edit to it since `base` never crosses this write. Only a Steps
// section changed since `base` sends the draft to the owner to reconcile.
export function writeSteps(
  store: Store,
  project: ProjectRow,
  text: string,
  by: string,
  base: number,
): PlanWrite {
  const now = currentPlan(store, project);
  const steps = stepsSection(now.text);
  if (steps === null) {
    return {
      ok: false,
      why: `${project.name}'s plan has no Steps section yet: write the whole plan with --whole, its steps between ${STEPS_OPEN} and ${STEPS_CLOSE}`,
    };
  }
  const section = draftedSteps(text);
  if (base === now.version) {
    return land(store, project, spliceSteps(now.text, section), by, now);
  }
  const from = store.planVersion(project.id, base)?.text ?? null;
  if (from === null || stepsSection(from) !== steps) {
    return {
      ok: false,
      task: reconcileTask(
        store,
        project,
        spliceSteps(from ?? now.text, section),
        by,
        base,
        now,
      ),
      version: now.version,
    };
  }
  return land(store, project, spliceSteps(now.text, section), by, now);
}

// A held step's name: its task once made, else its words.
const stepKey = (s: PlanStep) =>
  s.task !== null ? `task:${s.task}` : said(s.text);

// The steps held in `before` that `after` no longer holds (or has dropped),
// by their text in `before`.
export function droppedHolds(before: string, after: string): string[] {
  // A step linked to its task since keeps its words, so a hold on the
  // unlinked step is still there.
  const kept = new Set(
    parsePlan(after)
      .steps.filter((s) => s.hold)
      .flatMap((s) => [stepKey(s), said(s.text)]),
  );
  return parsePlan(before)
    .steps.filter((s) => s.hold && !kept.has(stepKey(s)))
    .map((s) => s.text);
}

// A hold is the owner's to lift: anyone else's write that drops one.
function liftsHold(by: string, before: string, after: string): string | null {
  if (!by.startsWith("manager ")) {
    return null;
  }
  const dropped = droppedHolds(before, after);
  return dropped.length
    ? `a hold is the owner's to lift: keep ${HOLD} on ${dropped.map((t) => `"${t}"`).join(", ")}`
    : null;
}

function land(
  store: Store,
  project: ProjectRow,
  text: string,
  by: string,
  now: { text: string; version: number },
): PlanWrite {
  const next = withBrief(text, project.brief).trimEnd() + "\n";
  const lifted = liftsHold(by, now.text, next);
  if (lifted) {
    return { ok: false, why: lifted };
  }
  const last = store.latestPlanVersion(project.id);
  return store.batch((): PlanWrite => {
    if (project.brief) {
      store.updateProject(project.id, { brief: "" });
    }
    // The same text again is no new version.
    if (last && next === now.text) {
      return { ok: true, version: last };
    }
    writeFile(store, project, next);
    return { ok: true, version: addVersion(store, project, next, by) };
  });
}

export type PlanRevert =
  | { ok: true; version: PlanVersionRow }
  | { ok: false; why: string };

// Puts version `n` back as a new version: history only grows, so a revert
// is undone by another. An edit made outside Riker since the last version
// is kept as a version of its own first (currentPlan).
export function revertPlan(
  store: Store,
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
  const now = currentPlan(store, project);
  const lifted = liftsHold(by, now.text, old.text);
  if (lifted) {
    return { ok: false, why: lifted };
  }
  if (now.text === old.text) {
    return {
      ok: false,
      why:
        now.version === n
          ? `${project.name}'s plan is at version ${n} already`
          : `${project.name}'s plan (version ${now.version}) already says what version ${n} did`,
    };
  }
  writeFile(store, project, old.text);
  return { ok: true, version: addVersion(store, project, old.text, by, n) };
}

function reconcileTask(
  store: Store,
  project: ProjectRow,
  text: string,
  by: string,
  base: number,
  now: { text: string; version: number },
): TaskRow {
  const dir = join(projectDir(store, project), "plan-drafts");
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
      `The plan: ${planFile(store, project)}\nThe rewrite: ${draft}`,
      mergedFile
        ? `Its changes laid over the plan as it is now merge cleanly: ${mergedFile}. Copy it in on the project's Plan tab (p,E edits the plan), or ask the manager to write it.`
        : "Its changes and the edit since touch the same lines: read both and keep what stands (p,E edits the plan).",
      "Close this task once the plan says what it should.",
    ].join("\n\n"),
  });
}

// ── step files ──────────────────────────────────────────────────────────
//
// A made step's brief: `steps/N.md` beside the plan, task N's brief and the
// step's source of truth. The file as it stands is the record: no
// versions, the last write wins, and it stays after its work is done and
// after its step leaves the plan.

export function stepsDir(store: Store, project: ProjectRow): string {
  return join(projectDir(store, project), "steps");
}

export function stepFile(
  store: Store,
  project: ProjectRow,
  taskId: number,
): string {
  return join(stepsDir(store, project), `${taskId}.md`);
}

function readFile(file: string): string | null {
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

// A task's step brief, when it has one: a task in a project whose steps/
// holds its file.
export function stepBrief(
  store: Store,
  task: TaskRow,
): { file: string; text: string } | null {
  const project = task.project_id ? store.getProject(task.project_id) : null;
  if (!project) {
    return null;
  }
  const file = stepFile(store, project, task.id);
  const text = readFile(file);
  return text === null ? null : { file, text: text.trim() };
}

// What a task's agent works from: its step's file, else its summary.
export function taskBrief(store: Store, task: TaskRow): string {
  return stepBrief(store, task)?.text ?? task.summary;
}

export function writeStepFile(
  store: Store,
  project: ProjectRow,
  taskId: number,
  text: string,
): string {
  const file = stepFile(store, project, taskId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text.trim() + "\n");
  return file;
}

const said = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

// The step in the Steps section that `words` names: its text, or the one
// step it begins.
export function findStep(
  plan: Plan,
  words: string,
): { ok: true; step: PlanStep } | { ok: false; why: string } {
  const want = said(words);
  const exact = plan.steps.filter((s) => said(s.text) === want);
  const begun = exact.length
    ? exact
    : plan.steps.filter((s) => want && said(s.text).startsWith(want));
  if (begun.length === 1) {
    return { ok: true, step: begun[0] };
  }
  const steps = plan.steps.map((s) => `"${s.text}"`).join(", ");
  return {
    ok: false,
    why: begun.length
      ? `"${words}" begins ${begun.length} steps: give the whole text`
      : `no step "${words}" in the plan's Steps section${steps ? `. Its steps: ${steps}` : ""}`,
  };
}

// Where a step's brief came from when it was linked: the brief given, the
// step's body (moved out of the plan), the task's summary, or its title;
// or a file it had already.
export type StepBriefFrom = "brief" | "body" | "summary" | "title" | "kept";

export type StepLink =
  | { ok: true; file: string; from: StepBriefFrom; version: PlanVersionRow }
  | { ok: false; why: string };

// Links `task` into the step `words` names: the step's title links its
// brief file, written once (`brief`, else the step's body, else the task's
// summary), and a body moved into the file leaves the plan. A step that
// links the task as `task:N` is linked the same way. A write by `by` on the
// plan as it is now.
export function linkStep(
  store: Store,
  project: ProjectRow,
  task: TaskRow,
  words: string,
  by: string,
  brief?: string,
): StepLink {
  const now = currentPlan(store, project);
  const plan = parsePlan(now.text);
  if (!plan.stepsAt) {
    return {
      ok: false,
      why: `${project.name}'s plan has no Steps section: fence its steps between ${STEPS_OPEN} and ${STEPS_CLOSE} first (plan --whole)`,
    };
  }
  const found = findStep(plan, words);
  if (!found.ok) {
    return found;
  }
  const { step } = found;
  const me = taskNode(task.id);
  const others = step.addresses
    .filter((a) => a !== me && TASK_ADDRESS.test(a))
    .map((a) => store.getTask(Number(a.slice("task:".length))))
    .filter((t): t is TaskRow => t !== null);
  if (others.length) {
    return {
      ok: false,
      why: `the step "${step.text}" is ${others.map((t) => taskRef(t.id)).join(", ")}'s: a step's brief is one task's`,
    };
  }
  const file = stepFile(store, project, task.id);
  const had = readFile(file);
  const from: StepBriefFrom =
    had !== null
      ? "kept"
      : brief?.trim()
        ? "brief"
        : step.body
          ? "body"
          : task.summary.trim()
            ? "summary"
            : "title";
  const lines = now.text.split("\n");
  const raw = lines[step.line - 1];
  const keep = [...raw.matchAll(LINK)]
    .filter((m) => address(m[2]) !== me)
    .map((m) => m[0]);
  const title = step.text || task.title;
  const head = `${" ".repeat(step.indent)}- [${step.checked ? "x" : " "}] [${title}](steps/${task.id}.md)`;
  const next = [
    ...lines.slice(0, step.line - 1),
    [head, ...keep, ...(step.hold ? [HOLD] : [])].join(" "),
    ...lines.slice(from === "body" ? step.end : step.line),
  ].join("\n");
  const wrote = land(store, project, next, by, now);
  if (!wrote.ok) {
    return {
      ok: false,
      why: "why" in wrote ? wrote.why : "the plan did not take the link",
    };
  }
  // Written once the plan takes the link: a refused link leaves no file.
  if (had === null) {
    writeStepFile(
      store,
      project,
      task.id,
      from === "brief"
        ? brief!
        : from === "body"
          ? step.body
          : from === "summary"
            ? task.summary
            : task.title,
    );
  }
  return { ok: true, file, from, version: wrote.version };
}

// ── briefs under their steps ────────────────────────────────────────────

const BRIEF_OPEN = "<!-- riker:brief";
const BRIEF_CLOSE = "<!-- /riker:brief -->";

// A plan as its readers get it: each made step's brief laid under its
// line, before its body. `fold` leaves a step at its line and body (a done
// step and its Outcome). `marked` fences each brief in comments that say
// it is not the plan's text, and a draft that copies one back loses it
// (stripBriefs).
export function expandSteps(
  text: string,
  briefOf: (taskId: number) => string | null,
  opts: { fold?: (step: PlanStep) => boolean; marked?: boolean } = {},
): string {
  const lines = text.split("\n");
  const steps = parsePlan(text).steps.filter((s) => s.task !== null);
  for (const step of [...steps].reverse()) {
    const brief = briefOf(step.task!);
    if (!brief?.trim() || opts.fold?.(step)) {
      continue;
    }
    const pad = " ".repeat(step.indent + 2);
    const block = brief
      .trim()
      .split("\n")
      .map((l) => (l.trim() ? pad + l : ""));
    const fenced = opts.marked
      ? [
          `${pad}${BRIEF_OPEN} steps/${step.task}.md: the task's brief, its own file, not the plan's text -->`,
          ...block,
          `${pad}${BRIEF_CLOSE}`,
        ]
      : block;
    lines.splice(step.line, 0, ...(opts.marked ? [] : [""]), ...fenced);
  }
  return lines.join("\n");
}

// A draft with the briefs a marked expansion laid in taken back out.
export function stripBriefs(text: string): string {
  const out: string[] = [];
  let inBrief = false;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!inBrief && t.startsWith(BRIEF_OPEN)) {
      inBrief = true;
      continue;
    }
    if (inBrief) {
      inBrief = t !== BRIEF_CLOSE;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

// The briefs of a project's made steps, read from their files.
export function briefsOf(
  store: Store,
  project: ProjectRow,
): (taskId: number) => string | null {
  return (taskId) => readFile(stepFile(store, project, taskId))?.trim() ?? null;
}

// The plan as a copy outside Riker carries it: every brief under its step.
export function mirrorPlan(store: Store, project: ProjectRow): string {
  return expandSteps(readPlan(store, project), briefsOf(store, project));
}

// ── reading it against the work ─────────────────────────────────────────

export function taskOfAddress(store: Store, address: string): TaskRow | null {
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
  // A made step's brief from its file; "" for one not made or with none.
  brief: string;
}

export function stepWork(
  store: Store,
  step: PlanStep,
  briefOf: (taskId: number) => string | null = () => null,
): StepWork {
  const tasks: TaskRow[] = [];
  const loose: string[] = [];
  const outside: string[] = [];
  for (const a of step.addresses) {
    const t = taskOfAddress(store, a);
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
    brief: step.task === null ? "" : (briefOf(step.task) ?? ""),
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
  store: Store,
  project: ProjectRow,
  text: string,
): PlanReading {
  const plan = parsePlan(text);
  const briefs = briefsOf(store, project);
  const work = plan.steps.map((s) => stepWork(store, s, briefs));
  const linked = new Set(work.flatMap((w) => w.tasks.map((t) => t.id)));
  const unplanned = store
    .tasksForProject(project.id)
    .filter((t) => t.status === TaskStatus.open && !linked.has(t.id));
  const disagree: string[] = [];
  if (!plan.stepsAt && /^\s*[-*+]\s+\[[ xX]\]\s/m.test(text)) {
    disagree.push(
      `the plan has checklist lines but no Steps section, so it has no steps: fence them between ${STEPS_OPEN} and ${STEPS_CLOSE} (plan --whole)`,
    );
  }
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
          .map((t) => taskRef(t.id))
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
    ...w.tasks.map((t) => `${taskRef(t.id)} ${taskState(t)}`),
    ...w.loose.map((a) => `${a} missing`),
  ].join("; ");

// The plan as the manager reads it: the text with each open made step's
// brief under its line (a done one folded to its line and Outcome), then
// each linked step's work, then what needs its eye.
export function planBlock(store: Store, project: ProjectRow): string {
  const now = currentPlan(store, project);
  if (!now.text.trim()) {
    return "\nNo plan: this project is a bucket of tasks. When it has a course of several steps, write one with move plan --whole.";
  }
  const r = readAgainstWork(store, project, now.text);
  const done = new Set(r.work.filter((w) => w.done).map((w) => w.step.line));
  const shown = expandSteps(now.text, briefsOf(store, project), {
    fold: (s) => done.has(s.line),
    marked: true,
  });
  const linked = r.work.filter((w) => w.tasks.length || w.loose.length);
  return [
    `\nPlan (version ${now.version}, ${r.done}/${r.work.length} steps done; ${planFile(store, project)}; step briefs in ${stepsDir(store, project)}):`,
    "````markdown",
    shown.trimEnd(),
    "````",
    linked.length
      ? `\nWork on its steps:\n${linked.map((w) => `- line ${w.step.line} ${w.step.text}: ${workWords(w)}`).join("\n")}`
      : "",
    r.disagree.length || r.unplanned.length
      ? `\nThe plan and the work disagree:\n${[
          ...r.disagree,
          ...r.unplanned.map(
            (t) => `${taskRef(t.id)} (${t.title}) is open and no step links it`,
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
export function stepFor(
  store: Store,
  plan: Plan,
  task: TaskRow,
): PlanStep | undefined {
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

// Some project's plan has a step this task does.
export function inAPlan(store: Store, task: TaskRow): boolean {
  return store.listProjects().some((p) => {
    const text = readPlan(store, p);
    return (
      text.trim() !== "" && stepFor(store, parsePlan(text), task) !== undefined
    );
  });
}

// The plan as a task in the project reads it: what the project is for,
// the other steps in its own step's section a line each, the outline, and
// where the plan and its step's brief are. Its brief itself is the task's.
export function planForTask(
  store: Store,
  task: TaskRow,
  project: ProjectRow,
): string {
  const text = readPlan(store, project);
  if (!text.trim()) {
    return "";
  }
  const r = readAgainstWork(store, project, text);
  const plan = r.plan;
  const mine = stepFor(store, plan, task);
  const at = mine?.section.join(" > ");
  const near = mine
    ? r.work.filter(
        (w) =>
          w.step !== mine &&
          w.step.section.join("\n") === mine.section.join("\n"),
      )
    : [];
  const brief = stepBrief(store, task);
  return [
    plan.opening ? `The project's plan opens:\n${plan.opening}` : "",
    mine
      ? `This task is the plan's step "${mine.text}"${at ? `, under ${at}` : ""}.${
          near.length
            ? `\nThe other steps${at ? ` in ${at}` : ""}:\n${near.map(stepLine).join("\n")}`
            : ""
        }`
      : "No step in the plan links this task yet.",
    plan.sections.length ? `The plan's outline:\n${outline(plan)}` : "",
    `The whole plan: ${planFile(store, project)}`,
    brief
      ? `This step's brief, which is your task's brief: ${brief.file}. When what the step is changes, rewrite it there with move brief ${taskRef(task.id)} --file <path>; the manager hears.`
      : "",
    store.managerOf(project.id)?.status === TaskStatus.open
      ? `Only the project's manager writes the plan. When it should change (a step is wrong, missing, or should be split), ask the manager: move request_plan_changes ${taskRef(task.id)} "<the change and why>" [--step "<the step>"]. It decides, and tells you.`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

// A step as one line: its tick, its text and its work's state.
function stepLine(w: StepWork): string {
  const work =
    workWords(w) || (w.outside.length ? w.outside.join(", ") : "not made yet");
  return `- [${w.done ? "x" : " "}] ${w.step.text} (${work})`;
}

// How far a plan-driven project is, in a few words; null for a bucket.
export function planCounts(store: Store, project: ProjectRow): string | null {
  const text = readPlan(store, project);
  if (!text.trim()) {
    return null;
  }
  const r = readAgainstWork(store, project, text);
  const unplanned = r.unplanned.length
    ? `, ${r.unplanned.length} unplanned task${r.unplanned.length === 1 ? "" : "s"}`
    : "";
  return `plan ${r.done}/${r.work.length} steps done${unplanned}`;
}

// The plan's top sections, for Home: the shape of each project's course.
export function planHeadings(store: Store, project: ProjectRow): string[] {
  const plan = parsePlan(readPlan(store, project));
  const top = Math.min(...plan.sections.map((s) => s.level));
  return plan.sections
    .filter((s) => s.level === top)
    .map((s) => s.path[s.path.length - 1]);
}

// The plan as the project's Plan tab draws it, a line per line of the
// file: the title, headings, steps with their work, and prose as written
// (a link shows its text). A step carries what goes under it, folded or
// not: its brief, then its body; those lines are not lines of their own.
// A fenced block is prose, headings and all; the Steps markers are not
// drawn.
export type PlanLine =
  | { kind: "title"; line: number; text: string }
  | { kind: "heading"; line: number; text: string; level: number }
  | {
      kind: "step";
      line: number;
      work: StepWork;
      disagrees: boolean;
      body: string[];
    }
  | { kind: "prose"; line: number; text: string }
  | { kind: "blank"; line: number };

export function planLines(reading: PlanReading): PlanLine[] {
  const { plan } = reading;
  const steps = new Map(reading.work.map((w) => [w.step.line, w]));
  const under = new Set(
    plan.steps.flatMap((s) =>
      Array.from({ length: s.end - s.line }, (_, i) => s.line + 1 + i),
    ),
  );
  const markers = new Set(
    plan.stepsAt ? [plan.stepsAt.open, plan.stepsAt.close] : [],
  );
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
      if (under.has(line) || markers.has(line)) {
        return;
      }
      const work = steps.get(line);
      const heading = prose ? null : raw.match(HEADING);
      if (work) {
        out.push({
          kind: "step",
          line,
          work,
          disagrees: disagrees(work),
          body: stepBody(work),
        });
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

// What goes under a step on the Plan tab: its brief, then its body (a
// description, or a made step's Outcome), links as their text.
function stepBody(w: StepWork): string[] {
  const parts = [w.brief, w.step.body].filter((p) => p.trim());
  if (!parts.length) {
    return [];
  }
  return parts
    .join("\n\n")
    .split("\n")
    .map((l) => l.replace(LINK_TEXT, "$1"));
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
export function projectPlan(
  store: Store,
  projectId: number,
): PlanReading | null {
  const project = store.getProject(projectId);
  const text = project ? readPlan(store, project) : "";
  return project && text.trim() ? readAgainstWork(store, project, text) : null;
}
