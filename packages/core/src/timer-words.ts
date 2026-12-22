// A timer's new time in the owner's own words ("tomorrow after lunch",
// "every weekday at 9"), read into what core/timers.ts takes: a time for a
// follow-up or reminder, a rule for a schedule.
//
// Words the timers' own parsers read ("2h", "weekdays 09:00") never reach a
// model. Anything else goes to the scheduler model once, and its answer goes
// through those same parsers, so a reading is always one a move could have
// written; one they refuse is said back, never guessed at. Nothing here
// writes: the caller shows the reading for a yes, then retimes.

import { think } from "./brain";
import type { Seams } from "./seams";
import type { Store } from "./store";
import {
  describeRule,
  kindWord,
  nextAfter,
  parseAt,
  parseRule,
  parseWhen,
  ruleText,
  TimerError,
} from "./timers";
import { SpendRole, TimerKind, type TimerRow } from "./types";

export type TimerReading =
  | { kind: "at"; at: Date; said: string; byModel: boolean }
  | { kind: "rule"; rule: string; next: Date; said: string; byModel: boolean };

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const pad = (n: number) => String(n).padStart(2, "0");

// "2026-11-13T09:00" in the owner's local time, as parseAt reads it back.
export function localStamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// "Mon Dec 15 09:00": how a reading is said back for the owner's yes.
export function sayWhen(d: Date): string {
  const day = d.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  return `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function atReading(at: Date, byModel: boolean): TimerReading {
  return { kind: "at", at, said: sayWhen(at), byModel };
}

function ruleReading(rule: string, now: Date, byModel: boolean): TimerReading {
  const text = ruleText(parseRule(rule));
  const next = nextAfter(text, now);
  return {
    kind: "rule",
    rule: text,
    next,
    said: `${describeRule(text)} (next ${sayWhen(next)})`,
    byModel,
  };
}

// The timers' own grammar, or null: no model needed.
export function readLocally(
  kind: TimerKind,
  text: string,
  now: Date,
): TimerReading | null {
  try {
    return kind === TimerKind.schedule
      ? ruleReading(text.trim(), now, false)
      : atReading(parseWhen(text.trim(), now), false);
  } catch {
    return null;
  }
}

const SYSTEM = `You read what someone says about when a timer should fire, and answer only with the JSON asked for.

For a follow-up or a reminder, "at" is one local date and time, YYYY-MM-DDTHH:MM, after now. Read vague words the usual way: morning 09:00, lunch 12:00, after lunch 13:00, afternoon 14:00, end of day 17:00, evening 18:00, tonight 20:00. A day with no time is 09:00. "Next <weekday>" is that day of the coming week.

For a schedule, "rule" is days and one local time in exactly this form: "daily 09:00", "weekdays 09:00", "weekends 10:00", or day names "mon,thu 14:30" (sun mon tue wed thu fri sat), 24-hour time. A schedule cannot be every other week, a day of the month, or several times a day: for those, ok is false and "why" says what it can be.

Never invent a time the words do not give: words with no time in them ("whenever", "soon", "later", "sometime") are not one. If the words do not say a time you can place, ok is false and "why" says what is missing, in one short sentence to the person.`;

const SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    at: { type: "string" },
    rule: { type: "string" },
    why: { type: "string" },
  },
  required: ["ok"],
} as const;

interface Answer {
  ok?: boolean;
  at?: string;
  rule?: string;
  why?: string;
}

// The timer the words are for: one already set, or a new one of a kind on
// a task (no due_at yet).
export type WordsFor = Pick<TimerRow, "kind" | "task_id"> &
  Partial<Pick<TimerRow, "due_at" | "rule" | "note">>;

function prompt(timer: WordsFor, text: string, now: Date): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const current = !timer.due_at
    ? "new, not set yet"
    : timer.kind === TimerKind.schedule && timer.rule
      ? `rule "${timer.rule}"`
      : `due ${localStamp(new Date(timer.due_at))}`;
  return [
    `Now: ${DAY_NAMES[now.getDay()]} ${localStamp(now)} (${zone}).`,
    `The timer: a ${kindWord(timer.kind)}, ${current}${timer.note ? `, note "${timer.note}"` : ""}.`,
    `They want it ${timer.kind === TimerKind.schedule ? "on this rule" : "at this time"}: ${text}`,
    timer.kind === TimerKind.schedule
      ? 'Answer {"ok": true, "rule": "..."} or {"ok": false, "why": "..."}.'
      : 'Answer {"ok": true, "at": "YYYY-MM-DDTHH:MM"} or {"ok": false, "why": "..."}.',
  ].join("\n");
}

// What the owner's words mean for this timer. Throws TimerError, in words
// to show them, when neither the parsers nor the model can place it.
export async function readTimerWords(
  timer: WordsFor,
  text: string,
  opts: {
    store: Store;
    seams: Pick<Seams, "brain">;
    model: string;
    now: Date;
  },
): Promise<TimerReading> {
  const { now } = opts;
  const words = text.trim();
  if (!words) {
    throw new TimerError("say when");
  }
  const local = readLocally(timer.kind, words, now);
  if (local) {
    return local;
  }
  const result = await think(opts.store, opts.seams, {
    prompt: prompt(timer, words, now),
    system: SYSTEM,
    schema: SCHEMA,
    model: opts.model,
    spend: { role: SpendRole.scheduler, taskId: timer.task_id },
  });
  const a = (result.structured ?? {}) as Answer;
  if (result.isError) {
    throw new TimerError(`could not read "${words}": the model call failed`);
  }
  if (!a.ok) {
    throw new TimerError(a.why?.trim() || `could not read "${words}"`);
  }
  try {
    if (timer.kind === TimerKind.schedule) {
      return ruleReading(a.rule ?? "", now, true);
    }
    return atReading(parseAt(a.at ?? "", now), true);
  } catch (err) {
    const what = timer.kind === TimerKind.schedule ? a.rule : a.at;
    throw new TimerError(
      `read "${words}" as "${what ?? ""}", which ${err instanceof TimerError ? `will not do: ${err.message}` : "will not do"}`,
    );
  }
}
