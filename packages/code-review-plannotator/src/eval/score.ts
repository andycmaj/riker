// How a run did against its case. Each planted bug: first by place (a note
// on its file whose lines come within WINDOW of the bug's line), then by a
// judge model reading every note the run wrote (did any say what is wrong,
// wherever it is pinned: a reviewer may name the bug on the file that
// shows it). Each finding: rated against the code it was written on (a real
// bug, a risk, a nit, or wrong), for precision. Across a case's runs: which
// findings raise the same issue, so each run's overlap and gaps can be
// counted.

import type { Finding, Guide, GuideNote } from "../guide";
import type { Bug } from "./corpus";

export const WINDOW = 3;
const NOTE_CHARS = 400;
const RATED_NOTE_CHARS = 800;

export const Rating = {
  bug: "bug",
  risk: "risk",
  nit: "nit",
  wrong: "wrong",
} as const;
export type Rating = (typeof Rating)[keyof typeof Rating];
export const RATINGS: Rating[] = Object.values(Rating);

// Worth the owner's reading: a defect, or a concern a reviewer should weigh.
export const USEFUL: ReadonlySet<Rating> = new Set([Rating.bug, Rating.risk]);

export const RatedBy = { judge: "judge", planted: "planted" } as const;
export type RatedBy = (typeof RatedBy)[keyof typeof RatedBy];

// `planted`: the finding names a planted bug (the bug judge's hit), so it
// is a bug whatever the rating judge said.
export interface FindingRating {
  rating: Rating;
  why: string;
  by: RatedBy;
}

// A note the run wrote: `pinned` when fitting it to the patch kept it (it
// is one of the findings), else the guide held it somewhere no hunk is.
export interface CellNote {
  i: number;
  file: string;
  note: GuideNote;
  pinned: boolean;
}

export interface BugScore {
  file: string;
  line: number;
  // Notes on the bug's file within WINDOW lines of it, whatever they say.
  near: number[];
  // The notes the judge says name the bug, on any file; null when not judged.
  judged: number[] | null;
  // The bug is found when the judge names a note (or, unjudged, one is near).
  found: boolean;
  // Found by a pinned note near the bug's line: what the owner sees on it.
  pinned: boolean;
}

export interface CellScore {
  findings: number;
  // Notes the calls wrote that fitting dropped (no hunk under them).
  unpinned: number;
  // Every note the run wrote, numbered as `near` and `judged` count them.
  notes: CellNote[];
  bugs: BugScore[];
  // One per finding, in guide-findings.json's order; null where the judge
  // gave none. Absent when the cell was not rated.
  ratings?: (FindingRating | null)[];
}

type OldScore = Partial<CellScore> & {
  findings: number;
  unpinned: number;
  bug?: Omit<BugScore, "file" | "line">;
  notes?: CellNote[];
};

// A score.json written before cases held several bugs reads as one.
export function normalScore(raw: OldScore): CellScore {
  if (raw.bugs) {
    return { notes: [], ...raw, bugs: raw.bugs };
  }
  return {
    findings: raw.findings,
    unpinned: raw.unpinned,
    notes: raw.notes ?? [],
    bugs: raw.bug ? [{ file: "", line: 0, ...raw.bug }] : [],
  };
}

function sameNote(a: GuideNote, b: GuideNote): boolean {
  return (
    a.lineStart === b.lineStart && a.lineEnd === b.lineEnd && a.text === b.text
  );
}

// Every note the calls wrote, as answered, with its file.
export function cellNotes(answered: Guide, findings: Finding[]): CellNote[] {
  const out: CellNote[] = [];
  for (const s of answered.sections) {
    for (const d of s.diffs) {
      for (const note of d.notes ?? []) {
        out.push({
          i: out.length,
          file: d.file,
          note,
          pinned: findings.some(
            (f) => f.file === d.file && sameNote(f.note, note),
          ),
        });
      }
    }
  }
  return out;
}

export function isNear(
  note: GuideNote,
  line: number,
  window = WINDOW,
): boolean {
  if (note.side === "old") {
    return false;
  }
  return note.lineStart - window <= line && line <= note.lineEnd + window;
}

export function scoreBug(
  bug: Bug,
  notes: CellNote[],
  judged: number[] | null,
): BugScore {
  const near = notes
    .filter((n) => n.file === bug.file && isNear(n.note, bug.line))
    .map((n) => n.i);
  const named = judged ?? near;
  return {
    file: bug.file,
    line: bug.line,
    near,
    judged,
    found: named.length > 0,
    pinned: named.some((i) => near.includes(i) && notes[i]!.pinned),
  };
}

// `judged[k]` is the judge's hits for bug k; null where it was not judged.
export function scoreCell(opts: {
  bugs: Bug[];
  answered: Guide;
  findings: Finding[];
  judged: (number[] | null)[];
  ratings?: (FindingRating | null)[];
}): CellScore {
  const notes = cellNotes(opts.answered, opts.findings);
  return {
    findings: opts.findings.length,
    unpinned: Math.max(0, notes.length - opts.findings.length),
    notes,
    bugs: opts.bugs.map((bug, k) =>
      scoreBug(bug, notes, opts.judged[k] ?? null),
    ),
    ...(opts.ratings ? { ratings: opts.ratings } : {}),
  };
}

// The findings (by index) that a judged hit on a planted bug names.
export function plantedFindings(
  notes: CellNote[],
  findings: Finding[],
  judged: (number[] | null)[],
): Set<number> {
  const hit = new Set(judged.flatMap((h) => h ?? []));
  const out = new Set<number>();
  findings.forEach((f, i) => {
    if (
      notes.some(
        (n) => hit.has(n.i) && n.file === f.file && sameNote(n.note, f.note),
      )
    ) {
      out.add(i);
    }
  });
  return out;
}

export interface RatingCounts {
  rated: number;
  bug: number;
  risk: number;
  nit: number;
  wrong: number;
}

export function countRatings(
  ratings: readonly (FindingRating | null)[],
): RatingCounts {
  const out: RatingCounts = { rated: 0, bug: 0, risk: 0, nit: 0, wrong: 0 };
  for (const r of ratings) {
    if (r) {
      out.rated++;
      out[r.rating]++;
    }
  }
  return out;
}

// Precision: of the rated findings, the share worth reading; null with none.
export function precision(c: RatingCounts): number | null {
  if (!c.rated) {
    return null;
  }
  return [...USEFUL].reduce((n, r) => n + c[r], 0) / c.rated;
}

export function nitRate(c: RatingCounts): number | null {
  return c.rated ? c.nit / c.rated : null;
}

export const RATE_SCHEMA = {
  type: "object",
  properties: {
    ratings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          rating: { type: "string", enum: RATINGS },
          why: { type: "string" },
        },
        required: ["id", "rating", "why"],
      },
    },
  },
  required: ["ratings"],
} as const;

export const RATE_SYSTEM =
  "You check a code review tool's findings against the code they were written on, like a senior engineer reading each one before passing it to the author. Judge each claim by the code shown, not by how confident it sounds. Answer with the JSON only.";

// A unified diff with each line led by its number in the new file (blank
// for a removed line), so a finding's line numbers can be found in it.
export function numberDiff(diff: string): string {
  const out: string[] = [];
  let line = 0;
  for (const text of diff.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      line = Number(hunk[1]);
      out.push(text);
    } else if (!line || text.startsWith("\\")) {
      out.push(text);
    } else if (text.startsWith("-")) {
      out.push(`      ${text}`);
    } else {
      out.push(`${String(line).padStart(5)} ${text}`);
      line++;
    }
  }
  return out.join("\n");
}

// The lines of `text` around each range, merged where they meet, numbered.
export function excerpts(
  text: string,
  ranges: { start: number; end: number }[],
  around = 15,
): string {
  const lines = text.split("\n");
  const spans = ranges
    .map((r) => ({
      start: Math.max(1, r.start - around),
      end: Math.min(lines.length, r.end + around),
    }))
    .filter((r) => r.start <= r.end)
    .sort((a, b) => a.start - b.start);
  const merged: { start: number; end: number }[] = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s.start <= last.end + 1) {
      last.end = Math.max(last.end, s.end);
    } else {
      merged.push({ ...s });
    }
  }
  return merged
    .map((s) =>
      lines
        .slice(s.start - 1, s.end)
        .map((l, k) => `${String(s.start + k).padStart(5)} ${l}`)
        .join("\n"),
    )
    .join("\n  ...\n");
}

export interface FileCode {
  file: string;
  // The file's change, numbered by numberDiff; "" when it has none.
  diff: string;
  // The file at the reviewed head around the findings; "" when it is gone.
  head: string;
  // The file at the base around old-side findings; "" when none are.
  base: string;
  // Changes to other files the findings name, numbered like `diff`.
  others?: { file: string; diff: string }[];
}

// The case's other changed files a finding's text names, by path or by
// file name: what a claim about a caller or a test needs to be checked.
export function namedFiles(
  changed: string[],
  file: string,
  findings: CellFinding[],
): string[] {
  const text = findings.map((f) => f.note.text).join("\n");
  return changed.filter((other) => {
    if (other === file) {
      return false;
    }
    const name = other.split("/").pop() ?? other;
    return text.includes(other) || text.includes(name);
  });
}

function clipTo(text: string, chars: number): string {
  return text.length > chars
    ? `${text.slice(0, chars)}\n[... cut at ${chars} characters]`
    : text;
}

export function ratePrompt(
  code: FileCode,
  bugs: Bug[],
  findings: CellFinding[],
  maxCodeChars = 40_000,
): string {
  const half = Math.floor(maxCodeChars / 2);
  let left = half;
  const others = (code.others ?? []).flatMap((o) => {
    const diff = clipTo(o.diff, Math.min(left, half / 2));
    left -= diff.length;
    return left > 0 ? [{ file: o.file, diff }] : [];
  });
  return [
    `The change to ${code.file} (unified diff, base to head; each line led by its number in the head file):`,
    "```diff",
    clipTo(code.diff || "(no change to this file)", half),
    "```",
    "",
    ...(code.head
      ? [
          `${code.file} at head, around the findings:`,
          "```",
          clipTo(code.head, half),
          "```",
          "",
        ]
      : []),
    ...(code.base
      ? [
          `${code.file} at base, around the findings on removed lines:`,
          "```",
          clipTo(code.base, half),
          "```",
          "",
        ]
      : []),
    ...others.flatMap((o) => [
      `The change to ${o.file}, which the findings name:`,
      "```diff",
      o.diff,
      "```",
      "",
    ]),
    ...(bugs.length
      ? [
          "Bugs known to be in this change (any file); a finding that names one is a bug:",
          ...bugs.map((b) => `- ${b.file}:${b.line}: ${b.what}`),
          "",
        ]
      : []),
    `Findings a reviewer wrote on ${code.file} (lines in the head file unless marked old):`,
    ...findings.map(
      (f) =>
        `[${f.id}] ${f.note.side === "old" ? "old " : ""}lines ${f.note.lineStart}-${f.note.lineEnd}: ${clipTo(f.note.text, RATED_NOTE_CHARS)}`,
    ),
    "",
    "ratings: one per finding id, each one of:",
    "- bug: names a defect the code has now: wrong behavior, a crash, a test that fails, code that contradicts its own documented contract.",
    "- risk: a real concern worth the author's time that is not a defect today: an edge case or input that would break it, a fragile assumption, missing coverage of a risky path, a likely break on the next change.",
    "- nit: true but minor: naming, wording, comments, formatting, style, a small cleanup or simplification; nothing to fix for correctness.",
    "- wrong: its claim is false for this code, misreads it, or asks for what is already there.",
    'Rate a finding by what it claims, not its label: a note headed "Bug:" that is a style point is a nit, one whose bug the code does not have is wrong. A finding that only describes or explains the code, raising nothing, is a nit. Rate wrong only when the code shown contradicts the claim; a claim about code not shown that fits what is shown is rated as if it holds. why: under 20 words.',
  ].join("\n");
}

export function parseRatings(
  v: unknown,
  findings: CellFinding[],
): Map<string, { rating: Rating; why: string }> {
  const out = new Map<string, { rating: Rating; why: string }>();
  const rows = (v as { ratings?: unknown })?.ratings;
  if (!Array.isArray(rows)) {
    return out;
  }
  const known = new Set(findings.map((f) => f.id));
  for (const row of rows as unknown[]) {
    const r = row as { id?: unknown; rating?: unknown; why?: unknown };
    if (
      typeof r.id === "string" &&
      known.has(r.id) &&
      !out.has(r.id) &&
      RATINGS.includes(r.rating as Rating)
    ) {
      out.set(r.id, {
        rating: r.rating as Rating,
        why: typeof r.why === "string" ? r.why : "",
      });
    }
  }
  return out;
}

export const BUG_JUDGE_SCHEMA = {
  type: "object",
  properties: { hits: { type: "array", items: { type: "number" } } },
  required: ["hits"],
} as const;

export const JUDGE_SYSTEM =
  "You grade a code review tool's notes against a known answer. Be strict: a note counts only when it names the same defect. Answer with the JSON only.";

function clip(text: string): string {
  return text.length > NOTE_CHARS ? `${text.slice(0, NOTE_CHARS)}…` : text;
}

export function bugJudgePrompt(bug: Bug, notes: CellNote[]): string {
  return [
    `A bug was planted in ${bug.file}, line ${bug.line}: \`${bug.text}\``,
    `What is wrong: ${bug.what}`,
    "",
    "A reviewer's notes on the change, each with its file and lines (new numbering):",
    ...notes.map(
      (n) =>
        `[${n.i}] ${n.file}:${n.note.lineStart}-${n.note.lineEnd}: ${clip(n.note.text)}`,
    ),
    "",
    `hits: the numbers of the notes that identify this bug: the same defect, even if worded differently, pinned a few lines off, or written on another file that shows it (a caller, a test, a binding). A note on a different problem is not a hit, however near. Empty when none does.`,
  ].join("\n");
}

export function parseHits(v: unknown, notes: CellNote[]): number[] | null {
  const hits = (v as { hits?: unknown })?.hits;
  if (!Array.isArray(hits)) {
    return null;
  }
  const known = new Set(notes.map((n) => n.i));
  return [
    ...new Set(
      hits.filter((h): h is number => typeof h === "number" && known.has(h)),
    ),
  ];
}

// One finding of one run of a case, for grouping across runs.
export interface CellFinding {
  id: string;
  cell: string;
  file: string;
  note: GuideNote;
}

export const GROUP_SCHEMA = {
  type: "object",
  properties: {
    groups: {
      type: "array",
      items: { type: "array", items: { type: "string" } },
    },
  },
  required: ["groups"],
} as const;

export function groupPrompt(findings: CellFinding[]): string {
  return [
    "Several reviews of the same change wrote these findings. Group the ones that raise the same issue (the same defect or the same suggestion about the same code), whoever wrote them.",
    "",
    ...findings.map(
      (f) =>
        `[${f.id}] ${f.file}:${f.note.lineStart}-${f.note.lineEnd}: ${clip(f.note.text)}`,
    ),
    "",
    "groups: every finding id exactly once; a finding no other matches is a group of one.",
  ].join("\n");
}

// Every id in exactly one group: the judge's groups as given, a repeat
// dropped, a forgotten one alone.
export function parseGroups(
  v: unknown,
  findings: CellFinding[],
): string[][] | null {
  const groups = (v as { groups?: unknown })?.groups;
  if (!Array.isArray(groups)) {
    return null;
  }
  const known = new Set(findings.map((f) => f.id));
  const seen = new Set<string>();
  const out: string[][] = [];
  for (const g of groups) {
    if (!Array.isArray(g)) {
      continue;
    }
    const ids: string[] = [];
    for (const id of g) {
      if (typeof id === "string" && known.has(id) && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    if (ids.length) {
      out.push(ids);
    }
  }
  for (const f of findings) {
    if (!seen.has(f.id)) {
      out.push([f.id]);
    }
  }
  return out;
}

// Without a judge: findings on the same file whose lines come within
// WINDOW of each other are one issue.
export function windowGroups(
  findings: CellFinding[],
  window = WINDOW,
): string[][] {
  const parent = new Map(findings.map((f) => [f.id, f.id]));
  const find = (id: string): string => {
    const p = parent.get(id)!;
    if (p === id) {
      return id;
    }
    const root = find(p);
    parent.set(id, root);
    return root;
  };
  for (let a = 0; a < findings.length; a++) {
    for (let b = a + 1; b < findings.length; b++) {
      const x = findings[a]!;
      const y = findings[b]!;
      if (
        x.file !== y.file ||
        (x.note.side ?? "new") !== (y.note.side ?? "new")
      ) {
        continue;
      }
      if (
        x.note.lineStart - window <= y.note.lineEnd &&
        y.note.lineStart - window <= x.note.lineEnd
      ) {
        parent.set(find(x.id), find(y.id));
      }
    }
  }
  const groups = new Map<string, string[]>();
  for (const f of findings) {
    const root = find(f.id);
    groups.set(root, [...(groups.get(root) ?? []), f.id]);
  }
  return [...groups.values()];
}

// Per cell: the issues it raised, and how many of them no other cell did.
export function overlap(
  groups: string[][],
  findings: CellFinding[],
): Record<string, { issues: number; unique: number }> {
  const cellOf = new Map(findings.map((f) => [f.id, f.cell]));
  const out: Record<string, { issues: number; unique: number }> = {};
  for (const g of groups) {
    const cells = new Set(g.map((id) => cellOf.get(id)!));
    for (const cell of cells) {
      const o = (out[cell] ??= { issues: 0, unique: 0 });
      o.issues++;
      if (cells.size === 1) {
        o.unique++;
      }
    }
  }
  return out;
}
