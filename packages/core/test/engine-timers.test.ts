import { beforeEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { Engine as EngineService } from "../src/engine-layer";
import { setMux } from "../src/mux";
import * as store from "../src/store";
import { addFollowup } from "../src/timers";
import { Channel, Kind } from "../src/types";
import { advanceClock, frozenClock, TEST_NOW } from "./support/clock";
import { engineTest, runEngine } from "./support/effect";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome } from "./support/helpers";

frozenClock();

let fake: FakeMux;

beforeEach(() => {
  freshHome();
  fakeBrain(() => null);
  fake = new FakeMux();
  setMux(fake);
});

const timerMessages = () =>
  store.recentMessages(10).filter((m) => m.channel === Channel.timer);

describe("the engine's due-timers look", () => {
  test("fires a follow-up that came due after start on the 30 second look", () =>
    runEngine(
      engineTest(fake),
      Effect.gen(function* () {
        const { engine, idle } = yield* EngineService;
        const task = engine.desk.newTask("Later", Kind.general);
        addFollowup(
          task.id,
          new Date(TEST_NOW.getTime() + 10_000),
          "look again",
          "you",
        );
        // The look reads Date, which TestClock does not move.
        advanceClock(29_999);
        yield* TestClock.adjust("29999 millis");
        yield* idle;
        expect(timerMessages()).toHaveLength(0);
        advanceClock(1);
        yield* TestClock.adjust("1 millis");
        yield* idle;
        expect(timerMessages()).toHaveLength(1);
      }),
    ));
});
