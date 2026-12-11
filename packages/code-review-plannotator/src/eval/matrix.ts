// One eval run: every case at every model and batch budget (a cell), each
// a review on a fresh read-only `claude -p` in the case's own checkout,
// its files kept under <evals>/runs/<name>/<case>/<model>-<k>k/. Before
// anything is spent the matrix is planned: each cell's batches (a budget
// that cuts a case the same way as a smaller one is the same cell, not run
// twice) and a rough cost, so a dry run says what a run would cost and the
// cap stops starting cells past it. A cell already on disk is kept, so a
// run cut short goes on where it stopped under the same name.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { claudeAsk } from "../ask";
import { planBatches } from "../batches";
import { patchFor, readFindings, type Finding, type Guide } from "../guide";
import { review, USAGE_FILE, usageOf, writeReview } from "../review";
import { DEFAULT_SET, readCase, type EvalCase } from "./corpus";
import { checkout, gitOk } from "./git";
import {
  BUG_JUDGE_SCHEMA,
  bugJudgePrompt,
  cellNotes,
  excerpts,
  GROUP_SCHEMA,
  groupPrompt,
  JUDGE_SYSTEM,
  namedFiles,
  numberDiff,
  overlap,
  parseGroups,
  parseHits,
  parseRatings,
  plantedFindings,
  RATE_SCHEMA,
  RATE_SYSTEM,
  RatedBy,
  Rating,
  ratePrompt,
  scoreCell,
  windowGroups,
  type CellFinding,
  type CellScore,
  type FileCode,
  type FindingRating,
} from "./score";

// Rating a finding means reading code and deciding whether a claim about
// it holds, which haiku gets wrong more often than the bug judge's matching.
export const RATE_MODEL = "sonnet";

export const RUNS_DIR = "runs";
export const MATRIX_FILE = "matrix.json";
export const SCORE_FILE = "score.json";
export const ANSWERED_FILE = "guide-answered.json";
export const GROUPS_FILE = "groups.json";

export const CellStatus = {
  planned: "planned",
  ran: "ran",
  same: "same",
  skipped: "skipped",
  error: "error",
} as const;
export type CellStatus = (typeof CellStatus)[keyof typeof CellStatus];

export interface Cell {
  case: string;
  // `<model>-<k>k`: the cell's directory under its case.
  key: string;
  model: string;
  batchChars: number;
  batches: number;
  // Diff characters the cell's prompts carry.
  chars: number;
  estimateUsd: number;
  // The cell whose plan this one's equals: not run, its results stand.
  sameAs?: string;
  status: CellStatus;
  costUsd?: number;
  ms?: number;
  error?: string;
}

export interface Matrix {
  name: string;
  startedAt: string;
  // The commit the harness and the guide's instructions ran from.
  harness: string;
  models: string[];
  batchChars: number[];
  maxUsd: number;
  judgeModel: string | null;
  // The model that rates each finding against the code (absent: none did).
  rateModel?: string | null;
  // The corpus set the cases are from (<evals>/corpus/<set>/).
  corpus: string;
  cases: string[];
  cells: Cell[];
  judgeUsd: number;
  spentUsd: number;
}

// Rough dollars per call and per 1k diff characters, before any run has
// calibrated them: a call carries claude's own prompt and the skill, then
// reads files around the diff.
const PRIOR: Record<string, { call: number; kchars: number }> = {
  haiku: { call: 0.01, kchars: 0.0005 },
  sonnet: { call: 0.08, kchars: 0.004 },
  opus: { call: 0.16, kchars: 0.008 },
};

function prior(model: string) {
  const m = model.toLowerCase();
  return PRIOR[Object.keys(PRIOR).find((k) => m.includes(k)) ?? "opus"]!;
}

export function rawEstimate(
  model: string,
  calls: number,
  chars: number,
): number {
  const p = prior(model);
  return p.call * calls + (p.kchars * chars) / 1000;
}

// Per model, what earlier runs actually cost over what they were estimated
// at, to scale this run's estimates by.
export function calibration(evals: string): Record<string, number> {
  const root = join(evals, RUNS_DIR);
  if (!existsSync(root)) {
    return {};
  }
  const sums: Record<string, { est: number; cost: number }> = {};
  for (const name of readdirSync(root)) {
    const file = join(root, name, MATRIX_FILE);
    if (!existsSync(file)) {
      continue;
    }
    const m = JSON.parse(readFileSync(file, "utf8")) as Matrix;
    for (const c of m.cells) {
      if (c.status !== CellStatus.ran || !c.costUsd) {
        continue;
      }
      const s = (sums[c.model] ??= { est: 0, cost: 0 });
      s.est += rawEstimate(c.model, c.batches > 1 ? c.batches + 1 : 1, c.chars);
      s.cost += c.costUsd;
    }
  }
  return Object.fromEntries(
    Object.entries(sums)
      .filter(([, s]) => s.est > 0)
      .map(([k, s]) => [k, s.cost / s.est]),
  );
}

export function budgetLabel(chars: number): string {
  return chars % 1000 === 0 ? `${chars / 1000}k` : String(chars);
}

export function cellKey(model: string, batchChars: number): string {
  return `${model.replace(/[^\w.-]/g, "_")}-${budgetLabel(batchChars)}`;
}

export function runDir(evals: string, name: string): string {
  return join(evals, RUNS_DIR, name);
}

export function cellDir(
  evals: string,
  name: string,
  cell: Pick<Cell, "case" | "key">,
): string {
  return join(runDir(evals, name), cell.case, cell.key);
}

export interface RunOptions {
  repo: string;
  evals: string;
  name: string;
  cases: string[];
  models: string[];
  batchChars: number[];
  maxUsd: number;
  judgeModel: string | null;
  // Rates each finding against the code; null rates none.
  rateModel: string | null;
  corpus: string;
  jobs: number;
  claude?: string;
  log: (line: string) => void;
}

function loadCase(
  evals: string,
  set: string,
  id: string,
): { case: EvalCase; patch: string } {
  const got = readCase(evals, set, id);
  if (!got) {
    throw new Error(`no case ${id} in ${evals}/corpus/${set}`);
  }
  return got;
}

// Every cell, its batches and its estimate, from the cases' checkouts. No
// model is called.
export function planMatrix(
  opts: Omit<RunOptions, "jobs" | "log" | "claude">,
): Matrix {
  const calib = calibration(opts.evals);
  const cells: Cell[] = [];
  for (const id of opts.cases) {
    const { case: c, patch } = loadCase(opts.evals, opts.corpus, id);
    const co = checkout(opts.repo, c.merge, patch);
    try {
      const p = patchFor(co.dir, c.base);
      if ("error" in p) {
        throw new Error(`${id}: ${p.error}`);
      }
      const seen = new Map<string, number>();
      for (const budget of opts.batchChars) {
        const plan = planBatches(p, co.dir, { budget });
        const signature = JSON.stringify(
          plan.batches.map((b) => b.map((f) => f.file)),
        );
        const twin = seen.get(signature);
        if (twin === undefined) {
          seen.set(signature, budget);
        }
        const chars = plan.batches
          .flat()
          .reduce((n, f) => n + f.text.length, 0);
        const calls = plan.batches.length > 1 ? plan.batches.length + 1 : 1;
        for (const model of opts.models) {
          const raw = rawEstimate(model, calls, chars);
          cells.push({
            case: id,
            key: cellKey(model, budget),
            model,
            batchChars: budget,
            batches: plan.batches.length,
            chars,
            estimateUsd: twin === undefined ? raw * (calib[model] ?? 1) : 0,
            ...(twin !== undefined ? { sameAs: cellKey(model, twin) } : {}),
            status: twin !== undefined ? CellStatus.same : CellStatus.planned,
          });
        }
      }
    } finally {
      co.close();
    }
  }
  return {
    name: opts.name,
    startedAt: new Date().toISOString(),
    harness: Bun.spawnSync([
      "git",
      "-C",
      opts.repo,
      "rev-parse",
      "--short",
      "HEAD",
    ])
      .stdout.toString()
      .trim(),
    models: opts.models,
    batchChars: opts.batchChars,
    maxUsd: opts.maxUsd,
    judgeModel: opts.judgeModel,
    rateModel: opts.rateModel,
    corpus: opts.corpus,
    cases: opts.cases,
    cells,
    judgeUsd: 0,
    spentUsd: 0,
  };
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson<T>(file: string): T | null {
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as T)
    : null;
}

export function saveMatrix(evals: string, m: Matrix): void {
  mkdirSync(runDir(evals, m.name), { recursive: true });
  writeJson(join(runDir(evals, m.name), MATRIX_FILE), m);
}

export function readMatrix(dir: string): Matrix {
  const m = readJson<Matrix>(join(dir, MATRIX_FILE));
  if (!m) {
    throw new Error(`no ${MATRIX_FILE} in ${dir}`);
  }
  // Runs from before corpus sets are of the first set.
  return { ...m, corpus: m.corpus ?? DEFAULT_SET.added };
}

// Runs are committed, and a call's denied commands and notes can name the
// machine's home or the case's temporary checkout: those become `~` and
// `<tmp>`. macOS reaches its temp dir through /private too.
export function redact(text: string, home = homedir(), tmp = tmpdir()): string {
  const roots: [string, string][] = [
    [`/private${tmp}`, "<tmp>"],
    [tmp, "<tmp>"],
    [home, "~"],
  ];
  let out = text;
  for (const [root, as] of roots) {
    if (root.length > 1) {
      out = out.split(root.replace(/\/$/, "")).join(as);
    }
  }
  return out;
}

export function redactDir(dir: string): void {
  if (!existsSync(dir)) {
    return;
  }
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) {
      continue;
    }
    const file = join(dir, name);
    const text = readFileSync(file, "utf8");
    const clean = redact(text);
    if (clean !== text) {
      writeFileSync(file, clean);
    }
  }
}

interface UsageFile {
  total: { costUsd: number; ms: number };
}

// One cell's review, its files written; what it cost.
async function runCell(
  opts: RunOptions,
  m: Matrix,
  cell: Cell,
  c: EvalCase,
  cwd: string,
): Promise<void> {
  const dir = cellDir(opts.evals, m.name, cell);
  const kept = readJson<UsageFile>(join(dir, USAGE_FILE));
  if (kept) {
    cell.status = CellStatus.ran;
    cell.costUsd = kept.total.costUsd;
    cell.ms = kept.total.ms;
    opts.log(`${cell.case} ${cell.key}: kept from an earlier pass`);
    return;
  }
  const claude = claudeAsk({ cwd, model: cell.model, claude: opts.claude });
  opts.log(
    `${cell.case} ${cell.key}: ${cell.batches} batch${cell.batches === 1 ? "" : "es"}...`,
  );
  try {
    const ran = await review({
      cwd,
      ask: claude.ask,
      base: c.base,
      batchChars: cell.batchChars,
      pr: c.pr ? String(c.pr) : undefined,
    });
    if ("error" in ran) {
      throw new Error(ran.error);
    }
    writeReview(
      dir,
      ran,
      usageOf(ran, claude, { model: cell.model, batchChars: cell.batchChars }),
    );
    writeJson(join(dir, ANSWERED_FILE), ran.answered);
    cell.status = CellStatus.ran;
  } catch (err) {
    cell.status = CellStatus.error;
    cell.error = err instanceof Error ? err.message : String(err);
    mkdirSync(dir, { recursive: true });
    writeJson(join(dir, "error.json"), {
      error: cell.error,
      calls: claude.calls,
    });
  }
  redactDir(dir);
  const total = claude.total();
  cell.costUsd = total.costUsd;
  cell.ms = total.ms;
  opts.log(
    `${cell.case} ${cell.key}: ${cell.status === CellStatus.ran ? "done" : `failed: ${cell.error}`} ($${total.costUsd.toFixed(3)}, ${Math.round(total.ms / 1000)}s)`,
  );
}

// The judge's work on one case: the bugs in each cell, each finding rated
// against the case's code, then the issues across its cells. Unjudged (no
// judge model, or it failed), the line window stands; unrated, a cell's
// score has no ratings.
type JudgeOptions = Pick<
  RunOptions,
  "repo" | "evals" | "judgeModel" | "rateModel" | "claude" | "log"
>;

// What the rating judge reads for one file: its change and the code around
// the findings, at the reviewed head (the merge with the plant) and, for
// findings on removed lines, at the base.
function fileCode(
  dir: string,
  base: string,
  file: string,
  findings: CellFinding[],
  changed: string[],
): FileCode {
  const range = (f: CellFinding) => ({
    start: f.note.lineStart,
    end: f.note.lineEnd,
  });
  const onHead = findings.filter((f) => f.note.side !== "old").map(range);
  const onBase = findings.filter((f) => f.note.side === "old").map(range);
  const path = join(dir, file);
  const head =
    onHead.length && existsSync(path)
      ? excerpts(readFileSync(path, "utf8"), onHead)
      : "";
  const old = onBase.length ? gitOk(dir, ["show", `${base}:${file}`]) : null;
  const diff = gitOk(dir, ["diff", base, "--", file]) ?? "";
  return {
    file,
    diff: numberDiff(diff),
    head,
    base: old === null ? "" : excerpts(old, onBase),
    others: namedFiles(changed, file, findings).map((other) => ({
      file: other,
      diff: numberDiff(gitOk(dir, ["diff", base, "--", other]) ?? ""),
    })),
  };
}

// Every finding of the case's cells rated, one call per file: id to rating.
async function rateCase(
  opts: JudgeOptions,
  c: EvalCase,
  patch: string,
  all: CellFinding[],
): Promise<{ rated: Map<string, FindingRating>; costUsd: number }> {
  const rated = new Map<string, FindingRating>();
  if (!opts.rateModel || !all.length) {
    return { rated, costUsd: 0 };
  }
  const rater = claudeAsk({
    cwd: opts.repo,
    model: opts.rateModel,
    claude: opts.claude,
    system: RATE_SYSTEM,
    allow: [],
    schema: RATE_SCHEMA,
  });
  const co = checkout(opts.repo, c.merge, patch);
  try {
    const files = [...new Set(all.map((f) => f.file))];
    const changed = (gitOk(co.dir, ["diff", "--name-only", c.base]) ?? "")
      .split("\n")
      .filter(Boolean);
    for (const file of files) {
      const mine = all.filter((f) => f.file === file);
      try {
        const got = parseRatings(
          await rater.json(
            ratePrompt(
              fileCode(co.dir, c.base, file, mine, changed),
              c.bugs,
              mine,
            ),
            `rate ${c.id} ${file}`,
          ),
          mine,
        );
        for (const [id, r] of got) {
          rated.set(id, { ...r, by: RatedBy.judge });
        }
        if (got.size < mine.length) {
          opts.log(
            `${c.id}: ${mine.length - got.size} of ${mine.length} findings on ${file} not rated`,
          );
        }
      } catch (err) {
        opts.log(
          `${c.id}: rating failed on ${file}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } finally {
    co.close();
  }
  return { rated, costUsd: rater.total().costUsd };
}

async function judgeCase(
  opts: JudgeOptions,
  m: Matrix,
  c: EvalCase,
  patch: string,
  cells: Cell[],
): Promise<number> {
  const bugJudge = opts.judgeModel
    ? claudeAsk({
        cwd: opts.repo,
        model: opts.judgeModel,
        claude: opts.claude,
        system: JUDGE_SYSTEM,
        allow: [],
        schema: BUG_JUDGE_SCHEMA,
      })
    : null;
  const groupJudge = opts.judgeModel
    ? claudeAsk({
        cwd: opts.repo,
        model: opts.judgeModel,
        claude: opts.claude,
        system: JUDGE_SYSTEM,
        allow: [],
        schema: GROUP_SCHEMA,
      })
    : null;
  const all: CellFinding[] = [];
  const scored: {
    cell: Cell;
    dir: string;
    answered: Guide;
    findings: Finding[];
    judged: (number[] | null)[];
  }[] = [];
  for (const cell of cells) {
    const dir = cellDir(opts.evals, m.name, cell);
    const answered = readJson<Guide>(join(dir, ANSWERED_FILE));
    const findings = readFindings(dir)?.findings ?? [];
    if (!answered) {
      continue;
    }
    findings.forEach((f, i) =>
      all.push({
        id: `${cell.key}#${i}`,
        cell: cell.key,
        file: f.file,
        note: f.note,
      }),
    );
    const judged: (number[] | null)[] = [];
    const notes = cellNotes(answered, findings);
    for (const bug of c.bugs) {
      let hits: number[] | null = null;
      if (bugJudge && notes.length) {
        try {
          hits = parseHits(
            await bugJudge.json(
              bugJudgePrompt(bug, notes),
              `judge ${cell.case} ${cell.key} ${bug.file}`,
            ),
            notes,
          );
        } catch (err) {
          opts.log(
            `${cell.case} ${cell.key}: judge failed on ${bug.file}, the line window stands: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else if (bugJudge) {
        hits = [];
      }
      judged.push(hits);
    }
    scored.push({ cell, dir, answered, findings, judged });
  }
  const { rated, costUsd: rateUsd } = await rateCase(opts, c, patch, all);
  for (const { cell, dir, answered, findings, judged } of scored) {
    const planted = plantedFindings(
      cellNotes(answered, findings),
      findings,
      judged,
    );
    const ratings = opts.rateModel
      ? findings.map((_, i): FindingRating | null => {
          const r = rated.get(`${cell.key}#${i}`) ?? null;
          if (!planted.has(i)) {
            return r;
          }
          return {
            rating: Rating.bug,
            why: r?.rating === Rating.bug ? r.why : "names a planted bug",
            by: RatedBy.planted,
          };
        })
      : undefined;
    writeJson(
      join(dir, SCORE_FILE),
      scoreCell({
        bugs: c.bugs,
        answered,
        findings,
        judged,
        ratings,
      }) satisfies CellScore,
    );
    redactDir(dir);
  }
  let groups: string[][] | null = null;
  let by = "window";
  if (groupJudge && all.length > 1) {
    try {
      groups = parseGroups(
        await groupJudge.json(groupPrompt(all), `group ${c.id}`),
        all,
      );
      by = opts.judgeModel!;
    } catch (err) {
      opts.log(
        `${c.id}: grouping failed, the line window stands: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  groups ??= windowGroups(all);
  writeJson(join(runDir(opts.evals, m.name), c.id, GROUPS_FILE), {
    by,
    groups,
    overlap: overlap(groups, all),
    findings: all,
  });
  redactDir(join(runDir(opts.evals, m.name), c.id));
  return (
    (bugJudge?.total().costUsd ?? 0) +
    (groupJudge?.total().costUsd ?? 0) +
    rateUsd
  );
}

// Judge every cell that ran again from its files, with no review run again:
// after the scoring changed. What it costs is added to the run's spend; no
// case starts once this pass has spent `maxUsd`.
export async function rejudgeMatrix(
  opts: JudgeOptions & { maxUsd: number },
  m: Matrix,
): Promise<Matrix> {
  let spent = 0;
  for (const id of m.cases) {
    const { case: c, patch } = loadCase(opts.evals, m.corpus, id);
    const ran = m.cells.filter(
      (x) => x.case === id && x.status === CellStatus.ran,
    );
    if (!ran.length) {
      continue;
    }
    if (spent >= opts.maxUsd) {
      opts.log(`${id}: not judged, this pass spent its $${opts.maxUsd}`);
      continue;
    }
    const cost = await judgeCase(opts, m, c, patch, ran);
    spent += cost;
    m.judgeUsd += cost;
    m.spentUsd += cost;
    opts.log(`${id}: judged again ($${cost.toFixed(4)})`);
  }
  m.judgeModel = opts.judgeModel;
  m.rateModel = opts.rateModel;
  saveMatrix(opts.evals, m);
  return m;
}

// Run the planned matrix, case by case, `jobs` cells at a time, starting no
// cell whose estimate would take the spend past the cap.
export async function runMatrix(opts: RunOptions, m: Matrix): Promise<Matrix> {
  saveMatrix(opts.evals, m);
  for (const id of m.cases) {
    const { case: c, patch } = loadCase(opts.evals, m.corpus, id);
    const cells = m.cells.filter((x) => x.case === id);
    const todo = cells.filter(
      (x) => x.status !== CellStatus.ran && x.status !== CellStatus.same,
    );
    const co = checkout(opts.repo, c.merge, patch);
    let reserved = 0;
    try {
      const next = async (): Promise<void> => {
        const cell = todo.shift();
        if (!cell) {
          return;
        }
        const kept = existsSync(
          join(cellDir(opts.evals, m.name, cell), USAGE_FILE),
        );
        if (!kept && m.spentUsd + reserved + cell.estimateUsd > m.maxUsd) {
          cell.status = CellStatus.skipped;
          cell.error = `the cap ($${m.maxUsd}) would be passed`;
          opts.log(`${cell.case} ${cell.key}: skipped, ${cell.error}`);
        } else {
          reserved += cell.estimateUsd;
          await runCell(opts, m, cell, c, co.dir);
          reserved -= cell.estimateUsd;
          if (!kept) {
            m.spentUsd += cell.costUsd ?? 0;
          }
          saveMatrix(opts.evals, m);
        }
        return next();
      };
      await Promise.all(
        Array.from({ length: Math.max(1, opts.jobs) }, () => next()),
      );
    } finally {
      co.close();
    }
    const ran = cells.filter((x) => x.status === CellStatus.ran);
    if (ran.length) {
      const cost = await judgeCase(opts, m, c, patch, ran);
      m.judgeUsd += cost;
      m.spentUsd += cost;
    }
    saveMatrix(opts.evals, m);
  }
  return m;
}
