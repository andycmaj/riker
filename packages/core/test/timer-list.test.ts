// The owner's list of timers (the Board's Timers tab) and the moves that
// change one: retime, snooze, cancel. The tab and riker-tools both go
// through the desk, so these hold for both.

import { beforeEach, describe, expect, test } from "bun:test";
import { Engine } from "../src/engine";
import { type Store, taskRef } from "../src/store";
import {
  DAY_MS,
  fireDue,
  inTimerFilter,
  routeTimer,
  rowWhen,
  TimerFilter,
  timerRef,
  timerRows,
  TimerStage,
} from "../src/timers";
import { Kind, TaskStatus, TimerKind, TimerState } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
import { testSeams, useMux } from "./support/seams";
import { frozenClock, TEST_NOW } from "./support/clock";

frozenClock();

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (ms: number) => new Date(TEST_NOW.getTime() + ms);

let store: Store;
let engine: Engine;

beforeEach(() => {
  store = freshHome();
  fakeBrain(() => null);
  useMux(new FakeMux());
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

function list() {
  return timerRows(
    store.pendingTimers(),
    store.ringingTimerMessages(),
    store.getTimer,
  );
}

function setUp() {
  const task = engine.desk.newTask("Watch the deploy", Kind.general);
  const ref = taskRef(task.id);
  const follow = engine.desk.followup(task.id, at(10 * MIN), "check CI");
  const daily = engine.desk.schedule(task.id, "daily 07:00", "standup notes");
  const away = engine.desk.newTask("Renew the cert", Kind.general);
  engine.desk.remind(away.id, 3);
  const remind = store.timersForTask(away.id)[0]!;
  return { task, ref, follow, daily, away, remind };
}

describe("the list", () => {
  test("holds every timer set, soonest first, with its task, note and rule", () => {
    const { task, follow, daily, away, remind } = setUp();
    const rows = list();
    expect(rows.map((r) => r.key)).toEqual(
      [follow, daily, remind]
        .sort((a, b) => a.due_at.localeCompare(b.due_at))
        .map((t) => timerRef(t.id)),
    );
    const f = rows.find((r) => r.timerId === follow.id)!;
    expect(f).toMatchObject({
      stage: TimerStage.pending,
      kind: TimerKind.followup,
      taskId: task.id,
      note: "check CI",
      by: "you",
    });
    expect(rowWhen(f, TEST_NOW)).toBe("in 10m");
    expect(rows.find((r) => r.timerId === daily.id)!.rule).toBe("daily 07:00");
    expect(rows.find((r) => r.timerId === remind.id)!.taskId).toBe(away.id);
  });

  test("a fired timer still ringing leads it, until it is dismissed", () => {
    const { follow } = setUp();
    for (const m of fireDue(store, at(15 * MIN))) {
      routeTimer(store, m);
    }
    const rows = list();
    expect(rows[0]).toMatchObject({
      stage: TimerStage.rang,
      timerId: follow.id,
      kind: TimerKind.followup,
      note: "check CI",
    });
    expect(rowWhen(rows[0]!, at(2 * HOUR + 15 * MIN))).toBe("rang 2h ago");
    // The follow-up fired once: it is no longer set.
    expect(rows.filter((r) => r.timerId === follow.id)).toHaveLength(1);

    engine.desk.dismissRang(rows[0]!.messageId!);
    expect(list().some((r) => r.stage === TimerStage.rang)).toBe(false);
  });

  test("filters by kind, and rang apart", () => {
    setUp();
    for (const m of fireDue(store, at(15 * MIN))) {
      routeTimer(store, m);
    }
    const count = (f: TimerFilter) =>
      list().filter((r) => inTimerFilter(r, f)).length;
    expect(count(TimerFilter.all)).toBe(3);
    expect(count(TimerFilter.followup)).toBe(0);
    expect(count(TimerFilter.schedule)).toBe(1);
    expect(count(TimerFilter.remind)).toBe(1);
    expect(count(TimerFilter.rang)).toBe(1);
  });
});

describe("cancel", () => {
  test("a follow-up or schedule is cancelled, the rest stay", () => {
    const { task, follow, daily } = setUp();
    engine.desk.cancelTimer(follow.id);
    expect(store.getTimer(follow.id)!.state).toBe(TimerState.cancelled);
    expect(store.timersForTask(task.id).map((t) => t.id)).toEqual([daily.id]);
    engine.desk.cancelTimer(daily.id);
    expect(store.timersForTask(task.id)).toEqual([]);
  });

  test("a reminder brings its task back now; ctrl+z puts it away again", async () => {
    const { away, remind } = setUp();
    engine.desk.cancelTimer(remind.id);
    expect(store.getTask(away.id)).toMatchObject({
      status: TaskStatus.open,
      remind_at: null,
    });
    expect(store.getTimer(remind.id)!.state).toBe(TimerState.cancelled);

    expect((await engine.desk.run(engine.desk.undo())).ok).toBe(true);
    expect(store.getTask(away.id)).toMatchObject({
      status: TaskStatus.later,
      remind_at: remind.due_at,
    });
    expect(store.getTimer(remind.id)!.state).toBe(TimerState.pending);
  });

  test("one already gone is refused, by its ref", () => {
    const { follow } = setUp();
    engine.desk.cancelTimer(follow.id);
    expect(() => engine.desk.cancelTimer(follow.id)).toThrow(
      `no timer ${timerRef(follow.id)} still to fire`,
    );
  });
});

describe("retime", () => {
  test("moves a follow-up, keeping its id; ctrl+z puts it back", async () => {
    const { ref, follow } = setUp();
    const out = await engine.runMove("retime", {
      task: ref,
      timer: timerRef(follow.id),
      in: "1d",
    });
    expect(out.ok).toBe(true);
    expect(out.result).toBe(
      `${timerRef(follow.id)}: ${ref} follow-up in 1d: check CI`,
    );
    expect(store.getTimer(follow.id)!.due_at).toBe(at(DAY_MS).toISOString());

    expect((await engine.desk.run(engine.desk.undo())).ok).toBe(true);
    expect(store.getTimer(follow.id)!.due_at).toBe(follow.due_at);
  });

  test("gives a schedule a new rule, due at its first slot", async () => {
    const { ref, daily } = setUp();
    const out = await engine.runMove("retime", {
      task: ref,
      timer: timerRef(daily.id),
      rule: "every weekday 9am",
    });
    expect(out.ok).toBe(true);
    const t = store.getTimer(daily.id)!;
    expect(t.rule).toBe("weekdays 09:00");
    expect(new Date(t.due_at).getHours()).toBe(9);
    expect(Date.parse(t.due_at)).toBeGreaterThan(TEST_NOW.getTime());
  });

  test("moves a reminder and the day its task shows", async () => {
    const { away, remind } = setUp();
    const when = "2026-12-01T07:00";
    const out = await engine.runMove("retime", {
      task: taskRef(away.id),
      timer: timerRef(remind.id),
      at: when,
    });
    expect(out.ok).toBe(true);
    const iso = new Date(when).toISOString();
    expect(store.getTimer(remind.id)!.due_at).toBe(iso);
    expect(store.getTask(away.id)!.remind_at).toBe(iso);
  });

  test("refuses the wrong words for the kind, the past, and another task's timer", async () => {
    const { ref, follow, daily, away } = setUp();
    const move = (args: Record<string, string>) =>
      engine.runMove("retime", { task: ref, ...args });
    expect(
      (await move({ timer: timerRef(follow.id), rule: "daily 7am" })).result,
    ).toBe(`${timerRef(follow.id)} is a follow-up: give it a time`);
    expect((await move({ timer: timerRef(daily.id), in: "1d" })).result).toBe(
      `${timerRef(daily.id)} is a schedule: give it a rule`,
    );
    expect(
      (await move({ timer: timerRef(follow.id), at: "2026-01-01T09:00" }))
        .result,
    ).toBe("--at is in the past: 2026-01-01T09:00");
    const other = store.timersForTask(away.id)[0]!;
    expect((await move({ timer: timerRef(other.id), in: "1d" })).ok).toBe(
      false,
    );
    expect(store.getTimer(other.id)!.due_at).toBe(other.due_at);
  });
});

describe("snooze", () => {
  test("pushes a follow-up back from when it was due", async () => {
    const { ref, follow } = setUp();
    const out = await engine.runMove("snooze", {
      task: ref,
      timer: timerRef(follow.id),
      by: "3h",
    });
    expect(out.ok).toBe(true);
    expect(store.getTimer(follow.id)!.due_at).toBe(
      at(3 * HOUR + 10 * MIN).toISOString(),
    );
  });

  test("a reminder a day by default, and its task's day with it", () => {
    const { away, remind } = setUp();
    engine.desk.snooze(remind.id);
    const due = new Date(Date.parse(remind.due_at) + DAY_MS).toISOString();
    expect(store.getTimer(remind.id)!.due_at).toBe(due);
    expect(store.getTask(away.id)!.remind_at).toBe(due);
  });

  test("a schedule skips its next time", () => {
    const { daily } = setUp();
    engine.desk.snooze(daily.id);
    expect(Date.parse(store.getTimer(daily.id)!.due_at)).toBe(
      Date.parse(daily.due_at) + DAY_MS,
    );
  });
});
