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
import { normalScore, type CellScore } from "./score";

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
  meanUnique: number;
  costUsd: number;
  meanSeconds: number;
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
  overlap: Record<string, { issues: number; unique: number }>;
}

function readJson<T>(file: string): T | null {
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as T)
    : null;
}

export function cellRows(evals: string, m: Matrix): CellRow[] {
  return m.cells.map((cell) => {
    const source: Cell = cell.sameAs
      ? (m.cells.find((x) => x.case === cell.case && x.key === cell.sameAs) ??
        cell)
      : cell;
    const dir = cellDir(evals, m.name, source);
    const usage =
      source.status === CellStatus.ran
        ? readJson<Usage>(join(dir, USAGE_FILE))
        : null;
    const raw = usage ? readJson<CellScore>(join(dir, SCORE_FILE)) : null;
    const score = raw ? normalScore(raw) : null;
    const b = score?.bugs ?? [];
    const groups = readJson<Groups>(
      join(runDir(evals, m.name), cell.case, GROUPS_FILE),
    );
    const o = groups?.overlap[source.key];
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
      out.push({
        model,
        batchChars,
        cases: mine.length,
        bugs: sum((r) => r.bugs),
        found: sum((r) => r.found),
        pinned: sum((r) => r.pinned),
        meanFindings: mean(mine.map((r) => r.findings)),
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

const of = (n: number | null, total: number | null) =>
  n === null ? "–" : `${n}/${total}`;
const usd = (n: number) => `$${n.toFixed(3)}`;
const k = (n: number) => `${Math.round(n / 1000)}k`;

function table(head: string[], rows: string[][]): string[] {
  return [
    `| ${head.join(" | ")} |`,
    `|${head.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ];
}

export function reportMarkdown(
  m: Matrix,
  cases: EvalCase[],
  rows: CellRow[],
): string {
  const sum = summary(m, rows);
  const lines = [
    `# Eval run ${m.name}`,
    "",
    `Harness ${m.harness}, started ${m.startedAt}. Models ${m.models.join(", ")}; batch budgets ${m.batchChars.map(budgetLabel).join(", ")} diff chars; judge ${m.judgeModel ?? "none (line window only)"}.`,
    `Spent ${usd(m.spentUsd)} of a ${usd(m.maxUsd)} cap (judge ${usd(m.judgeUsd)}).`,
    "",
    `Corpus ${m.corpus}. Found: a note names a planted bug (by the judge; by the line window when unjudged). Pinned: a note that names it is pinned within 3 lines of it. Near: some note is within 3 lines, whatever it says. Unique: issues no other cell of the case raised.`,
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
        s.meanUnique.toFixed(1),
        usd(s.costUsd),
        `${Math.round(s.meanSeconds)}s`,
      ]),
    ),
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
  const md = reportMarkdown(m, cases, rows);
  writeFileSync(join(dir, REPORT_MD), md);
  writeFileSync(
    join(dir, REPORT_JSON),
    `${JSON.stringify({ name: m.name, harness: m.harness, spentUsd: m.spentUsd, summary: summary(m, rows), cells: rows }, null, 2)}\n`,
  );
  return md;
}
