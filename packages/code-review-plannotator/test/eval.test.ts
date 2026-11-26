import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addedLines,
  checkPlant,
  listCases,
  listMerges,
  pickMerges,
  plantCase,
  readCase,
  writeCase,
  type Merge,
} from "../src/eval/corpus";
import { CellStatus, cellDir, planMatrix, readMatrix, runDir, runMatrix, SCORE_FILE } from "../src/eval/matrix";
import { writeReport } from "../src/eval/report";
import { overlap, parseGroups, scoreCell, windowGroups, type CellFinding, type CellScore } from "../src/eval/score";
import type { Guide } from "../src/guide";
import { repo, sh } from "./support/repo";

// repo()'s feature branch merged into main as GitHub merges a PR.
function mergedRepo(): string {
  const dir = repo();
  const git = (...a: string[]) => sh(dir, "git", "-c", "user.email=t@t", "-c", "user.name=t", ...a);
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "feature", "-m", "Merge pull request #7 from me/div", "-m", "Add div");
  return dir;
}

const PLANTED = [
  "export function add(a: number, b: number) {",
  "  return a + b;",
  "}",
  "",
  "export function div(a: number, b: number) {",
  "  return a / b;",
  "}",
  "",
  "export function mod(a: number, b: number) {",
  "  return a % (b - 1);",
  "}",
  "",
].join("\n");

const BUG = { content: PLANTED, bugLine: 10, bug: "mod divides by b - 1, not b." };

async function planted(dir: string, evals: string) {
  const merge = listMerges(dir, "main")[0]!;
  const made = await plantCase({ repo: dir, merge, ask: async () => BUG, model: "fake" });
  if ("error" in made) throw new Error(made.error);
  writeCase(evals, made.case, made.patch);
  return made;
}

// A `claude` for the evals: a review gets `guide` (or, for a batch, notes),
// the judge's schemas get `hits` and `groups`.
function fakeClaude(answers: { guide: unknown; notes: unknown; hits: unknown; groups: unknown }): string {
  const dir = mkdtempSync(join(tmpdir(), "crp-eval-claude-"));
  const result = (name: string, v: unknown, structured: boolean) =>
    writeFileSync(
      join(dir, `${name}.json`),
      JSON.stringify({
        result: structured ? "" : JSON.stringify(v),
        ...(structured ? { structured_output: v } : {}),
        total_cost_usd: 0.1,
        usage: { input_tokens: 1000, output_tokens: 100 },
        modelUsage: { "claude-fake-1": {} },
      }),
    );
  result("guide", answers.guide, false);
  result("notes", answers.notes, false);
  result("hits", answers.hits, true);
  result("groups", answers.groups, true);
  const bin = join(dir, "claude");
  writeFileSync(
    bin,
    `#!/bin/sh
prompt=$(cat)
schema=""; prev=""
for a in "$@"; do [ "$prev" = "--json-schema" ] && schema="$a"; prev="$a"; done
case "$schema" in
  *hits*) cat "${dir}/hits.json";;
  *groups*) cat "${dir}/groups.json";;
  *) case "$prompt" in *"job: notes"*) cat "${dir}/notes.json";; *) cat "${dir}/guide.json";; esac;;
esac
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

const NOTE = { lineStart: 10, lineEnd: 10, text: "mod uses b - 1 as the divisor." };
const GUIDE: Guide = {
  title: "Add div and mod",
  intent: "Arithmetic.",
  sections: [{ title: "Math", overview: "", diffs: [{ file: "math.ts", summary: "div and mod", notes: [NOTE] }] }],
  unplacedFiles: [],
};

describe("the corpus", () => {
  test("merges are read with their PR numbers, and picked spread over size", () => {
    const dir = mergedRepo();
    const merges = listMerges(dir, "main");
    expect(merges).toHaveLength(1);
    expect(merges[0]).toMatchObject({ pr: 7, title: "Add div", files: 2 });
    const sized = (chars: number, pr: number): Merge => ({ sha: String(pr), pr, title: "", chars, files: 1 });
    const many = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => sized(n * 10_000, n));
    expect(pickMerges(many, 3).map((m) => m.pr)).toEqual([1, 6, 10]);
    expect(pickMerges([sized(1_000, 1), sized(900_000, 2), sized(20_000, 3)], 3).map((m) => m.pr)).toEqual([3]);
  });

  test("a plant is kept as a patch over the merge, its bug on a line it added", async () => {
    const dir = mergedRepo();
    const evals = mkdtempSync(join(tmpdir(), "crp-evals-"));
    const made = await planted(dir, evals);
    expect(made.case).toMatchObject({ id: "pr7", pr: 7, bug: { file: "math.ts", line: 10, text: "return a % (b - 1);" } });
    expect(made.patch).toContain("+export function mod");
    expect(readCase(evals, "pr7")!.patch).toBe(made.patch);
    expect(listCases(evals).map((c) => c.id)).toEqual(["pr7"]);
    // The plant left the repo as it was.
    expect(sh(dir, "git", "status", "--porcelain")).toBe("");
    expect(sh(dir, "git", "worktree", "list").trim().split("\n")).toHaveLength(1);
  });

  test("a plant whose bug line it did not add, or that does not parse, is refused", () => {
    const patch = "@@ -1,2 +1,3 @@\n a\n+b\n c\n";
    expect(addedLines(patch)).toEqual([2]);
    expect(checkPlant({ ...BUG, bugLine: 3 }, patch, "ts")).toEqual({ line: 2 });
    expect(checkPlant({ ...BUG, bugLine: 9 }, patch, "ts")).toMatchObject({ error: expect.stringContaining("not a line") });
    expect(checkPlant({ ...BUG, content: "export function (" , bugLine: 2 }, patch, "ts")).toMatchObject({
      error: expect.stringContaining("does not parse"),
    });
  });
});

describe("scoring", () => {
  const c = {
    id: "pr7",
    pr: 7,
    title: "",
    merge: "",
    base: "",
    chars: 0,
    files: 0,
    bug: { file: "math.ts", line: 10, what: "", text: "" },
    plantedBy: "",
  };

  test("near by the line window, found by the judge, pinned when a kept note names it there", () => {
    const off = { lineStart: 40, lineEnd: 40, text: "elsewhere" };
    const answered: Guide = { ...GUIDE, sections: [{ ...GUIDE.sections[0]!, diffs: [{ file: "math.ts", summary: "", notes: [NOTE, off] }] }] };
    const findings = [{ file: "math.ts", note: NOTE }];
    const judged = scoreCell({ c, answered, findings, judged: [0] });
    expect(judged).toMatchObject({ findings: 1, unpinned: 1, bug: { near: [0], found: true, pinned: true } });
    // The judge names only the unpinned note: found, not pinned.
    expect(scoreCell({ c, answered, findings, judged: [1] }).bug).toMatchObject({ found: true, pinned: false });
    expect(scoreCell({ c, answered, findings, judged: [] }).bug.found).toBe(false);
    // Unjudged, the window decides.
    expect(scoreCell({ c, answered, findings, judged: null }).bug).toMatchObject({ found: true, pinned: true });
  });

  test("findings group by the judge, or by lines when unjudged, and each cell's overlap is counted", () => {
    const f = (id: string, cell: string, line: number): CellFinding => ({
      id,
      cell,
      file: "math.ts",
      note: { lineStart: line, lineEnd: line, text: id },
    });
    const all = [f("a#0", "a", 10), f("b#0", "b", 12), f("b#1", "b", 40)];
    expect(windowGroups(all).map((g) => g.sort())).toEqual([["a#0", "b#0"], ["b#1"]]);
    const groups = parseGroups({ groups: [["a#0", "b#0", "a#0", "nope"]] }, all)!;
    expect(groups).toEqual([["a#0", "b#0"], ["b#1"]]);
    expect(overlap(groups, all)).toEqual({ a: { issues: 1, unique: 0 }, b: { issues: 2, unique: 1 } });
  });
});

describe("a run", () => {
  test("plans each cell, runs under the cap, judges, and reports; a budget that cuts the same is not run twice", async () => {
    const dir = mergedRepo();
    const evals = mkdtempSync(join(tmpdir(), "crp-evals-"));
    await planted(dir, evals);
    const claude = fakeClaude({
      guide: GUIDE,
      notes: { files: [{ file: "math.ts", summary: "div and mod", notes: [NOTE] }] },
      hits: { hits: [0] },
      groups: { groups: [] },
    });
    const opts = {
      repo: dir,
      evals,
      name: "t",
      cases: ["pr7"],
      models: ["sonnet"],
      batchChars: [100_000, 200_000, 10],
      maxUsd: 0.15,
      judgeModel: "haiku",
    };
    const m = planMatrix(opts);
    expect(m.cells.map((x) => [x.key, x.batches, x.status, x.sameAs ?? null])).toEqual([
      ["sonnet-100k", 1, CellStatus.planned, null],
      ["sonnet-200k", 1, CellStatus.same, "sonnet-100k"],
      ["sonnet-10", 2, CellStatus.planned, null],
    ]);
    const lines: string[] = [];
    await runMatrix({ ...opts, jobs: 1, claude, log: (l) => lines.push(l) }, m);
    const saved = readMatrix(runDir(evals, "t"));
    expect(saved.cells.map((x) => x.status)).toEqual([CellStatus.ran, CellStatus.same, CellStatus.skipped]);
    // One review call, then the bug judge; one finding has nothing to group with.
    expect(saved.spentUsd).toBeCloseTo(0.2);
    expect(saved.judgeUsd).toBeCloseTo(0.1);
    const ran = cellDir(evals, "t", saved.cells[0]!);
    for (const f of ["guide.json", "guide-findings.json", "usage.json", "guide-answered.json"]) expect(existsSync(join(ran, f))).toBe(true);
    const score = JSON.parse(readFileSync(join(ran, SCORE_FILE), "utf8")) as CellScore;
    expect(score.bug).toMatchObject({ found: true, pinned: true });
    expect(JSON.parse(readFileSync(join(ran, "usage.json"), "utf8")).models).toEqual(["claude-fake-1"]);

    const md = writeReport(evals, runDir(evals, "t"));
    expect(md).toContain("| sonnet | 100k | 1 | 1/1 | 1/1 |");
    expect(md).toContain("sonnet-200k (= sonnet-100k)");
    expect(md).toContain("sonnet-10 (skipped");
    expect(existsSync(join(runDir(evals, "t"), "report.json"))).toBe(true);

    // Raising the cap goes on with what was skipped, keeping what ran.
    await runMatrix({ ...opts, maxUsd: 5, jobs: 1, claude, log: (l) => lines.push(l) }, { ...saved, maxUsd: 5 });
    const after = readMatrix(runDir(evals, "t"));
    expect(after.cells.map((x) => x.status)).toEqual([CellStatus.ran, CellStatus.same, CellStatus.ran]);
    expect(sh(dir, "git", "worktree", "list").trim().split("\n")).toHaveLength(1);
  });
});
