// A run's report, rebuilt from its files: report.json (one row per cell, and
// one per model and budget over every case) and report.md (the same as
// tables, for reading in the repo). A cell whose plan equals another's
// takes that cell's results, marked as such.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { USAGE_FILE } from "../review";
import { readCase, type EvalCase } from "./corpus";
import {
  budgetLabel,
  CellStatus,
  cellDir,
  GROUPS_FILE,
  readMatrix,
  runDir,
  SCORE_FILE,
  type Cell,
  type Matrix,
} from "./matrix";
import {
  countRatings,
  nitRate,
  normalScore,
  precision,
  RATINGS,
  type CellFinding,
  type CellScore,
  type FindingRating,
  type Rating,
  type RatingCounts,
} from "./score";

export const REPORT_MD = "report.md";
export const REPORT_JSON = "report.json";

export interface CellRow {
  case: string;
  key: string;
  model: string;
  batchChars: number;
  status: CellStatus;
  sameAs?: string;
  error?: string;
  batches: number;
  calls: number;
  findings: number;
  unpinned: number;
  // Of the case's planted bugs; null when the cell has no score.
  bugs: number | null;
  found: number | null;
  pinned: number | null;
  near: number | null;
  // Per bug: pinned, found, near or missed.
  marks: string[];
  // The findings by rating; null when the cell was not rated.
  ratings: RatingCounts | null;
  precision: number | null;
  nitRate: number | null;
  issues: number | null;
  unique: number | null;
  costUsd: number;
  ms: number;
  inputTokens: number;
  outputTokens: number;
}

export interface SummaryRow {
  model: string;
  batchChars: number;
  cases: number;
  bugs: number;
  found: number;
  pinned: number;
  meanFindings: number;
  // Over the cases that were rated; null when none were.
  ratings: RatingCounts | null;
  precision: number | null;
  nitRate: number | null;
  meanUnique: number;
  costUsd: number;
  meanSeconds: number;
}

// Issues (the judge's groups across a case's cells) that only one model's
// cells raised, each rated as most of its rated findings are.
export interface ModelOnlyRow {
  model: string;
  issues: number;
  rated: RatingCounts;
  precision: number | null;
}

interface Usage {
  total: {
    calls: number;
    costUsd: number;
    ms: number;
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
  };
}

interface Groups {
  groups: string[][];
  overlap: Record<string, { issues: number; unique: number }>;
  findings: CellFinding[];
}

function readJson<T>(file: string): T | null {
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as T)
    : null;
}

function sourceOf(m: Matrix, cell: Cell): Cell {
  return cell.sameAs
    ? (m.cells.find((x) => x.case === cell.case && x.key === cell.sameAs) ??
        cell)
    : cell;
}

function scoreOf(evals: string, m: Matrix, cell: Cell): CellScore | null {
  if (cell.status !== CellStatus.ran) {
    return null;
  }
  const raw = readJson<CellScore>(
    join(cellDir(evals, m.name, cell), SCORE_FILE),
  );
  return raw ? normalScore(raw) : null;
}

export function cellRows(evals: string, m: Matrix): CellRow[] {
  return m.cells.map((cell) => {
    const source = sourceOf(m, cell);
    const dir = cellDir(evals, m.name, source);
    const usage =
      source.status === CellStatus.ran
        ? readJson<Usage>(join(dir, USAGE_FILE))
        : null;
    const score = usage ? scoreOf(evals, m, source) : null;
    const b = score?.bugs ?? [];
    const groups = readJson<Groups>(
      join(runDir(evals, m.name), cell.case, GROUPS_FILE),
    );
    const o = groups?.overlap[source.key];
    const ratings = score?.ratings ? countRatings(score.ratings) : null;
    return {
      case: cell.case,
      key: cell.key,
      model: cell.model,
      batchChars: cell.batchChars,
      status: cell.sameAs ? CellStatus.same : cell.status,
      ...(cell.sameAs ? { sameAs: cell.sameAs } : {}),
      ...(cell.error ? { error: cell.error } : {}),
      batches: cell.batches,
      calls: usage?.total.calls ?? 0,
      findings: score?.findings ?? 0,
      unpinned: score?.unpinned ?? 0,
      bugs: score ? b.length : null,
      found: score ? b.filter((x) => x.found).length : null,
      pinned: score ? b.filter((x) => x.pinned).length : null,
      near: score ? b.filter((x) => x.near.length > 0).length : null,
      marks: b.map((x) =>
        x.pinned
          ? "pinned"
          : x.found
            ? "found"
            : x.near.length
              ? "near"
              : "missed",
      ),
      ratings,
      precision: ratings ? precision(ratings) : null,
      nitRate: ratings ? nitRate(ratings) : null,
      issues: usage ? (o?.issues ?? 0) : null,
      unique: usage ? (o?.unique ?? 0) : null,
      costUsd: usage?.total.costUsd ?? 0,
      ms: usage?.total.ms ?? 0,
      inputTokens: usage
        ? usage.total.inputTokens +
          usage.total.cacheReadTokens +
          usage.total.cacheWriteTokens
        : 0,
      outputTokens: usage?.total.outputTokens ?? 0,
    };
  });
}

const mean = (xs: number[]) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;

function addCounts(cs: RatingCounts[]): RatingCounts | null {
  if (!cs.length) {
    return null;
  }
  const out: RatingCounts = { rated: 0, bug: 0, risk: 0, nit: 0, wrong: 0 };
  for (const c of cs) {
    out.rated += c.rated;
    for (const r of RATINGS) {
      out[r] += c[r];
    }
  }
  return out;
}

// Over every case a model and budget has a result for (its own or its twin's).
export function summary(m: Matrix, rows: CellRow[]): SummaryRow[] {
  const out: SummaryRow[] = [];
  for (const model of m.models) {
    for (const batchChars of m.batchChars) {
      const mine = rows.filter(
        (r) =>
          r.model === model && r.batchChars === batchChars && r.bugs !== null,
      );
      const sum = (f: (r: CellRow) => number | null) =>
        mine.reduce((n, r) => n + (f(r) ?? 0), 0);
      const ratings = addCounts(
        mine.flatMap((r) => (r.ratings ? [r.ratings] : [])),
      );
      out.push({
        model,
        batchChars,
        cases: mine.length,
        bugs: sum((r) => r.bugs),
        found: sum((r) => r.found),
        pinned: sum((r) => r.pinned),
        meanFindings: mean(mine.map((r) => r.findings)),
        ratings,
        precision: ratings ? precision(ratings) : null,
        nitRate: ratings ? nitRate(ratings) : null,
        meanUnique: mean(mine.map((r) => r.unique ?? 0)),
        // A twin's cost was spent once, by the cell that ran.
        costUsd: mine
          .filter((r) => r.status !== CellStatus.same)
          .reduce((n, r) => n + r.costUsd, 0),
        meanSeconds: mean(mine.map((r) => r.ms / 1000)),
      });
    }
  }
  return out;
}

// The rating most of a group's rated findings have; a tie goes to the
// rating listed first in RATINGS (bug before risk before nit before wrong).
export function groupRating(ratings: Rating[]): Rating | null {
  let best: Rating | null = null;
  let most = 0;
  for (const r of RATINGS) {
    const n = ratings.filter((x) => x === r).length;
    if (n > most) {
      best = r;
      most = n;
    }
  }
  return best;
}

// Per model: the issues no other model's cell raised, rated.
export function modelOnly(evals: string, m: Matrix): ModelOnlyRow[] {
  if (m.models.length < 2) {
    return [];
  }
  const rows = new Map<string, ModelOnlyRow>(
    m.models.map((model) => [
      model,
      {
        model,
        issues: 0,
        rated: { rated: 0, bug: 0, risk: 0, nit: 0, wrong: 0 },
        precision: null,
      },
    ]),
  );
  for (const id of m.cases) {
    const groups = readJson<Groups>(
      join(runDir(evals, m.name), id, GROUPS_FILE),
    );
    if (!groups) {
      continue;
    }
    const cells = new Map(
      m.cells.filter((c) => c.case === id).map((c) => [c.key, c]),
    );
    const ratings = new Map<string, (FindingRating | null)[]>();
    for (const [key, cell] of cells) {
      const r = scoreOf(evals, m, cell)?.ratings;
      if (r) {
        ratings.set(key, r);
      }
    }
    const cellOf = new Map(groups.findings.map((f) => [f.id, f.cell]));
    for (const g of groups.groups) {
      const models = new Set(
        g.map((fid) => cells.get(cellOf.get(fid) ?? "")?.model),
      );
      const [model] = models;
      const row = model ? rows.get(model) : undefined;
      if (models.size !== 1 || !row) {
        continue;
      }
      row.issues++;
      const rated = g.flatMap((fid) => {
        const [key, i] = fid.split("#");
        const r = ratings.get(key ?? "")?.[Number(i)];
        return r ? [r.rating] : [];
      });
      const r = groupRating(rated);
      if (r) {
        row.rated.rated++;
        row.rated[r]++;
      }
    }
  }
  return [...rows.values()].map((r) => ({
    ...r,
    precision: precision(r.rated),
  }));
}

const of = (n: number | null, total: number | null) =>
  n === null ? "–" : `${n}/${total}`;
const usd = (n: number) => `$${n.toFixed(3)}`;
const k = (n: number) => `${Math.round(n / 1000)}k`;
const pct = (n: number | null) =>
  n === null ? "–" : `${Math.round(n * 100)}%`;
const brnw = (c: RatingCounts | null) =>
  c ? RATINGS.map((r) => String(c[r])).join("/") : "–";

function table(head: string[], rows: string[][]): string[] {
  return [
    `| ${head.join(" | ")} |`,
    `|${head.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ];
}

function modelOnlyLines(rows: ModelOnlyRow[]): string[] {
  if (!rows.length || rows.every((r) => !r.issues)) {
    return [];
  }
  return [
    "",
    "## Issues only one model raised",
    "",
    "Issues (findings grouped across a case's cells) no cell of another model raised, each rated as most of its findings are. What reading one model's extra findings buys.",
    "",
    ...table(
      ["model", "issues", "bug", "risk", "nit", "wrong", "precision"],
      rows.map((r) => [
        r.model,
        String(r.issues),
        ...RATINGS.map((x) => String(r.rated[x])),
        pct(r.precision),
      ]),
    ),
  ];
}

export function reportMarkdown(
  m: Matrix,
  cases: EvalCase[],
  rows: CellRow[],
  only: ModelOnlyRow[] = [],
): string {
  const sum = summary(m, rows);
  const lines = [
    `# Eval run ${m.name}`,
    "",
    `Harness ${m.harness}, started ${m.startedAt}. Models ${m.models.join(", ")}; batch budgets ${m.batchChars.map(budgetLabel).join(", ")} diff chars; judge ${m.judgeModel ?? "none (line window only)"}; rater ${m.rateModel ?? "none"}.`,
    `Spent ${usd(m.spentUsd)} of a ${usd(m.maxUsd)} cap (judge ${usd(m.judgeUsd)}).`,
    "",
    `Corpus ${m.corpus}. Found: a note names a planted bug (by the judge; by the line window when unjudged). Pinned: a note that names it is pinned within 3 lines of it. Near: some note is within 3 lines, whatever it says. Bug, risk, nit, wrong: each finding rated against the code by the rater (one that names a planted bug is a bug). Precision: (bug + risk) / rated. Unique: issues no other cell of the case raised.`,
    "",
    "## By model and batch budget",
    "",
    ...table(
      [
        "model",
        "budget",
        "cases",
        "bugs found",
        "pinned",
        "findings (mean)",
        "bug",
        "risk",
        "nit",
        "wrong",
        "precision",
        "nit rate",
        "unique (mean)",
        "cost",
        "time (mean)",
      ],
      sum.map((s) => [
        s.model,
        budgetLabel(s.batchChars),
        String(s.cases),
        `${s.found}/${s.bugs}`,
        `${s.pinned}/${s.bugs}`,
        s.meanFindings.toFixed(1),
        ...RATINGS.map((r) => (s.ratings ? String(s.ratings[r]) : "–")),
        pct(s.precision),
        pct(s.nitRate),
        s.meanUnique.toFixed(1),
        usd(s.costUsd),
        `${Math.round(s.meanSeconds)}s`,
      ]),
    ),
    ...modelOnlyLines(only),
  ];
  for (const c of cases) {
    const mine = rows.filter((r) => r.case === c.id);
    lines.push(
      "",
      `## ${c.id}: ${c.title}`,
      "",
      `${k(c.chars)} diff chars, ${c.files} files. Planted (${c.style}):`,
      "",
      ...c.bugs.map(
        (b, i) => `${i + 1}. \`${b.file}:${b.line}\` \`${b.text}\`: ${b.what}`,
      ),
      "",
      ...table(
        [
          "cell",
          "batches",
          "calls",
          "findings",
          "unpinned",
          "found",
          "pinned",
          "near",
          "bug/risk/nit/wrong",
          "precision",
          "nit rate",
          "issues",
          "unique",
          "cost",
          "tokens in/out",
          "time",
        ],
        mine.map((r) => [
          r.sameAs
            ? `${r.key} (= ${r.sameAs})`
            : r.status === CellStatus.ran || r.status === CellStatus.same
              ? r.key
              : `${r.key} (${r.status}${r.error ? `: ${r.error.slice(0, 60)}` : ""})`,
          String(r.batches),
          String(r.calls),
          String(r.findings),
          String(r.unpinned),
          of(r.found, r.bugs),
          of(r.pinned, r.bugs),
          of(r.near, r.bugs),
          brnw(r.ratings),
          pct(r.precision),
          pct(r.nitRate),
          r.issues === null ? "–" : String(r.issues),
          r.unique === null ? "–" : String(r.unique),
          r.sameAs ? "–" : usd(r.costUsd),
          `${k(r.inputTokens)}/${k(r.outputTokens)}`,
          `${Math.round(r.ms / 1000)}s`,
        ]),
      ),
    );
    const scored = mine.filter((r) => r.marks.length);
    if (c.bugs.length > 1 && scored.length) {
      lines.push(
        "",
        ...table(
          ["bug", ...scored.map((r) => r.key)],
          c.bugs.map((_, i) => [
            String(i + 1),
            ...scored.map((r) => r.marks[i] ?? "–"),
          ]),
        ),
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

// report.md and report.json for the run in `dir`; the Markdown, to print.
export function writeReport(evals: string, dir: string): string {
  const m = readMatrix(dir);
  const cases = m.cases
    .map((id) => readCase(evals, m.corpus, id)?.case)
    .filter((c): c is EvalCase => !!c);
  const rows = cellRows(evals, m);
  const only = modelOnly(evals, m);
  const md = reportMarkdown(m, cases, rows, only);
  writeFileSync(join(dir, REPORT_MD), md);
  writeFileSync(
    join(dir, REPORT_JSON),
    `${JSON.stringify({ name: m.name, harness: m.harness, spentUsd: m.spentUsd, summary: summary(m, rows), modelOnly: only, cells: rows }, null, 2)}\n`,
  );
  return md;
}
