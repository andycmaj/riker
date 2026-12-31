import { beforeEach, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { ADVISOR_CALL_LIMIT_MS } from "../src/advisor";
import { BrainStopped, type Thought, type ThoughtResult } from "../src/brain";
import { Engine as EngineService } from "../src/engine-layer";
import type { Store } from "../src/store";
import { Kind, SpendRole } from "../src/types";
import { frozenClock } from "./support/clock";
import { engineTest, runEngine } from "./support/effect";
import { FakeMux } from "./support/fake-mux";
import { freshHome } from "./support/helpers";
import { useBrain, useMux } from "./support/seams";

let store: Store;
let fake: FakeMux;

frozenClock();

beforeEach(() => {
  store = freshHome();
  fake = new FakeMux();
  useMux(fake);
  store.createTask({
    title: "Renewal for Acme",
    kind: Kind.task,
    channel: "owner",
  });
});

const NO_IDEAS: ThoughtResult = {
  text: "",
  structured: { ideas: [] },
  sessionId: null,
  durationMs: 1,
  isError: false,
};

// Advisor calls wait for `answer`; every other call (the doc pass) answers
// at once.
function heldAdvisor(answer: (call: Thought) => Promise<ThoughtResult>) {
  const asked: Thought[] = [];
  useBrain((call) => {
    if (call.spend?.role !== SpendRole.advisor) {
      return Promise.resolve(NO_IDEAS);
    }
    asked.push(call);
    return answer(call);
  });
  return asked;
}

describe("the engine's Advisor tick", () => {
  test("starts no second run while one is in flight", () => {
    const releases: (() => void)[] = [];
    const asked = heldAdvisor(
      () =>
        new Promise((resolve) => {
          releases.push(() => resolve(NO_IDEAS));
        }),
    );
    const releaseAll = () => {
      for (const release of releases.splice(0)) {
        release();
      }
    };
    return runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine } = yield* EngineService;
        const first = engine.advisorNow();
        const second = engine.advisorNow();
        expect(asked).toHaveLength(1);
        releaseAll();
        yield* Effect.promise(() => Promise.all([first, second]));
        expect(engine.status.advisor?.state).toBe("ok");
        // Once it ends, the next tick runs again.
        const again = engine.advisorNow();
        expect(asked).toHaveLength(2);
        releaseAll();
        yield* Effect.promise(() => again);
      }),
    );
  });

  test("stops an Advisor call with no answer in the limit", () => {
    const asked = heldAdvisor(
      (call) =>
        new Promise((_, reject) => {
          call.signal?.addEventListener("abort", () => {
            reject(new BrainStopped());
          });
        }),
    );
    return runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine } = yield* EngineService;
        const run = engine.advisorNow();
        yield* TestClock.adjust(`${ADVISOR_CALL_LIMIT_MS - 1} millis`);
        expect(asked[0]?.signal?.aborted).toBe(false);
        yield* TestClock.adjust("1 millis");
        expect(asked[0]?.signal?.aborted).toBe(true);
        yield* Effect.promise(() => run);
        expect(engine.status.advisor?.state).toBe("error");
        expect(engine.status.advisor?.detail).toBe(
          "no answer in 2 min; the next tick asks again",
        );
        // Not marked run, so the next tick asks again.
        expect(store.kvGet("advisor.lastRun")).toBeNull();
      }),
    );
  });

  test("leaves the limit's timer stopped once the call answers", () => {
    const asked = heldAdvisor(() => Promise.resolve(NO_IDEAS));
    return runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine } = yield* EngineService;
        yield* Effect.promise(() => engine.advisorNow());
        yield* TestClock.adjust(`${ADVISOR_CALL_LIMIT_MS} millis`);
        expect(asked[0]?.signal?.aborted).toBe(false);
        expect(engine.status.advisor?.state).toBe("ok");
      }),
    );
  });
});
