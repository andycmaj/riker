import { beforeEach, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Engine as EngineService } from "../src/engine-layer";
import { runMove } from "../src/moves";
import { type Store, taskRef } from "../src/store";
import { addFollowup, DAY_MS } from "../src/timers";
import { Channel, Kind } from "../src/types";
import { frozenClock, TEST_NOW, withClock } from "./support/clock";
import { engineTest, runEngine } from "./support/effect";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome } from "./support/helpers";
import { useMux } from "./support/seams";

let store: Store;

frozenClock();

let fake: FakeMux;

beforeEach(() => {
  store = freshHome();
  fakeBrain(() => null);
  fake = new FakeMux();
  useMux(fake);
});

const timerMessages = () =>
  store.recentMessages(10).filter((m) => m.channel === Channel.timer);

describe("the engine's due-timers look", () => {
  test("fires a follow-up that came due after start on the 30 second look", () =>
    runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine, idle } = yield* EngineService;
        const task = engine.desk.newTask("Later", Kind.general);
        addFollowup(
          store,
          task.id,
          new Date(TEST_NOW.getTime() + 10_000),
          "look again",
          "you",
        );
        yield* TestClock.adjust("29999 millis");
        yield* idle;
        expect(timerMessages()).toHaveLength(0);
        yield* TestClock.adjust("1 millis");
        yield* idle;
        expect(timerMessages()).toHaveLength(1);
      }),
    ));
});

describe("the schedule move", () => {
  test("counts its first time, and says it, from the engine's clock", () =>
    runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine } = yield* EngineService;
        const task = engine.desk.newTask("Standup", Kind.general);
        const slot = new Date(TEST_NOW.getTime() + 60_000);
        const hhmm = [slot.getHours(), slot.getMinutes()]
          .map((n) => String(n).padStart(2, "0"))
          .join(":");
        // Past today's slot on the engine's clock; Date stays before it.
        yield* TestClock.adjust("2 minutes");
        const outcome = yield* Effect.promise(() =>
          runMove(
            store,
            engine.desk,
            "schedule",
            { rule: `daily ${hhmm}`, task: taskRef(task.id), note: "notes" },
            "you",
          ),
        );
        slot.setDate(slot.getDate() + 1);
        const [timer] = store.timersForTask(task.id);
        expect(timer?.due_at).toBe(slot.toISOString());
        expect(outcome.result).toContain("(next in 23h)");
      }),
    ));
});

describe("the followup move", () => {
  test("counts from the engine's clock, and says the whole wait", () =>
    runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine } = yield* EngineService;
        const task = engine.desk.newTask("Check the PR", Kind.general);
        yield* TestClock.adjust("2 minutes");
        const outcome = yield* Effect.promise(() =>
          runMove(
            store,
            engine.desk,
            "followup",
            { in: "1d", task: taskRef(task.id), note: "report" },
            "you",
          ),
        );
        const [timer] = store.timersForTask(task.id);
        expect(timer?.due_at).toBe(
          new Date(TEST_NOW.getTime() + 120_000 + DAY_MS).toISOString(),
        );
        expect(outcome.result).toContain("follow-up in 1d");
      }),
    ));
});

describe("the remind move", () => {
  test("counts its days from the engine's clock", () =>
    runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine, idle } = yield* EngineService;
        const task = engine.desk.newTask("Renew the pass", Kind.general);
        // Date is days behind the engine's clock, which stays put: stepping
        // it over days would run every loop's ticks.
        const behind = new Date(TEST_NOW.getTime() - 3 * DAY_MS);
        yield* Effect.promise(() =>
          withClock(behind, () =>
            runMove(
              store,
              engine.desk,
              "remind",
              { days: "1", task: taskRef(task.id) },
              "you",
            ),
          ),
        );
        const due = new Date(TEST_NOW);
        due.setDate(due.getDate() + 1);
        due.setHours(7, 0, 0, 0);
        expect(store.getTask(task.id)?.remind_at).toBe(due.toISOString());
        yield* idle;
      }),
    ));
});
