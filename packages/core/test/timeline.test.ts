// The Updates timeline's times and days: relative labels that move on with
// the clock, local calendar days for headings, newest first.

import { expect, test } from "bun:test";
import {
  dayHeading,
  daysAgo,
  headingAt,
  isRecent,
  oldestFirst,
  relativeTime,
} from "@riker/core/timeline";
import { TurnRole, type TurnRow } from "@riker/core/types";

// Local times, so calendar days hold in any time zone. Fri Nov 13 2026.
const at = (day: number, h: number, m = 0, month = 10, year = 2026) =>
  new Date(year, month, day, h, m).toISOString();
const NOW = new Date(2026, 10, 13, 15, 0);

function turn(id: number, startedAt: string): TurnRow {
  return {
    id,
    task_id: 1,
    role: TurnRole.agent,
    message_id: null,
    author: "agent",
    body: "",
    about: null,
    did: null,
    next: null,
    action: null,
    action_state: null,
    action_result: null,
    steps: "[]",
    files: "[]",
    pending: 0,
    progress: null,
    status: "done",
    session_id: null,
    started_at: startedAt,
    finished_at: startedAt,
  };
}

test("relative times read minutes, hours, yesterday, days, then the date", () => {
  expect(relativeTime(at(13, 14, 59, 30), NOW)).toBe("now");
  expect(relativeTime(at(13, 15, 5), NOW)).toBe("now");
  expect(relativeTime(at(13, 14, 57), NOW)).toBe("3m");
  expect(relativeTime(at(13, 13, 0), NOW)).toBe("2h");
  expect(relativeTime(at(13, 0, 10), NOW)).toBe("14h");
  expect(relativeTime(at(12, 9, 0), NOW)).toBe("yesterday");
  expect(relativeTime(at(10, 9, 0), NOW)).toBe("3d");
  expect(relativeTime(at(3, 9, 0), NOW)).toBe("Nov 3");
  expect(relativeTime(at(20, 9, 0, 11, 2025), NOW)).toBe("Dec 20 2025");
});

test("a few hours across midnight read in hours, not yesterday", () => {
  const lateNight = new Date(2026, 10, 13, 1, 0);
  expect(relativeTime(at(12, 23, 0), lateNight)).toBe("2h");
  expect(relativeTime(at(12, 9, 0), lateNight)).toBe("yesterday");
});

test("the label moves on as the clock does", () => {
  const then = at(13, 14, 58);
  expect(relativeTime(then, NOW)).toBe("2m");
  expect(relativeTime(then, new Date(2026, 10, 13, 16, 30))).toBe("1h");
  expect(relativeTime(then, new Date(2026, 10, 14, 9, 0))).toBe("yesterday");
});

test("days are local calendar days, headed Today, Yesterday, the weekday", () => {
  expect(daysAgo(at(13, 0, 1), NOW)).toBe(0);
  expect(daysAgo(at(12, 23, 59), NOW)).toBe(1);
  expect(dayHeading(at(13, 8), NOW)).toBe("Today");
  expect(dayHeading(at(12, 8), NOW)).toBe("Yesterday");
  expect(dayHeading(at(10, 8), NOW)).toBe("Tuesday");
  expect(dayHeading(at(1, 8), NOW)).toBe("Nov 1");
});

test("oldest first, a heading where the day changes, older days dimmed", () => {
  const turns = [
    turn(1, at(11, 9)),
    turn(2, at(12, 9)),
    turn(3, at(13, 9)),
    turn(4, at(13, 9)),
    turn(5, at(13, 14)),
  ];
  const ordered = oldestFirst(turns);
  expect(ordered.map((t) => t.id)).toEqual([1, 2, 3, 4, 5]);
  expect(ordered.map((_, i) => headingAt(ordered, i, NOW))).toEqual([
    "Wednesday",
    "Yesterday",
    "Today",
    null,
    null,
  ]);
  expect(ordered.map((_, i) => isRecent(ordered, i, NOW))).toEqual([
    false,
    false,
    true,
    true,
    true,
  ]);
});

test("the newest entry stands out however old it is", () => {
  const ordered = oldestFirst([turn(2, at(2, 9)), turn(1, at(1, 9))]);
  expect(ordered.map((t) => t.id)).toEqual([1, 2]);
  expect(isRecent(ordered, 0, NOW)).toBe(false);
  expect(isRecent(ordered, 1, NOW)).toBe(true);
});
