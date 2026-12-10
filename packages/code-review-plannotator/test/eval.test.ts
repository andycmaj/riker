import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  addedLines,
  applyEdit,
  checkPlant,
  listCases,
  listMerges,
  normalCase,
  pickMerges,
  plantCase,
  PlantStyle,
  readCase,
  writeCase,
  type Bug,
  type EditAnswer,
  type EvalCase,
  type Merge,
} from "../src/eval/corpus";
import {
  CellStatus,
  cellDir,
  planMatrix,
  readMatrix,
  redact,
  redactDir,
  rejudgeMatrix,
  runDir,
  runMatrix,
  SCORE_FILE,
} from "../src/eval/matrix";
import { groupRating, writeReport } from "../src/eval/report";
import {
  bugJudgePrompt,
  cellNotes,
  countRatings,
  excerpts,
  namedFiles,
  nitRate,
  normalScore,
  numberDiff,
  overlap,
  parseGroups,
  parseRatings,
  plantedFindings,
  precision,
  RatedBy,
  ratePrompt,
  scoreCell,
  windowGroups,
  type CellFinding,
  type CellScore,
  type FindingRating,
} from "../src/eval/score";
import type { Guide } from "../src/guide";
import { repo, sh } from "./support/repo";

const SET = "set";

function gitIn(dir: string) {
  return (...a: string[]) =>
    sh(dir, "git", "-c", "user.email=t@t", "-c", "user.name=t", ...a);
}

// repo()'s feature branch merged into main as GitHub merges a PR.
function mergedRepo(): string {
  const dir = repo();
  const git = gitIn(dir);
  git("checkout", "-q", "main");
  git(
    "merge",
    "-q",
    "--no-ff",
    "feature",
    "-m",
    "Merge pull request #7 from me/div",
    "-m",
    "Add div",
  );
  return dir;
}

// A merged PR that adds a function to each of two files.
function editRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "crp-eval-edit-"));
  const git = gitIn(dir);
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "calc.ts"), "export const ZERO = 0;\n");
  writeFileSync(join(dir, "text.ts"), 'export const SPACE = " ";\n');
  git("add", ".");
  git("commit", "-qm", "base");
  git("checkout", "-qb", "feature");
  writeFileSync(
    join(dir, "calc.ts"),
    "export const ZERO = 0;\n\nexport function clamp(n: number, lo: number, hi: number) {\n  if (n < lo) return lo;\n  if (n > hi) return hi;\n  return n;\n}\n",
  );
  writeFileSync(
    join(dir, "text.ts"),
    'export const SPACE = " ";\n\nexport function initials(name: string) {\n  const parts = name.split(SPACE).filter(Boolean);\n  if (parts.length === 0) return "";\n  return parts.map((p) => p[0]).join("");\n}\n',
  );
  git("commit", "-qam", "clamp and initials");
  git("checkout", "-q", "main");
  git(
    "merge",
    "-q",
    "--no-ff",
    "feature",
    "-m",
    "Merge pull request #9 from me/helpers",
    "-m",
    "Add helpers",
  );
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

const BUG = {
  content: PLANTED,
  bugLine: 10,
  bug: "mod divides by b - 1, not b.",
};

const CALC_EDIT: EditAnswer = {
  line: 5,
  old: "if (n > hi) return hi;",
  new: "if (n >= hi) return lo;",
  bug: "Above hi it returns lo.",
};
const TEXT_EDIT: EditAnswer = {
  line: 5,
  old: 'if (parts.length === 0) return "";',
  new: 'if (parts.length === 1) return "";',
  bug: "One-word names get no initials.",
};

// The planter: calc.ts at once; text.ts first names a line that is not
// there, then the right one.
function planter() {
  const asked: string[] = [];
  const ask = async (prompt: string) => {
    asked.push(prompt);
    if (prompt.includes("changes calc.ts")) {
      return CALC_EDIT;
    }
    return asked.filter((p) => p.includes("changes text.ts")).length === 1
      ? { ...TEXT_EDIT, old: "nope" }
      : TEXT_EDIT;
  };
  return { ask, asked };
}

async function edited(dir: string, evals: string) {
  const merge = listMerges(dir, "main")[0]!;
  const made = await plantCase({
    repo: dir,
    merge,
    ask: planter().ask,
    model: "fake",
    style: PlantStyle.edited,
  });
  if ("error" in made) {
    throw new Error(made.error);
  }
  writeCase(evals, SET, made.case, made.patch);
  return made;
}

// A `claude` for the evals: a review gets `guide` (or, for a batch, notes),
// the judge's schemas get `hits`, `groups` and `ratings`. Each rating
// prompt is kept in rate-prompts.txt beside the binary.
function fakeClaude(answers: {
  guide: unknown;
  notes: unknown;
  hits: unknown;
  groups: unknown;
  ratings?: unknown;
}): string {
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
  result("ratings", answers.ratings ?? { ratings: [] }, true);
  const bin = join(dir, "claude");
  writeFileSync(
    bin,
    `#!/bin/sh
prompt=$(cat)
schema=""; prev=""
for a in "$@"; do [ "$prev" = "--json-schema" ] && schema="$a"; prev="$a"; done
case "$schema" in
  *ratings*) printf '%s\n' "$prompt" >> "${dir}/rate-prompts.txt"; cat "${dir}/ratings.json";;
  *hits*) cat "${dir}/hits.json";;
  *groups*) cat "${dir}/groups.json";;
  *) case "$prompt" in *"job: notes"*) cat "${dir}/notes.json";; *) cat "${dir}/guide.json";; esac;;
esac
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

const NOTE = {
  lineStart: 5,
  lineEnd: 5,
  text: "Above hi this returns lo, not hi.",
};
const GUIDE: Guide = {
  title: "Helpers",
  intent: "clamp and initials.",
  sections: [
    {
      title: "Helpers",
      overview: "",
      diffs: [
        { file: "calc.ts", summary: "clamp", notes: [NOTE] },
        { file: "text.ts", summary: "initials" },
      ],
    },
  ],
  unplacedFiles: [],
};

describe("the corpus", () => {
  test("merges are read with their PR numbers, and picked spread over size", () => {
    const dir = mergedRepo();
    const merges = listMerges(dir, "main");
    expect(merges).toHaveLength(1);
    expect(merges[0]).toMatchObject({ pr: 7, title: "Add div", files: 2 });
    const sized = (chars: number, pr: number): Merge => ({
      sha: String(pr),
      pr,
      title: "",
      chars,
      files: 1,
    });
    const many = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) =>
      sized(n * 10_000, n),
    );
    expect(pickMerges(many, 3).map((m) => m.pr)).toEqual([1, 6, 10]);
    expect(
      pickMerges([sized(1_000, 1), sized(900_000, 2), sized(20_000, 3)], 3).map(
        (m) => m.pr,
      ),
    ).toEqual([3]);
  });

  test("an added plant is kept as a patch over the merge, its bug on a line it added", async () => {
    const dir = mergedRepo();
    const evals = mkdtempSync(join(tmpdir(), "crp-evals-"));
    const merge = listMerges(dir, "main")[0]!;
    const made = await plantCase({
      repo: dir,
      merge,
      ask: async () => BUG,
      model: "fake",
    });
    if ("error" in made) {
      throw new Error(made.error);
    }
    writeCase(evals, SET, made.case, made.patch);
    expect(made.case).toMatchObject({
      id: "pr7",
      pr: 7,
      style: PlantStyle.added,
    });
    expect(made.case.bugs).toEqual([
      { file: "math.ts", line: 10, what: BUG.bug, text: "return a % (b - 1);" },
    ]);
    expect(made.patch).toContain("+export function mod");
    expect(readCase(evals, SET, "pr7")!.patch).toBe(made.patch);
    expect(listCases(evals, SET).map((c) => c.id)).toEqual(["pr7"]);
    expect(sh(dir, "git", "status", "--porcelain")).toBe("");
    expect(sh(dir, "git", "worktree", "list").trim().split("\n")).toHaveLength(
      1,
    );
  });

  test("an added plant whose bug line it did not add, or that does not parse, is refused", () => {
    const patch = "@@ -1,2 +1,3 @@\n a\n+b\n c\n";
    expect(addedLines(patch)).toEqual([2]);
    expect(checkPlant({ ...BUG, bugLine: 3 }, patch, "ts")).toEqual({
      line: 2,
    });
    expect(checkPlant({ ...BUG, bugLine: 9 }, patch, "ts")).toMatchObject({
      error: expect.stringContaining("not a line"),
    });
    expect(
      checkPlant(
        { ...BUG, content: "export function (", bugLine: 2 },
        patch,
        "ts",
      ),
    ).toMatchObject({
      error: expect.stringContaining("does not parse"),
    });
  });

  test("an edited plant rewrites one of the PR's own lines per file, keeping every line where it was", async () => {
    const dir = editRepo();
    const evals = mkdtempSync(join(tmpdir(), "crp-evals-"));
    const made = await edited(dir, evals);
    expect(made.case.style).toBe(PlantStyle.edited);
    expect(made.case.bugs).toEqual([
      {
        file: "calc.ts",
        line: 5,
        what: CALC_EDIT.bug,
        text: "if (n >= hi) return lo;",
        was: "if (n > hi) return hi;",
      },
      {
        file: "text.ts",
        line: 5,
        what: TEXT_EDIT.bug,
        text: 'if (parts.length === 1) return "";',
        was: 'if (parts.length === 0) return "";',
      },
    ]);
    // Two one-line edits: nothing added that the PR did not have.
    expect(made.patch.split("\n").filter((l) => /^[+-][^+-]/.test(l))).toEqual([
      "-  if (n > hi) return hi;",
      "+  if (n >= hi) return lo;",
      '-  if (parts.length === 0) return "";',
      '+  if (parts.length === 1) return "";',
    ]);
    expect(sh(dir, "git", "status", "--porcelain")).toBe("");
  });

  test("an edited plant asks once per file, shows the PR's lines, and stops at the bugs asked for", async () => {
    const dir = editRepo();
    const merge = listMerges(dir, "main")[0]!;
    const p = planter();
    const one = await plantCase({
      repo: dir,
      merge,
      ask: p.ask,
      model: "fake",
      style: PlantStyle.edited,
      bugs: 1,
    });
    if ("error" in one) {
      throw new Error(one.error);
    }
    expect(one.case.bugs.map((b) => b.file)).toEqual(["calc.ts"]);
    expect(p.asked).toHaveLength(1);
    expect(p.asked[0]).toContain(
      'A pull request ("Add helpers") changes calc.ts',
    );
    expect(p.asked[0]).toContain("   5 +   if (n > hi) return hi;");
    expect(p.asked[0]).toContain("   1   export const ZERO = 0;");
  });

  test("an edit off the PR's lines, not matching, several lines, a no-op or unparsable is refused", () => {
    const content = "const a = 1;\n  if (x > 1) return y;\n";
    const ok = {
      line: 2,
      old: "if (x > 1) return y;",
      new: "if (x >= 1) return y;",
      bug: "",
    };
    expect(applyEdit(content, [2], ok, "ts")).toEqual({
      content: "const a = 1;\n  if (x >= 1) return y;\n",
      text: "if (x >= 1) return y;",
      was: "if (x > 1) return y;",
    });
    expect(applyEdit(content, [1], ok, "ts")).toMatchObject({
      error: expect.stringContaining("not one the PR added"),
    });
    expect(
      applyEdit(content, [2], { ...ok, old: "other" }, "ts"),
    ).toMatchObject({ error: expect.stringContaining("is not") });
    expect(applyEdit(content, [2], { ...ok, new: "a\nb" }, "ts")).toMatchObject(
      { error: expect.stringContaining("more than one line") },
    );
    expect(applyEdit(content, [2], { ...ok, new: ok.old }, "ts")).toMatchObject(
      { error: expect.stringContaining("changed nothing") },
    );
    expect(
      applyEdit(content, [2], { ...ok, new: "if (x >" }, "ts"),
    ).toMatchObject({ error: expect.stringContaining("does not parse") });
  });

  test("a case from before several bugs reads as one bug", () => {
    const bug: Bug = { file: "a.ts", line: 3, what: "w", text: "t" };
    const old = {
      id: "pr1",
      pr: 1,
      title: "",
      merge: "",
      base: "",
      chars: 0,
      files: 0,
      plantedBy: "",
      bug,
    } as unknown as EvalCase & { bug: Bug };
    expect(normalCase(old)).toMatchObject({
      style: PlantStyle.added,
      bugs: [bug],
    });
    expect("bug" in normalCase(old)).toBe(false);
  });
});

describe("scoring", () => {
  const bugs: Bug[] = [
    { file: "calc.ts", line: 5, what: "", text: "" },
    { file: "text.ts", line: 5, what: "", text: "" },
  ];

  test("each bug: near by the line window, found by the judge, pinned when a kept note names it there", () => {
    const off = { lineStart: 40, lineEnd: 40, text: "elsewhere" };
    const answered: Guide = {
      ...GUIDE,
      sections: [
        {
          ...GUIDE.sections[0]!,
          diffs: [
            { file: "calc.ts", summary: "", notes: [NOTE, off] },
            { file: "text.ts", summary: "" },
          ],
        },
      ],
    };
    const findings = [{ file: "calc.ts", note: NOTE }];
    const judged = scoreCell({ bugs, answered, findings, judged: [[0], []] });
    expect(judged.findings).toBe(1);
    expect(judged.unpinned).toBe(1);
    expect(judged.bugs.map((b) => [b.file, b.near, b.found, b.pinned])).toEqual(
      [
        ["calc.ts", [0], true, true],
        ["text.ts", [], false, false],
      ],
    );
    // The judge names only the unpinned note: found, not pinned.
    expect(
      scoreCell({ bugs, answered, findings, judged: [[1], []] }).bugs[0],
    ).toMatchObject({ found: true, pinned: false });
    // Unjudged, the window decides.
    expect(
      scoreCell({ bugs, answered, findings, judged: [null, null] }).bugs[0],
    ).toMatchObject({ found: true, pinned: true });
  });

  test("a note naming a bug from another file counts as found, not pinned; the judge sees every note", () => {
    const elsewhere = {
      lineStart: 2,
      lineEnd: 2,
      text: "initials() returns nothing for one-word names",
    };
    const answered: Guide = {
      ...GUIDE,
      sections: [
        {
          ...GUIDE.sections[0]!,
          diffs: [
            { file: "calc.ts", summary: "", notes: [NOTE, elsewhere] },
            { file: "text.ts", summary: "" },
          ],
        },
      ],
    };
    const findings = [
      { file: "calc.ts", note: NOTE },
      { file: "calc.ts", note: elsewhere },
    ];
    const score = scoreCell({ bugs, answered, findings, judged: [[0], [1]] });
    expect(score.notes.map((n) => [n.i, n.file, n.pinned])).toEqual([
      [0, "calc.ts", true],
      [1, "calc.ts", true],
    ]);
    expect(score.bugs[1]).toMatchObject({
      file: "text.ts",
      near: [],
      found: true,
      pinned: false,
    });
    const prompt = bugJudgePrompt(bugs[1]!, score.notes);
    expect(prompt).toContain("[0] calc.ts:5-5:");
    expect(prompt).toContain("[1] calc.ts:2-2: initials()");
  });

  test("a score from before several bugs reads as one bug", () => {
    const old = {
      findings: 1,
      unpinned: 0,
      bug: { near: [0], judged: [0], found: true, pinned: true },
      notes: [],
    };
    const score = normalScore(old as unknown as CellScore);
    expect(score.bugs).toEqual([
      { file: "", line: 0, near: [0], judged: [0], found: true, pinned: true },
    ]);
    expect(score.notes).toEqual([]);
  });

  test("findings group by the judge, or by lines when unjudged, and each cell's overlap is counted", () => {
    const f = (id: string, cell: string, line: number): CellFinding => ({
      id,
      cell,
      file: "math.ts",
      note: { lineStart: line, lineEnd: line, text: id },
    });
    const all = [f("a#0", "a", 10), f("b#0", "b", 12), f("b#1", "b", 40)];
    expect(windowGroups(all).map((g) => g.sort())).toEqual([
      ["a#0", "b#0"],
      ["b#1"],
    ]);
    const groups = parseGroups(
      { groups: [["a#0", "b#0", "a#0", "nope"]] },
      all,
    )!;
    expect(groups).toEqual([["a#0", "b#0"], ["b#1"]]);
    expect(overlap(groups, all)).toEqual({
      a: { issues: 1, unique: 0 },
      b: { issues: 2, unique: 1 },
    });
  });
});

describe("what a run commits", () => {
  test("the home and temp directories are written as ~ and <tmp>, files rewritten in place", () => {
    const text =
      '{"denied":["Bash grep -r x /Users/me/src/riker/node_modules","Read /private/var/t/crp-eval-1/a.ts","Read /var/t/crp-eval-1/b.ts"]}';
    expect(redact(text, "/Users/me", "/var/t/")).toBe(
      '{"denied":["Bash grep -r x ~/src/riker/node_modules","Read <tmp>/crp-eval-1/a.ts","Read <tmp>/crp-eval-1/b.ts"]}',
    );
    const dir = mkdtempSync(join(tmpdir(), "crp-redact-"));
    writeFileSync(
      join(dir, "usage.json"),
      JSON.stringify({ at: join(homedir(), "x") }),
    );
    writeFileSync(join(dir, "plant.patch"), homedir());
    redactDir(dir);
    expect(readFileSync(join(dir, "usage.json"), "utf8")).toBe('{"at":"~/x"}');
    expect(readFileSync(join(dir, "plant.patch"), "utf8")).toBe(homedir());
  });
});

describe("rating findings", () => {
  test("a diff's lines are led by their number in the new file", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -3,3 +3,3 @@ x",
      " keep",
      "-old",
      "+new",
      " tail",
      "\\ No newline at end of file",
    ].join("\n");
    expect(numberDiff(diff).split("\n")).toEqual([
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -3,3 +3,3 @@ x",
      "    3  keep",
      "      -old",
      "    4 +new",
      "    5  tail",
      "\\ No newline at end of file",
    ]);
  });

  test("excerpts number the lines around each range and merge the ones that meet", () => {
    const text = Array.from({ length: 30 }, (_, i) => `l${i + 1}`).join("\n");
    const out = excerpts(
      text,
      [
        { start: 20, end: 20 },
        { start: 3, end: 3 },
        { start: 6, end: 6 },
      ],
      1,
    );
    expect(out.split("\n")).toEqual([
      "    2 l2",
      "    3 l3",
      "    4 l4",
      "    5 l5",
      "    6 l6",
      "    7 l7",
      "  ...",
      "   19 l19",
      "   20 l20",
      "   21 l21",
    ]);
  });

  test("ratings keep known ids once with a known rating; counts give precision and nit rate", () => {
    const f = (id: string): CellFinding => ({
      id,
      cell: id.split("#")[0]!,
      file: "a.ts",
      note: { lineStart: 1, lineEnd: 1, text: id },
    });
    const all = [f("a#0"), f("a#1"), f("b#0")];
    const got = parseRatings(
      {
        ratings: [
          { id: "a#0", rating: "bug", why: "real" },
          { id: "a#0", rating: "nit", why: "again" },
          { id: "a#1", rating: "great", why: "not a rating" },
          { id: "zz#9", rating: "risk", why: "not a finding" },
          { id: "b#0", rating: "nit" },
        ],
      },
      all,
    );
    expect([...got]).toEqual([
      ["a#0", { rating: "bug", why: "real" }],
      ["b#0", { rating: "nit", why: "" }],
    ]);
    const r = (rating: FindingRating["rating"]): FindingRating => ({
      rating,
      why: "",
      by: RatedBy.judge,
    });
    const counts = countRatings([
      r("bug"),
      r("risk"),
      r("nit"),
      r("wrong"),
      null,
    ]);
    expect(counts).toEqual({ rated: 4, bug: 1, risk: 1, nit: 1, wrong: 1 });
    expect(precision(counts)).toBe(0.5);
    expect(nitRate(counts)).toBe(0.25);
    expect(precision(countRatings([null]))).toBeNull();
    expect(groupRating(["nit", "risk", "nit"])).toBe("nit");
    expect(groupRating(["wrong", "risk"])).toBe("risk");
    expect(groupRating([])).toBeNull();
  });

  test("a finding the bug judge hit is a planted one; one only near is not", () => {
    const pinned = { lineStart: 5, lineEnd: 5, text: "returns lo" };
    const other = { lineStart: 6, lineEnd: 6, text: "a name" };
    const answered: Guide = {
      title: "t",
      intent: "",
      unplacedFiles: [],
      sections: [
        {
          title: "s",
          overview: "",
          diffs: [{ file: "calc.ts", summary: "", notes: [pinned, other] }],
        },
      ],
    };
    const findings = [
      { file: "calc.ts", note: other },
      { file: "calc.ts", note: pinned },
    ];
    const notes = cellNotes(answered, findings);
    expect([...plantedFindings(notes, findings, [[0], null])]).toEqual([1]);
    expect([...plantedFindings(notes, findings, [[]])]).toEqual([]);
  });

  test("a finding's other files are the changed ones its text names, by path or name", () => {
    const f: CellFinding = {
      id: "a#0",
      cell: "a",
      file: "src/calc.ts",
      note: {
        lineStart: 1,
        lineEnd: 1,
        text: "The test in calc.test.ts and src/gate.ts:12 expect otherwise.",
      },
    };
    expect(
      namedFiles(
        ["src/calc.ts", "test/calc.test.ts", "src/gate.ts", "src/other.ts"],
        "src/calc.ts",
        [f],
      ),
    ).toEqual(["test/calc.test.ts", "src/gate.ts"]);
  });

  test("the rating prompt carries the file's change, the code around each finding and the known bugs", () => {
    const prompt = ratePrompt(
      {
        file: "calc.ts",
        diff: "@@ -1 +1 @@\n    1 +x",
        head: "    1 x",
        base: "",
        others: [{ file: "calc.test.ts", diff: "    7 +expect(x)" }],
      },
      [{ file: "text.ts", line: 4, what: "drops one-word names", text: "" }],
      [
        {
          id: "opus-100k#2",
          cell: "opus-100k",
          file: "calc.ts",
          note: { lineStart: 1, lineEnd: 2, text: "Bug: x is wrong" },
        },
        {
          id: "opus-100k#3",
          cell: "opus-100k",
          file: "calc.ts",
          note: { lineStart: 9, lineEnd: 9, side: "old", text: "was better" },
        },
      ],
    );
    expect(prompt).toContain("The change to calc.ts");
    expect(prompt).toContain("calc.ts at head, around the findings:");
    expect(prompt).not.toContain("at base");
    expect(prompt).toContain(
      "The change to calc.test.ts, which the findings name:",
    );
    expect(prompt).toContain("- text.ts:4: drops one-word names");
    expect(prompt).toContain("[opus-100k#2] lines 1-2: Bug: x is wrong");
    expect(prompt).toContain("[opus-100k#3] old lines 9-9: was better");
  });
});

describe("a run", () => {
  test("plans each cell, runs under the cap, judges each bug, and reports; a budget that cuts the same is not run twice", async () => {
    const dir = editRepo();
    const evals = mkdtempSync(join(tmpdir(), "crp-evals-"));
    await edited(dir, evals);
    const claude = fakeClaude({
      guide: GUIDE,
      notes: { files: [{ file: "calc.ts", summary: "clamp", notes: [NOTE] }] },
      hits: { hits: [0] },
      groups: { groups: [] },
      ratings: {
        ratings: [
          { id: "sonnet-100k#0", rating: "nit", why: "a style point" },
          { id: "sonnet-10#0", rating: "wrong", why: "misreads it" },
        ],
      },
    });
    const opts = {
      repo: dir,
      evals,
      name: "t",
      corpus: SET,
      cases: ["pr9"],
      models: ["sonnet"],
      batchChars: [100_000, 200_000, 10],
      maxUsd: 0.15,
      judgeModel: "haiku",
      rateModel: "sonnet",
    };
    const m = planMatrix(opts);
    expect(
      m.cells.map((x) => [x.key, x.batches, x.status, x.sameAs ?? null]),
    ).toEqual([
      ["sonnet-100k", 1, CellStatus.planned, null],
      ["sonnet-200k", 1, CellStatus.same, "sonnet-100k"],
      ["sonnet-10", 2, CellStatus.planned, null],
    ]);
    const lines: string[] = [];
    await runMatrix({ ...opts, jobs: 1, claude, log: (l) => lines.push(l) }, m);
    const saved = readMatrix(runDir(evals, "t"));
    expect(saved.corpus).toBe(SET);
    expect(saved.cells.map((x) => x.status)).toEqual([
      CellStatus.ran,
      CellStatus.same,
      CellStatus.skipped,
    ]);
    // One review call, then the judge once per bug (it reads every note, so
    // text.ts is asked too) and the rater once for calc.ts; one finding has
    // nothing to group with.
    expect(saved.spentUsd).toBeCloseTo(0.4);
    expect(saved.judgeUsd).toBeCloseTo(0.3);
    expect(saved.rateModel).toBe("sonnet");
    const ran = cellDir(evals, "t", saved.cells[0]!);
    for (const f of [
      "guide.json",
      "guide-findings.json",
      "usage.json",
      "guide-answered.json",
    ]) {
      expect(existsSync(join(ran, f))).toBe(true);
    }
    const score = JSON.parse(
      readFileSync(join(ran, SCORE_FILE), "utf8"),
    ) as CellScore;
    expect(score.bugs.map((b) => [b.file, b.found, b.pinned])).toEqual([
      ["calc.ts", true, true],
      // The fake judge names calc.ts's note for text.ts's bug too: found
      // on another file, not pinned.
      ["text.ts", true, false],
    ]);
    expect(
      JSON.parse(readFileSync(join(ran, "usage.json"), "utf8")).models,
    ).toEqual(["claude-fake-1"]);
    // The rater called it a nit, but the bug judge says it names the
    // planted bug: a bug.
    expect(score.ratings).toEqual([
      { rating: "bug", why: "names a planted bug", by: "planted" },
    ]);
    const prompt = readFileSync(join(claude, "..", "rate-prompts.txt"), "utf8");
    expect(prompt).toContain("The change to calc.ts");
    expect(prompt).toContain("    5 +  if (n >= hi) return lo;");
    expect(prompt).toContain("[sonnet-100k#0] lines 5-5: Above hi");
    expect(prompt).toContain("- text.ts:5: One-word names get no initials.");

    const md = writeReport(evals, runDir(evals, "t"));
    expect(md).toContain(
      "| sonnet | 100k | 1 | 2/2 | 1/2 | 1.0 | 1 | 0 | 0 | 0 | 100% | 0% |",
    );
    expect(md).toContain("sonnet-200k (= sonnet-100k)");
    expect(md).toContain("sonnet-10 (skipped");
    expect(md).toContain(
      '2. `text.ts:5` `if (parts.length === 1) return "";`: One-word names get no initials.',
    );
    expect(md).toContain("| bug | sonnet-100k | sonnet-200k |");
    expect(md).toContain("| 2 | found | found |");
    expect(existsSync(join(runDir(evals, "t"), "report.json"))).toBe(true);

    // Raising the cap goes on with what was skipped, keeping what ran.
    await runMatrix(
      { ...opts, maxUsd: 5, jobs: 1, claude, log: (l) => lines.push(l) },
      { ...saved, maxUsd: 5 },
    );
    const after = readMatrix(runDir(evals, "t"));
    expect(after.cells.map((x) => x.status)).toEqual([
      CellStatus.ran,
      CellStatus.same,
      CellStatus.ran,
    ]);
    expect(sh(dir, "git", "worktree", "list").trim().split("\n")).toHaveLength(
      1,
    );

    // Judged again from the files: every bug of each ran cell (the judge
    // sees every note, so text.ts is asked too) and the grouping; no review.
    // Both cells' findings on calc.ts are rated in one call.
    const before = after.spentUsd;
    const judgedAgain = await rejudgeMatrix(
      {
        repo: dir,
        evals,
        judgeModel: "haiku",
        rateModel: "sonnet",
        maxUsd: 10,
        claude,
        log: () => {},
      },
      after,
    );
    expect(judgedAgain.spentUsd - before).toBeCloseTo(0.6);
    expect(readMatrix(runDir(evals, "t")).spentUsd).toBeCloseTo(
      judgedAgain.spentUsd,
    );
  });
});
