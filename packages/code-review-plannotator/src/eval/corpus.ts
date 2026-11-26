// The evals' corpus: merged pull requests replayed at their merge, each with
// one bug planted in a file the PR changes, and where it is kept, so every
// run faces the same change and a finding can be checked against a known
// answer. A case is frozen once made (case.json and plant.patch under
// <evals>/corpus/<id>/): planting again would be a different test.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, git, gitOk } from "./git";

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
  // In the planted file's new numbering; `text` is that line.
  bug: { file: string; line: number; what: string; text: string };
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

// Past this a PR is a rename or a split, not a change someone reviews.
export const CASE_CHARS_MAX = 250_000;
export const CASE_CHARS_MIN = 5_000;

// Every merge on <ref>'s first-parent line, with its PR number when its
// subject is GitHub's "Merge pull request #N".
export function listMerges(repo: string, ref = "origin/main"): Merge[] {
  const out = git(repo, ["log", "--first-parent", "--merges", "--format=%H%x09%s", ref]);
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, subject = ""] = line.split("\t") as [string, string?];
      const pr = /^Merge pull request #(\d+)/.exec(subject);
      const body = git(repo, ["log", "-1", "--format=%b", sha]).trim().split("\n")[0] ?? "";
      const files = git(repo, ["diff", "--name-only", `${sha}^1`, sha]).split("\n").filter(Boolean).length;
      const chars = git(repo, ["diff", "--no-color", "--no-ext-diff", `${sha}^1`, sha]).length;
      return { sha, pr: pr ? Number(pr[1]) : null, title: body || subject, chars, files };
    });
}

// `count` PRs spread evenly over size, between the bounds, so small,
// medium and large changes are all in.
export function pickMerges(merges: Merge[], count: number): Merge[] {
  const fit = merges
    .filter((m) => m.pr !== null && m.chars >= CASE_CHARS_MIN && m.chars <= CASE_CHARS_MAX)
    .sort((a, b) => a.chars - b.chars);
  if (fit.length <= count) return fit;
  const picked: Merge[] = [];
  for (let i = 0; i < count; i++) picked.push(fit[Math.round((i * (fit.length - 1)) / (count - 1 || 1))]!);
  return [...new Set(picked)];
}

// A file worth planting in: source, not a test, short enough to rewrite whole.
export function plantable(path: string, lines: number): boolean {
  return /\.(ts|tsx|js|py|go|rs)$/.test(path) && !/test|spec|fixture/i.test(path) && lines <= 400 && lines > 0;
}

// The PR's file to plant in: the plantable one it changes most.
export function plantTarget(repo: string, merge: Merge): string | null {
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
  for (const r of rows) {
    const content = gitOk(repo, ["show", `${merge.sha}:${r.file}`]);
    if (content === null) continue;
    if (plantable(r.file, content.split("\n").length)) return r.file;
  }
  return null;
}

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

export const PLANT_SYSTEM =
  "You write test material for a code review tool. Change files as asked; answer with the JSON only.";

export function plantPrompt(path: string, content: string, prDiff: string): string {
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
  return typeof a?.content === "string" && typeof a.bugLine === "number" && typeof a.bug === "string";
}

// The new-side line ranges a unified diff adds lines in.
export function addedLines(patch: string): number[] {
  const lines: number[] = [];
  let next = 0;
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (!next || line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) lines.push(next++);
    else if (line.startsWith(" ")) next++;
  }
  return lines;
}

// Whether a planted answer is usable, and the bug's line pulled onto the
// nearest line the plant added when the model was a line or two out.
export function checkPlant(answer: PlantAnswer, patch: string, loader?: "ts" | "tsx" | "js"): { line: number } | { error: string } {
  const added = addedLines(patch);
  if (!added.length) return { error: "the plant changed nothing" };
  const near = added.reduce((best, l) => (Math.abs(l - answer.bugLine) < Math.abs(best - answer.bugLine) ? l : best));
  if (Math.abs(near - answer.bugLine) > 2) return { error: `bug line ${answer.bugLine} is not a line the plant added` };
  try {
    if (loader) new Bun.Transpiler({ loader }).transformSync(answer.content);
  } catch (err) {
    return { error: `the planted file does not parse: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { line: near };
}

export function caseDir(evals: string, id: string): string {
  return join(evals, CORPUS_DIR, id);
}

export function caseId(m: Pick<Merge, "pr" | "sha">): string {
  return m.pr !== null ? `pr${m.pr}` : m.sha.slice(0, 8);
}

export function writeCase(evals: string, c: EvalCase, patch: string): void {
  const dir = caseDir(evals, c.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, CASE_FILE), `${JSON.stringify(c, null, 2)}\n`);
  writeFileSync(join(dir, PLANT_FILE), patch);
}

export function readCase(evals: string, id: string): { case: EvalCase; patch: string } | null {
  const dir = caseDir(evals, id);
  if (!existsSync(join(dir, CASE_FILE))) return null;
  return {
    case: JSON.parse(readFileSync(join(dir, CASE_FILE), "utf8")) as EvalCase,
    patch: readFileSync(join(dir, PLANT_FILE), "utf8"),
  };
}

// Every frozen case, smallest change first.
export function listCases(evals: string): EvalCase[] {
  const root = join(evals, CORPUS_DIR);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .map((id) => readCase(evals, id)?.case)
    .filter((c): c is EvalCase => !!c)
    .sort((a, b) => a.chars - b.chars);
}

function loaderFor(path: string): "ts" | "tsx" | "js" | undefined {
  const ext = /\.(tsx?|jsx?)$/.exec(path)?.[1];
  if (!ext) return undefined;
  return ext === "tsx" ? "tsx" : ext.startsWith("js") ? "js" : "ts";
}

const PR_DIFF_MAX = 20_000;
const PLANT_ATTEMPTS = 3;

// One case from a merged PR: a model plants a bug in the file the PR
// changes most, and the plant is kept as a patch over the merge.
export async function plantCase(opts: {
  repo: string;
  merge: Merge;
  // A no-tools call answering PLANT_SCHEMA.
  ask: (prompt: string, label: string) => Promise<unknown>;
  model: string;
}): Promise<{ case: EvalCase; patch: string } | { error: string }> {
  const { repo, merge } = opts;
  const file = plantTarget(repo, merge);
  if (!file) return { error: "no source file to plant in" };
  const content = git(repo, ["show", `${merge.sha}:${file}`]);
  const prDiff = git(repo, ["diff", "--no-color", `${merge.sha}^1`, merge.sha, "--", file]).slice(0, PR_DIFF_MAX);
  let why = "";
  for (let attempt = 1; attempt <= PLANT_ATTEMPTS; attempt++) {
    const answer = await opts.ask(plantPrompt(file, content, prDiff), `plant ${caseId(merge)} (${attempt})`);
    if (!isPlantAnswer(answer)) {
      why = "the answer was not a plant";
      continue;
    }
    const co = checkout(repo, merge.sha);
    let patch: string;
    try {
      writeFileSync(join(co.dir, file), answer.content);
      patch = git(co.dir, ["diff", "--no-color", "--no-ext-diff"]);
    } finally {
      co.close();
    }
    const checked = checkPlant(answer, patch, loaderFor(file));
    if ("error" in checked) {
      why = checked.error;
      continue;
    }
    const text = answer.content.split("\n")[checked.line - 1] ?? "";
    return {
      case: {
        id: caseId(merge),
        pr: merge.pr,
        title: merge.title,
        merge: merge.sha,
        base: git(repo, ["rev-parse", `${merge.sha}^1`]).trim(),
        chars: merge.chars,
        files: merge.files,
        bug: { file, line: checked.line, what: answer.bug, text: text.trim() },
        plantedBy: opts.model,
      },
      patch,
    };
  }
  return { error: `no usable plant in ${file} after ${PLANT_ATTEMPTS} tries: ${why}` };
}
