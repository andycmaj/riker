// A task's Updates as a timeline: its turns oldest first, each with a
// relative time ("3m", "2h", "yesterday") and grouped under its local
// calendar day. Pure: the caller hands in the clock, which ticks, so the
// labels move on as time passes.

import type { TurnRow } from "./types";

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

const DAY_MS = 86_400_000;

// Within this many hours a time reads in hours even across midnight: at
// 1am, something from 11pm is "2h", not "yesterday".
const HOURS_ACROSS_MIDNIGHT = 6;

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

// Local calendar days from `iso` to `now`: 0 today, 1 yesterday. Rounded,
// since a day across a DST change is 23 or 25 hours.
export function daysAgo(iso: string, now: Date): number {
  return Math.round((startOfDay(now) - startOfDay(new Date(iso))) / DAY_MS);
}

function shortDate(iso: string, now: Date): string {
  const d = new Date(iso);
  const md = `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return d.getFullYear() === now.getFullYear()
    ? md
    : `${md} ${d.getFullYear()}`;
}

// "now", "3m", "2h", "yesterday", "3d", then the date. A time ahead of the
// clock (another process's write) reads "now".
export function relativeTime(iso: string, now: Date): string {
  const ms = now.getTime() - Date.parse(iso);
  if (ms < 60_000) {
    return "now";
  }
  const min = Math.floor(ms / 60_000);
  if (min < 60) {
    return `${min}m`;
  }
  const hours = Math.floor(min / 60);
  const days = daysAgo(iso, now);
  if (days === 0 || hours < HOURS_ACROSS_MIDNIGHT) {
    return `${hours}h`;
  }
  if (days === 1) {
    return "yesterday";
  }
  if (days < 7) {
    return `${days}d`;
  }
  return shortDate(iso, now);
}

// The heading over a day's entries: Today, Yesterday, the weekday within
// the week, else the date.
export function dayHeading(iso: string, now: Date): string {
  const days = daysAgo(iso, now);
  if (days <= 0) {
    return "Today";
  }
  if (days === 1) {
    return "Yesterday";
  }
  if (days < 7) {
    return WEEKDAYS[new Date(iso).getDay()];
  }
  return shortDate(iso, now);
}

// Oldest first by when each began, as a chat reads: the newest sits at the
// bottom. Turns begun together keep the later one below.
export function oldestFirst(turns: readonly TurnRow[]): TurnRow[] {
  return [...turns].sort(
    (a, b) => a.started_at.localeCompare(b.started_at) || a.id - b.id,
  );
}

// The heading the entry at `i` opens, or null when it shares its day with
// the one above it.
export function headingAt(
  ordered: readonly TurnRow[],
  i: number,
  now: Date,
): string | null {
  const here = dayHeading(ordered[i].started_at, now);
  return i > 0 && dayHeading(ordered[i - 1].started_at, now) === here
    ? null
    : here;
}

// What stands out: today's entries, and the newest whatever its age. The
// rest are dimmed.
export function isRecent(
  ordered: readonly TurnRow[],
  i: number,
  now: Date,
): boolean {
  return i === ordered.length - 1 || daysAgo(ordered[i].started_at, now) <= 0;
}
