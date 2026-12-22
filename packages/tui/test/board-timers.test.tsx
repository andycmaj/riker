// The Board's Timers tab (g,T) on the demo day: every reminder, follow-up
// and schedule set, and the keys that change, snooze and cancel one,
// pressed through the real keymap.

import { afterEach, expect, test } from "bun:test";
import { pressKeys } from "./support/keys";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import type { Engine } from "@riker/core/engine";
import { type Store, taskRef } from "@riker/core/store";
import { fireDue, routeTimer, TimerFilter, timerRef } from "@riker/core/timers";
import { Kind, TaskStatus, TimerKind, TimerState } from "@riker/core/types";
import type { AgentRuntime, Thought } from "@riker/core/brain";
import { localStamp, sayWhen } from "@riker/core/timer-words";
import { setBoardTab } from "../src/components/board-tab";
import { setTimersFilter } from "../src/components/timers-tab";
import { BoardTab } from "../src/keymap";
import { TEST_NOW, withClock } from "@riker/core/test/support/clock";

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (ms: number) => new Date(TEST_NOW.getTime() + ms);

let store: Store;

let destroy: (() => void) | undefined;
let home: string | undefined;
// Test files share one process: leave the Board on its first tab and the
// Timers tab on all.
afterEach(() => {
  setBoardTab(BoardTab.wins);
  setTimersFilter(TimerFilter.all);
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

// The scheduler model: each call kept, answered by the test's `answer`.
let calls: Thought[] = [];
let answer: (call: Thought) => unknown = () => null;
const brain: AgentRuntime = async (call) => {
  calls.push(call);
  return {
    text: "",
    structured: answer(call),
    sessionId: null,
    durationMs: 1,
    isError: false,
  };
};

async function boot(seed: (engine: Engine) => void) {
  calls = [];
  answer = () => null;
  home = mkdtempSync(join(tmpdir(), "riker-board-timers-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo", { brain });
  store = engine.store;
  seed(engine);
  const setup = await testRender(() => <App engine={engine} />, {
    width: 160,
    height: 45,
  });
  destroy = () => {
    setup.renderer.destroy();
    engine.stop();
  };
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  await settle();
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      if (k === "return") {
        setup.mockInput.pressEnter();
      } else if (k === "escape") {
        setup.mockInput.pressEscape();
      } else if (k === "backspace") {
        setup.mockInput.pressBackspace();
      } else {
        pressKeys(setup.mockInput, k);
      }
      await settle();
    }
  };
  const type = async (text: string) => {
    for (const c of text) {
      setup.mockInput.pressKey(c);
    }
    setup.mockInput.pressEnter();
    await settle();
  };
  const frame = () => setup.captureCharFrame();
  // The frame as one line, borders and wrapping gone: for words a dialog
  // may wrap.
  const flat = () => frame().replace(/[\s▏▕┃]+/g, " ");
  // The first line with every one of these words.
  const line = (...words: string[]) =>
    frame()
      .split("\n")
      .find((l) => words.every((w) => l.includes(w))) ?? "";
  return { engine, press, type, frame, flat, line };
}

// A task with a follow-up due before anything the demo set, so it is the
// first row.
function seedFollowup(engine: Engine) {
  const task = engine.desk.newTask("Watch the zebra deploy", Kind.general);
  const timer = engine.desk.followup(task.id, at(5 * MIN), "check CI");
  return { task, timer };
}

test("lists every timer set: kind, task, when and note", () =>
  withClock(TEST_NOW, async () => {
    let seeded!: ReturnType<typeof seedFollowup>;
    const { press, frame, line } = await boot((e) => {
      seeded = seedFollowup(e);
      e.desk.schedule(seeded.task.id, "weekdays 09:00", "standup notes");
    });
    await press("g,T");
    expect(frame()).toContain("gT Timers");
    const row = line(timerRef(seeded.timer.id), "follow-up");
    expect(row).toContain("in 5m");
    expect(row).toContain("follow-up");
    expect(row).toContain(taskRef(seeded.task.id));
    expect(row).toContain("check CI");
    expect(line("every weekday at 09:00")).toContain("schedule");
    // The demo's put-away task and its agent's own follow-up.
    expect(line("Quarterly vendor")).toContain("reminder");
    expect(frame()).toContain("check the export PR's CI again");

    await press("return");
    expect(frame()).toContain("set by you");

    await press("T,f");
    expect(frame()).toContain("Watch the zebra deploy");
    expect(frame()).not.toContain("Quarterly vendor");
  }));

// Tomorrow at this hour, the owner's time.
function tomorrowAt(h: number): Date {
  const d = new Date(TEST_NOW);
  d.setDate(d.getDate() + 1);
  d.setHours(h, 0, 0, 0);
  return d;
}

test("T,e reads the owner's words, says them back, and moves on yes; ctrl+z puts it back", () =>
  withClock(TEST_NOW, async () => {
    let seeded!: ReturnType<typeof seedFollowup>;
    const { press, type, frame, flat, line, engine } = await boot((e) => {
      seeded = seedFollowup(e);
      answer = () => ({
        ok: true,
        at: localStamp(tomorrowAt(13)),
      });
    });
    const ref = timerRef(seeded.timer.id);
    await press("g,T", "T,e");
    expect(frame()).toContain(`When should ${ref}`);
    await type("tomorrow after lunch");
    expect(calls).toHaveLength(1);
    expect(frame()).toContain(`Change ${ref}?`);
    expect(frame()).toContain(`${sayWhen(tomorrowAt(13))}. You said`);
    expect(flat()).toContain("scheduler model.");
    // Nothing moves before the yes.
    expect(store.getTimer(seeded.timer.id)!.due_at).toBe(seeded.timer.due_at);

    await press("return");
    expect(store.getTimer(seeded.timer.id)!.due_at).toBe(
      tomorrowAt(13).toISOString(),
    );
    expect(line(ref, "follow-up")).toContain("in 1d");

    expect((await engine.desk.run(engine.desk.undo())).ok).toBe(true);
    expect(store.getTimer(seeded.timer.id)!.due_at).toBe(seeded.timer.due_at);
  }));

test("T,e on a schedule: its own grammar needs no model; No asks again; the model's no is a toast", () =>
  withClock(TEST_NOW, async () => {
    let id = 0;
    const { press, type, frame, flat } = await boot((e) => {
      const task = e.desk.newTask("Standups", Kind.general);
      id = e.desk.schedule(task.id, "daily 00:01", "notes").id;
      answer = () => ({
        ok: false,
        why: "a schedule is days of the week and a time, not every other week",
      });
    });
    await press("g,T", "T,f", "T,f");
    expect(frame()).toContain("every day at 00:01");

    await press("T,e");
    await type("mon,thu 14:30");
    expect(calls).toHaveLength(0);
    expect(frame()).toContain(`Change ${timerRef(id)}?`);
    expect(frame()).toContain("every mon,thu at 14:30 (next ");
    expect(flat()).not.toContain("scheduler model");
    // No, say it again: the prompt is back with their words in it.
    await press("j", "return");
    expect(frame()).toContain(`When should ${timerRef(id)}`);
    expect(frame()).toContain("mon,thu 14:30");
    await press("escape");
    expect(store.getTimer(id)!.rule).toBe("daily 00:01");

    await press("T,e");
    await type("every other tuesday");
    expect(calls).toHaveLength(1);
    // The model's why, over the prompt back with their words: Esc takes
    // the toast, then the prompt.
    expect(frame()).toContain("not every other week");
    expect(frame()).toContain("every other tuesday");
    await press("escape", "escape");
    expect(store.getTimer(id)!.rule).toBe("daily 00:01");

    await press("T,e");
    await type("mon,thu 14:30");
    await press("return");
    expect(store.getTimer(id)!.rule).toBe("mon,thu 14:30");
  }));

test("T,s snoozes a follow-up from when it was due", () =>
  withClock(TEST_NOW, async () => {
    let seeded!: ReturnType<typeof seedFollowup>;
    const { press, frame } = await boot((e) => {
      seeded = seedFollowup(e);
    });
    await press("g,T", "T,s");
    expect(frame()).toContain(`Snooze ${timerRef(seeded.timer.id)}`);
    // The second choice: 3 hours.
    await press("j", "return");
    expect(store.getTimer(seeded.timer.id)!.due_at).toBe(
      at(3 * HOUR + 5 * MIN).toISOString(),
    );
  }));

test("T,x cancels a follow-up, and brings a reminder's task back", () =>
  withClock(TEST_NOW, async () => {
    let seeded!: ReturnType<typeof seedFollowup>;
    const { press, frame } = await boot((e) => {
      seeded = seedFollowup(e);
    });
    await press("g,T", "T,x");
    expect(frame()).toContain(`Cancel ${timerRef(seeded.timer.id)}`);
    await press("return");
    expect(store.getTimer(seeded.timer.id)!.state).toBe(TimerState.cancelled);

    // The reminders filter: the demo's put-away task.
    await press("T,f", "T,f", "T,f");
    const away = store
      .listTasks()
      .find((t) => t.title === "Quarterly vendor spend review")!;
    expect(away.status).toBe(TaskStatus.later);
    await press("T,x");
    expect(frame()).toContain(`Bring ${taskRef(away.id)} back now?`);
    await press("return");
    expect(store.getTask(away.id)!.status).toBe(TaskStatus.open);
    expect(
      store.timersForTask(away.id).some((t) => t.kind === TimerKind.remind),
    ).toBe(false);
  }));

test("a reminder that rang leads the list; T,s puts its task away again", () =>
  withClock(TEST_NOW, async () => {
    let taskId = 0;
    const { press, frame, line } = await boot((e) => {
      const task = e.desk.newTask("Renew the zebra cert", Kind.general);
      taskId = task.id;
      store.remindAt(task.id, at(MIN).toISOString(), "you");
      for (const m of fireDue(store, at(2 * MIN))) {
        routeTimer(store, m);
      }
    });
    await press("g,T");
    expect(line("Renew the zebra cert")).toContain("rang");
    expect(store.getTask(taskId)!.status).toBe(TaskStatus.open);
    await press("T,s");
    expect(frame()).toContain(`Remind me about ${taskRef(taskId)} again`);
    await press("return");
    expect(store.getTask(taskId)!.status).toBe(TaskStatus.later);
    // Put away again, it no longer rings.
    expect(store.ringingTimers().has(taskId)).toBe(false);
    expect(line("Renew the zebra cert")).toContain("reminder");
  }));

test("T,n sets a schedule on the cursor row's task, in words the grammar reads", () =>
  withClock(TEST_NOW, async () => {
    let seeded!: ReturnType<typeof seedFollowup>;
    const { press, type, frame } = await boot((e) => {
      seeded = seedFollowup(e);
      answer = () => null;
    });
    const ref = taskRef(seeded.task.id);
    await press("g,T", "T,n");
    expect(frame()).toContain("New timer: on which task?");
    expect(frame()).toContain(ref);
    await press("return");
    expect(frame()).toContain(`New timer on ${ref}`);
    await press("j", "return");
    expect(frame()).toContain(`When? A new schedule on ${ref}`);
    await type("weekdays 9am");
    expect(frame()).toContain(`What should ${ref}'s agent do each time?`);
    await type("standup notes");
    expect(frame()).toContain(`New schedule on ${ref}?`);
    expect(frame()).toContain("every weekday at 09:00 (next");
    expect(frame()).toContain("Then: standup notes");
    await press("return");
    expect(calls).toHaveLength(0);
    const set = store
      .timersForTask(seeded.task.id)
      .find((t) => t.kind === TimerKind.schedule);
    expect(set).toMatchObject({
      rule: "weekdays 09:00",
      note: "standup notes",
    });
    expect(frame()).toContain("every weekday at 09:00 · standup notes");
  }));

test("T,n asks again for a task it cannot find, and reads a follow-up's time by the model", () =>
  withClock(TEST_NOW, async () => {
    let other = 0;
    const { press, type, frame } = await boot((e) => {
      seedFollowup(e);
      other = e.desk.newTask("Renew the zebra cert", Kind.general).id;
      answer = () => ({ ok: true, at: localStamp(tomorrowAt(13)) });
    });
    await press("g,T", "T,n");
    for (let i = 0; i < 12; i++) {
      await press("backspace");
    }
    await type("9999");
    expect(frame()).toContain("No task 9999 to set it on");
    // Esc takes the toast; the prompt is back with the words.
    await press("escape");
    expect(frame()).toContain("New timer: on which task?");
    for (let i = 0; i < 4; i++) {
      await press("backspace");
    }
    await type(String(other));
    await press("return");
    await type("tomorrow after lunch");
    expect(calls).toHaveLength(1);
    await type("check the renewal");
    expect(frame()).toContain(`New follow-up on ${taskRef(other)}?`);
    expect(frame()).toContain(`${sayWhen(tomorrowAt(13))}. You said`);
    await press("return");
    expect(store.timersForTask(other)).toMatchObject([
      {
        kind: TimerKind.followup,
        due_at: tomorrowAt(13).toISOString(),
        note: "check the renewal",
      },
    ]);
  }));
