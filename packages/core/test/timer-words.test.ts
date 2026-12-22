// A timer's new time in the owner's words: the timers' own grammar is read
// with no model, anything else by the scheduler model, and its answer only
// stands when those same parsers take it.

import { beforeEach, describe, expect, test } from "bun:test";
import { Engine } from "../src/engine";
import { type Store, taskRef } from "../src/store";
import { localStamp } from "../src/timer-words";
import { timerRef } from "../src/timers";
import {
  Kind,
  SpendRole,
  TaskStatus,
  TimerKind,
  type TimerRow,
} from "../src/types";
import type { BrainCall } from "../src/brain";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
import { testSeams, useMux } from "./support/seams";
import { frozenClock, TEST_NOW } from "./support/clock";

frozenClock();

const HOUR = 3_600_000;

let store: Store;
let engine: Engine;
let calls: BrainCall[];
let answer: unknown;

beforeEach(() => {
  store = freshHome({
    brain: {
      triageModel: "haiku",
      agentModel: "sonnet",
      assistantModel: "sonnet",
      schedulerModel: "claude-haiku-5-5",
    },
  });
  answer = null;
  calls = fakeBrain(() => answer);
  useMux(new FakeMux());
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

function timers(): { follow: TimerRow; daily: TimerRow } {
  const task = engine.desk.newTask("Watch the deploy", Kind.general);
  return {
    follow: engine.desk.followup(
      task.id,
      new Date(TEST_NOW.getTime() + HOUR),
      "check CI",
    ),
    daily: engine.desk.schedule(task.id, "daily 07:00", "standup notes"),
  };
}

// Tomorrow at 13:00, the owner's time.
function tomorrowAt(h: number): Date {
  const d = new Date(TEST_NOW);
  d.setDate(d.getDate() + 1);
  d.setHours(h, 0, 0, 0);
  return d;
}

describe("words the timers already read", () => {
  test("need no model", async () => {
    const { follow, daily } = timers();
    const at = await engine.desk.readTimerWords(follow.id, "3h");
    expect(at).toMatchObject({ kind: "at", byModel: false });
    expect(at.kind === "at" && at.at.getTime()).toBe(
      TEST_NOW.getTime() + 3 * HOUR,
    );
    const rule = await engine.desk.readTimerWords(
      daily.id,
      "every weekday 9am",
    );
    expect(rule).toMatchObject({
      kind: "rule",
      rule: "weekdays 09:00",
      byModel: false,
    });
    expect(rule.said).toStartWith("every weekday at 09:00 (next ");
    expect(calls).toHaveLength(0);
  });
});

describe("other words", () => {
  test("go to the scheduler model once, with now and the timer", async () => {
    const { follow } = timers();
    answer = { ok: true, at: localStamp(tomorrowAt(13)) };
    const reading = await engine.desk.readTimerWords(
      follow.id,
      "tomorrow after lunch",
    );
    expect(reading).toMatchObject({ kind: "at", byModel: true });
    expect(reading.kind === "at" && reading.at.getTime()).toBe(
      tomorrowAt(13).getTime(),
    );
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.model).toBe("claude-haiku-5-5");
    expect(call.spend).toEqual({
      role: SpendRole.scheduler,
      taskId: follow.task_id,
    });
    expect(call.prompt).toContain(`Now: `);
    expect(call.prompt).toContain(localStamp(TEST_NOW));
    expect(call.prompt).toContain('note "check CI"');
    expect(call.prompt).toContain("tomorrow after lunch");
    // Read only: nothing moved yet.
    expect(store.getTimer(follow.id)!.due_at).toBe(follow.due_at);
  });

  test("a schedule's rule is put in the timers' own form", async () => {
    const { daily } = timers();
    answer = { ok: true, rule: "Monday, Thursday 1pm" };
    const reading = await engine.desk.readTimerWords(
      daily.id,
      "mondays and thursdays after lunch",
    );
    expect(reading).toMatchObject({ kind: "rule", rule: "mon,thu 13:00" });
    engine.desk.retimeTo(daily.id, reading);
    expect(store.getTimer(daily.id)!.rule).toBe("mon,thu 13:00");
  });

  test("the model's no is said back in its words", async () => {
    const { daily } = timers();
    answer = {
      ok: false,
      why: "a schedule is days of the week and a time, not every other week",
    };
    await expect(
      engine.desk.readTimerWords(daily.id, "every other tuesday"),
    ).rejects.toThrow("not every other week");
  });

  test("an answer the parsers refuse is not taken", async () => {
    const { follow, daily } = timers();
    answer = { ok: true, at: "2020-01-01T09:00" };
    await expect(
      engine.desk.readTimerWords(follow.id, "last christmas"),
    ).rejects.toThrow('read "last christmas" as "2020-01-01T09:00"');
    answer = { ok: true, rule: "fortnightly 9am" };
    await expect(
      engine.desk.readTimerWords(daily.id, "every two weeks"),
    ).rejects.toThrow('"fortnightly" is neither');
    expect(store.getTimer(follow.id)!.due_at).toBe(follow.due_at);
  });

  test("retime --when reads them and moves the timer", async () => {
    const { follow } = timers();
    answer = { ok: true, at: localStamp(tomorrowAt(9)) };
    const out = await engine.runMove("retime", {
      task: taskRef(follow.task_id),
      timer: timerRef(follow.id),
      when: "tomorrow morning",
    });
    expect(out.ok).toBe(true);
    expect(store.getTimer(follow.id)!.due_at).toBe(tomorrowAt(9).toISOString());
  });
});

describe("a new timer", () => {
  test("reads words for a kind not yet set, and sets it on yes", async () => {
    const task = engine.desk.newTask("Renew the cert", Kind.general);
    answer = { ok: true, at: localStamp(tomorrowAt(13)) };
    const reading = await engine.desk.readNewTimerWords(
      task.id,
      TimerKind.followup,
      "tomorrow after lunch",
    );
    expect(calls[0]!.prompt).toContain("a follow-up, new, not set yet");
    expect(store.timersForTask(task.id)).toEqual([]);

    const t = engine.desk.setTimer(
      task.id,
      TimerKind.followup,
      reading,
      "check the renewal went through",
    );
    expect(t).toMatchObject({
      kind: TimerKind.followup,
      due_at: tomorrowAt(13).toISOString(),
      note: "check the renewal went through",
      by: "you",
    });
  });

  test("a schedule takes a rule, a reminder puts its task away; ctrl+z undoes", async () => {
    const task = engine.desk.newTask("Standups", Kind.general);
    const rule = await engine.desk.readNewTimerWords(
      task.id,
      TimerKind.schedule,
      "weekdays 9am",
    );
    const s = engine.desk.setTimer(task.id, TimerKind.schedule, rule, "notes");
    expect(s.rule).toBe("weekdays 09:00");

    const at = await engine.desk.readNewTimerWords(
      task.id,
      TimerKind.remind,
      "2d",
    );
    const r = engine.desk.setTimer(task.id, TimerKind.remind, at, "");
    expect(r.kind).toBe(TimerKind.remind);
    expect(store.getTask(task.id)).toMatchObject({
      status: TaskStatus.later,
      remind_at: r.due_at,
    });
    expect(calls).toHaveLength(0);

    expect((await engine.desk.run(engine.desk.undo())).ok).toBe(true);
    expect(store.getTask(task.id)!.status).toBe(TaskStatus.open);
    expect(store.timersForTask(task.id).map((t) => t.kind)).toEqual([
      TimerKind.schedule,
    ]);
  });

  test("refuses a reading of the wrong shape, and Home", async () => {
    const task = engine.desk.newTask("t", Kind.general);
    const once = await engine.desk.readNewTimerWords(
      task.id,
      TimerKind.followup,
      "3h",
    );
    expect(() =>
      engine.desk.setTimer(task.id, TimerKind.schedule, once, "x"),
    ).toThrow("a schedule needs days and a time");
    expect(() =>
      engine.desk.setTimer(store.homeTask().id, TimerKind.followup, once, "x"),
    ).toThrow("to set it on");
  });
});
