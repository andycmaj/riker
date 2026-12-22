import { beforeEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { Engine as EngineService } from "../src/engine-layer";
import type { Store } from "../src/store";
import { addFollowup } from "../src/timers";
import { Channel, Kind } from "../src/types";
import { frozenClock, TEST_NOW } from "./support/clock";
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
