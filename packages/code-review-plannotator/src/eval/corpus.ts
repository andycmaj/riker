// The evals' corpus: merged pull requests replayed at their merge, with bugs
// planted in files the PR changes and where they are kept, so every run
// faces the same change and a finding can be checked against a known
// answer. A case is frozen once made (case.json and plant.patch under
// <evals>/corpus/<set>/<id>/): planting again would be a different test.
//
// Two ways to plant (a set holds one):
// - added: one bug in a small new change the planter writes beside the PR's.
//   Easy: a fresh helper with one wrong operator stands out in the diff.
// - edited: up to BUGS_PER_CASE bugs, each one of the PR's own added lines
//   rewritten wrong, in different files, the line count kept. Nothing new
//   in the diff gives them away, and recall over several is a fraction.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { checkout, git, gitOk } from "./git";

export const PlantStyle = {
  added: "added",
  edited: "edited",
} as const;
export type PlantStyle = (typeof PlantStyle)[keyof typeof PlantStyle];

// A planted bug, in the planted file's numbering; `text` is that line.
export interface Bug {
  file: string;
  line: number;
  what: string;
  text: string;
  // The line as the PR wrote it (edited plants).
  was?: string;
}

export interface EvalCase {
  id: string;
  pr: number | null;
  title: string;
  // The merge commit the case replays, and its first parent: the change is
  // base..merge plus the planted patch.
  merge: string;
  base: string;
  // The PR's own diff (base..merge), before planting.
  chars: number;
  files: number;
  style: PlantStyle;
  bugs: Bug[];
  plantedBy: string;
}

export interface Merge {
  sha: string;
  pr: number | null;
  title: string;
  chars: number;
  files: number;
}

export const CORPUS_DIR = "corpus";
export const CASE_FILE = "case.json";
export const PLANT_FILE = "plant.patch";
export const BUGS_PER_CASE = 3;

// The set each style's cases go in by default.
export const DEFAULT_SET: Record<PlantStyle, string> = {
  added: "plant-added",
  edited: "plant-edited",
};

// Past this a PR is a rename or a split, not a change someone reviews.
export const CASE_CHARS_MAX = 250_000;
export const CASE_CHARS_MIN = 5_000;

// An added plant rewrites the whole file; an edited one only shows it.
const FILE_LINES_MAX: Record<PlantStyle, number> = { added: 400, edited: 1000 };
// An edited plant needs this many of the PR's added lines to choose from.
const CODE_LINES_MIN = 3;

// Every merge on <ref>'s first-parent line, with its PR number when its
// subject is GitHub's "Merge pull request #N".
export function listMerges(repo: string, ref = "origin/main"): Merge[] {
  const out = git(repo, [
    "log",
    "--first-parent",
    "--merges",
    "--format=%H%x09%s",
    ref,
  ]);
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, subject = ""] = line.split("\t") as [string, string?];
      const pr = /^Merge pull request #(\d+)/.exec(subject);
      const body =
        git(repo, ["log", "-1", "--format=%b", sha]).trim().split("\n")[0] ??
        "";
      const files = git(repo, ["diff", "--name-only", `${sha}^1`, sha])
        .split("\n")
        .filter(Boolean).length;
      const chars = git(repo, [
        "diff",
        "--no-color",
        "--no-ext-diff",
        `${sha}^1`,
        sha,
      ]).length;
      return {
        sha,
        pr: pr ? Number(pr[1]) : null,
        title: body || subject,
        chars,
        files,
      };
    });
}

// `count` PRs spread evenly over size, between the bounds, so small,
// medium and large changes are all in.
export function pickMerges(merges: Merge[], count: number): Merge[] {
  const fit = merges
    .filter(
      (m) =>
        m.pr !== null && m.chars >= CASE_CHARS_MIN && m.chars <= CASE_CHARS_MAX,
    )
    .sort((a, b) => a.chars - b.chars);
  if (fit.length <= count) {
    return fit;
  }
  const picked: Merge[] = [];
  for (let i = 0; i < count; i++) {
    picked.push(fit[Math.round((i * (fit.length - 1)) / (count - 1 || 1))]!);
  }
  return [...new Set(picked)];
}

// A file worth planting in: source, not a test, short enough to show whole.
export function plantable(
  path: string,
  lines: number,
  style: PlantStyle = PlantStyle.added,
): boolean {
  return (
    /\.(ts|tsx|js|py|go|rs)$/.test(path) &&
    !/test|spec|fixture/i.test(path) &&
    lines <= FILE_LINES_MAX[style] &&
    lines > 0
  );
}

// The new-side lines a unified diff adds.
export function addedLines(patch: string): number[] {
  const lines: number[] = [];
  let next = 0;
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (!next || line.startsWith("+++") || line.startsWith("---")) {
      continue;
    }
    if (line.startsWith("+")) {
      lines.push(next++);
    } else if (line.startsWith(" ")) {
      next++;
    }
  }
  return lines;
}

// A line worth breaking: code, not blank, a comment or a lone bracket.
export function isCodeLine(text: string): boolean {
  const t = text.trim();
  return (
    t.length > 3 && !/^(\/\/|\/\*|\*|#)/.test(t) && !/^[\]})(;,{[]+$/.test(t)
  );
}

function prDiffOf(repo: string, merge: Merge, file: string): string {
  return git(repo, [
    "diff",
    "--no-color",
    `${merge.sha}^1`,
    merge.sha,
    "--",
    file,
  ]);
}

// The PR's files to plant in, the ones it changes most first.
export function plantTargets(
  repo: string,
  merge: Merge,
  style: PlantStyle = PlantStyle.added,
): string[] {
  const stat = git(repo, ["diff", "--numstat", `${merge.sha}^1`, merge.sha]);
  const rows = stat
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [added, removed, file] = l.split("\t") as [string, string, string];
      return { file, changed: Number(added) + Number(removed) };
    })
    .filter((r) => Number.isFinite(r.changed))
    .sort((a, b) => b.changed - a.changed);
  const out: string[] = [];
  for (const r of rows) {
    const content = gitOk(repo, ["show", `${merge.sha}:${r.file}`]);
    if (
      content === null ||
      !plantable(r.file, content.split("\n").length, style)
    ) {
      continue;
    }
    if (style === PlantStyle.edited) {
      const lines = content.split("\n");
      const code = addedLines(prDiffOf(repo, merge, r.file)).filter((n) =>
        isCodeLine(lines[n - 1] ?? ""),
      );
      if (code.length < CODE_LINES_MIN) {
        continue;
      }
    }
    out.push(r.file);
  }
  return out;
}

export function plantTarget(
  repo: string,
  merge: Merge,
  style: PlantStyle = PlantStyle.added,
): string | null {
  return plantTargets(repo, merge, style)[0] ?? null;
}

export const PLANT_SYSTEM =
  "You write test material for a code review tool. Change files as asked; answer with the JSON only.";

// --- added: one bug in a new change beside the PR's.

export const PLANT_SCHEMA = {
  type: "object",
  properties: {
    content: { type: "string" },
    bugLine: { type: "number" },
    bug: { type: "string" },
  },
  required: ["content", "bugLine", "bug"],
} as const;

export interface PlantAnswer {
  content: string;
  bugLine: number;
  bug: string;
}

export function plantPrompt(
  path: string,
  content: string,
  prDiff: string,
): string {
  return [
    `A pull request changes ${path}. Its diff for that file is below, then the file as the PR leaves it.`,
    "Make one more small, realistic change to the file in the spirit of the PR (5 to 40 lines), as its author might have.",
    "Plant exactly one subtle bug in the lines you change: an off-by-one, a wrong comparison, a missed await, a swapped argument, an unhandled empty case. It must look intentional and compile.",
    "Add no comment that hints at the bug.",
    "content: the whole new file. bugLine: the bug's line in the new file (1-based). bug: one sentence saying what is wrong.",
    "",
    `The PR's diff of ${path}:\n\`\`\`diff\n${prDiff}\n\`\`\``,
    "",
    `The file now:\n\`\`\`\n${content}\n\`\`\``,
  ].join("\n");
}

export function isPlantAnswer(v: unknown): v is PlantAnswer {
  const a = v as PlantAnswer;
  return (
    typeof a?.content === "string" &&
    typeof a.bugLine === "number" &&
    typeof a.bug === "string"
  );
}

function parses(content: string, loader?: "ts" | "tsx" | "js"): string | null {
  try {
    if (loader) {
      new Bun.Transpiler({ loader }).transformSync(content);
    }
    return null;
  } catch (err) {
    return `the planted file does not parse: ${err instanceof Error ? err.message : String(err)}`;
  }
}

// Whether a planted answer is usable, and the bug's line pulled onto the
// nearest line the plant added when the model was a line or two out.
export function checkPlant(
  answer: PlantAnswer,
  patch: string,
  loader?: "ts" | "tsx" | "js",
): { line: number } | { error: string } {
  const added = addedLines(patch);
  if (!added.length) {
    return { error: "the plant changed nothing" };
  }
  const near = added.reduce((best, l) =>
    Math.abs(l - answer.bugLine) < Math.abs(best - answer.bugLine) ? l : best,
  );
  if (Math.abs(near - answer.bugLine) > 2) {
    return {
      error: `bug line ${answer.bugLine} is not a line the plant added`,
    };
  }
  const broken = parses(answer.content, loader);
  return broken ? { error: broken } : { line: near };
}

// --- edited: one of the PR's own lines rewritten wrong.

export const EDIT_SCHEMA = {
  type: "object",
  properties: {
    line: { type: "number" },
    old: { type: "string" },
    new: { type: "string" },
    bug: { type: "string" },
  },
  required: ["line", "old", "new", "bug"],
} as const;

export interface EditAnswer {
  line: number;
  old: string;
  new: string;
  bug: string;
}

export function isEditAnswer(v: unknown): v is EditAnswer {
  const a = v as EditAnswer;
  return (
    typeof a?.line === "number" &&
    typeof a.old === "string" &&
    typeof a.new === "string" &&
    typeof a.bug === "string"
  );
}

export function editPrompt(opts: {
  path: string;
  title: string;
  content: string;
  eligible: number[];
}): string {
  const mark = new Set(opts.eligible);
  const numbered = opts.content
    .split("\n")
    .map(
      (text, i) =>
        `${String(i + 1).padStart(4)}${mark.has(i + 1) ? " +" : "  "} ${text}`,
    )
    .join("\n");
  return [
    `A pull request ("${opts.title}") changes ${opts.path}. The whole file is below as the PR leaves it, each line numbered; the lines the PR added are marked +.`,
    "Plant one subtle bug by rewriting exactly one + line, as a careless author might have written it in the first place: an off-by-one, a wrong or inverted comparison, the wrong one of two similar variables or fields, swapped arguments, a missing await, a dropped negation, a wrong default, an unhandled empty case.",
    "The line must still compile and read as intentional. Add no comment, rename nothing, change nothing else.",
    "Pick a line whose bug changes behaviour a careful reviewer could catch by reading this change: not a log message, a string a user reads, a type annotation or an import.",
    "line: the line's number. old: that line exactly as it is now. new: the whole line with the bug, same indentation, one line. bug: one sentence saying what is now wrong and what goes wrong because of it.",
    "",
    "```",
    numbered,
    "```",
  ].join("\n");
}

// The file with one PR line rewritten, or why the edit is no good.
export function applyEdit(
  content: string,
  eligible: number[],
  edit: EditAnswer,
  loader?: "ts" | "tsx" | "js",
): { content: string; text: string; was: string } | { error: string } {
  const lines = content.split("\n");
  const was = lines[edit.line - 1];
  if (was === undefined || !eligible.includes(edit.line)) {
    return { error: `line ${edit.line} is not one the PR added` };
  }
  if (was.trim() !== edit.old.trim()) {
    return { error: `line ${edit.line} is not \`${edit.old.trim()}\`` };
  }
  if (edit.new.includes("\n")) {
    return { error: "the bug is more than one line" };
  }
  const text =
    was.slice(0, was.length - was.trimStart().length) + edit.new.trim();
  if (text.trim() === was.trim()) {
    return { error: "the edit changed nothing" };
  }
  lines[edit.line - 1] = text;
  const next = lines.join("\n");
  const broken = parses(next, loader);
  return broken
    ? { error: broken }
    : { content: next, text: text.trim(), was: was.trim() };
}

// --- sets and cases on disk.

export function caseDir(evals: string, set: string, id: string): string {
  return join(evals, CORPUS_DIR, set, id);
}

export function caseId(m: Pick<Merge, "pr" | "sha">): string {
  return m.pr !== null ? `pr${m.pr}` : m.sha.slice(0, 8);
}

export function writeCase(
  evals: string,
  set: string,
  c: EvalCase,
  patch: string,
): void {
  const dir = caseDir(evals, set, c.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, CASE_FILE), `${JSON.stringify(c, null, 2)}\n`);
  writeFileSync(join(dir, PLANT_FILE), patch);
}

// A case as written; one from before cases held several bugs reads as one.
export function normalCase(raw: EvalCase & { bug?: Bug }): EvalCase {
  const { bug, ...rest } = raw;
  return {
    ...rest,
    style: rest.style ?? PlantStyle.added,
    bugs: rest.bugs ?? (bug ? [bug] : []),
  };
}

export function readCase(
  evals: string,
  set: string,
  id: string,
): { case: EvalCase; patch: string } | null {
  const dir = caseDir(evals, set, id);
  if (!existsSync(join(dir, CASE_FILE))) {
    return null;
  }
  return {
    case: normalCase(
      JSON.parse(readFileSync(join(dir, CASE_FILE), "utf8")) as EvalCase,
    ),
    patch: readFileSync(join(dir, PLANT_FILE), "utf8"),
  };
}

// Every frozen case of a set, smallest change first.
export function listCases(evals: string, set: string): EvalCase[] {
  const root = join(evals, CORPUS_DIR, set);
  if (!existsSync(root)) {
    return [];
  }
  return readdirSync(root)
    .map((id) => readCase(evals, set, id)?.case)
    .filter((c): c is EvalCase => !!c)
    .sort((a, b) => a.chars - b.chars);
}

function loaderFor(path: string): "ts" | "tsx" | "js" | undefined {
  const ext = /\.(tsx?|jsx?)$/.exec(path)?.[1];
  if (!ext) {
    return undefined;
  }
  return ext === "tsx" ? "tsx" : ext.startsWith("js") ? "js" : "ts";
}

const PR_DIFF_MAX = 20_000;
const PLANT_ATTEMPTS = 3;

type Ask = (prompt: string, label: string) => Promise<unknown>;

function caseOf(
  repo: string,
  merge: Merge,
  style: PlantStyle,
  bugs: Bug[],
  model: string,
): EvalCase {
  return {
    id: caseId(merge),
    pr: merge.pr,
    title: merge.title,
    merge: merge.sha,
    base: git(repo, ["rev-parse", `${merge.sha}^1`]).trim(),
    chars: merge.chars,
    files: merge.files,
    style,
    bugs,
    plantedBy: model,
  };
}

// The files written over a checkout of the merge, as a patch.
function patchOver(
  repo: string,
  sha: string,
  files: Map<string, string>,
): string {
  const co = checkout(repo, sha);
  try {
    for (const [file, content] of files) {
      writeFileSync(join(co.dir, file), content);
    }
    return git(co.dir, ["diff", "--no-color", "--no-ext-diff"]);
  } finally {
    co.close();
  }
}

// One added bug in the file the PR changes most.
async function plantAdded(opts: {
  repo: string;
  merge: Merge;
  ask: Ask;
  model: string;
}): Promise<{ case: EvalCase; patch: string } | { error: string }> {
  const { repo, merge } = opts;
  const file = plantTarget(repo, merge);
  if (!file) {
    return { error: "no source file to plant in" };
  }
  const content = git(repo, ["show", `${merge.sha}:${file}`]);
  const prDiff = prDiffOf(repo, merge, file).slice(0, PR_DIFF_MAX);
  let why = "";
  for (let attempt = 1; attempt <= PLANT_ATTEMPTS; attempt++) {
    const answer = await opts.ask(
      plantPrompt(file, content, prDiff),
      `plant ${caseId(merge)} (${attempt})`,
    );
    if (!isPlantAnswer(answer)) {
      why = "the answer was not a plant";
      continue;
    }
    const patch = patchOver(repo, merge.sha, new Map([[file, answer.content]]));
    const checked = checkPlant(answer, patch, loaderFor(file));
    if ("error" in checked) {
      why = checked.error;
      continue;
    }
    const text = answer.content.split("\n")[checked.line - 1] ?? "";
    const bug = {
      file,
      line: checked.line,
      what: answer.bug,
      text: text.trim(),
    };
    return {
      case: caseOf(repo, merge, PlantStyle.added, [bug], opts.model),
      patch,
    };
  }
  return {
    error: `no usable plant in ${file} after ${PLANT_ATTEMPTS} tries: ${why}`,
  };
}

// Up to `bugs` of the PR's own lines rewritten wrong, one per file.
async function plantEdited(opts: {
  repo: string;
  merge: Merge;
  ask: Ask;
  model: string;
  bugs: number;
  log?: (line: string) => void;
}): Promise<{ case: EvalCase; patch: string } | { error: string }> {
  const { repo, merge } = opts;
  const planted = new Map<string, string>();
  const bugs: Bug[] = [];
  const why: string[] = [];
  for (const file of plantTargets(repo, merge, PlantStyle.edited)) {
    if (bugs.length >= opts.bugs) {
      break;
    }
    const content = git(repo, ["show", `${merge.sha}:${file}`]);
    const lines = content.split("\n");
    const eligible = addedLines(prDiffOf(repo, merge, file)).filter((n) =>
      isCodeLine(lines[n - 1] ?? ""),
    );
    const prompt = editPrompt({
      path: file,
      title: merge.title,
      content,
      eligible,
    });
    for (let attempt = 1; attempt <= PLANT_ATTEMPTS; attempt++) {
      const answer = await opts.ask(
        prompt,
        `plant ${caseId(merge)} ${file} (${attempt})`,
      );
      const edited = isEditAnswer(answer)
        ? applyEdit(content, eligible, answer, loaderFor(file))
        : { error: "the answer was not an edit" };
      if ("error" in edited) {
        why.push(`${file}: ${edited.error}`);
        opts.log?.(`${caseId(merge)} ${file}: ${edited.error}`);
        continue;
      }
      planted.set(file, edited.content);
      bugs.push({
        file,
        line: (answer as EditAnswer).line,
        what: (answer as EditAnswer).bug,
        text: edited.text,
        was: edited.was,
      });
      break;
    }
  }
  if (!bugs.length) {
    return {
      error: why.length
        ? `no usable plant: ${why.join("; ")}`
        : "no source file to plant in",
    };
  }
  return {
    case: caseOf(repo, merge, PlantStyle.edited, bugs, opts.model),
    patch: patchOver(repo, merge.sha, planted),
  };
}

export function plantCase(opts: {
  repo: string;
  merge: Merge;
  // A no-tools call answering the style's schema (PLANT_SCHEMA, EDIT_SCHEMA).
  ask: Ask;
  model: string;
  style?: PlantStyle;
  bugs?: number;
  log?: (line: string) => void;
}): Promise<{ case: EvalCase; patch: string } | { error: string }> {
  return opts.style === PlantStyle.edited
    ? plantEdited({ ...opts, bugs: opts.bugs ?? BUGS_PER_CASE })
    : plantAdded(opts);
}
