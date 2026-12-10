// How a run did against its case. Each planted bug: first by place (a note
// on its file whose lines come within WINDOW of the bug's line), then by a
// judge model reading every note the run wrote (did any say what is wrong,
// wherever it is pinned: a reviewer may name the bug on the file that
// shows it). Across a case's runs: which findings raise the same issue, so
// each run's overlap and gaps can be counted.

import type { Finding, Guide, GuideNote } from "../guide";
import type { Bug } from "./corpus";

export const WINDOW = 3;
const NOTE_CHARS = 400;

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
}): CellScore {
  const notes = cellNotes(opts.answered, opts.findings);
  return {
    findings: opts.findings.length,
    unpinned: Math.max(0, notes.length - opts.findings.length),
    notes,
    bugs: opts.bugs.map((bug, k) =>
      scoreBug(bug, notes, opts.judged[k] ?? null),
    ),
  };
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
