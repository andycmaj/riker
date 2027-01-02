import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import { TestClock } from "effect/testing";
import { Engine as EngineService } from "../src/engine-layer";
import {
  type Connector,
  type ConnectorContext,
  pluginOf,
} from "../src/plugins";
import type { Store } from "../src/store";
import { frozenClock, TEST_NOW } from "./support/clock";
import { engineTest, runEngine } from "./support/effect";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome } from "./support/helpers";
import { useMux } from "./support/seams";

let store: Store;
let fake: FakeMux;

frozenClock();

beforeEach(() => {
  store = freshHome();
  fakeBrain(() => null);
  fake = new FakeMux();
  useMux(fake);
});

const DAY_MS = 86_400_000;

// A poll the test answers: each call waits on its own promise.
class HeldConnector implements Connector {
  readonly name = "held";
  readonly label = "Held";
  ctx: ConnectorContext | null = null;
  polls = 0;
  answers: (() => void)[] = [];
  constructor(
    private schedule: Schedule.Schedule<unknown> = Schedule.spaced(1_000),
  ) {}
  attach(ctx: ConnectorContext) {
    this.ctx = ctx;
  }
  start() {
    this.ctx!.every(this.schedule, () => {
      this.polls++;
      return new Promise<void>((resolve) => this.answers.push(resolve));
    });
  }
  answerAll() {
    for (const answer of this.answers.splice(0)) {
      answer();
    }
  }
}

describe("the engine's loops on its layer", () => {
  // Two minutes of the layer's clock run every loop in it, 60 of the 2 s
  // events loop among them: about 4 s of real time, past bun's default
  // 5 s under a loaded full suite.
  test(
    "triage, journals and merges each come round on their own clock",
    () =>
      runEngine(
        engineTest(store, fake, {}),
        Effect.gen(function* () {
          const { engine, idle } = yield* EngineService;
          yield* idle;
          const triage = spyOn(engine, "triageInbox");
          const journals = spyOn(engine, "writeJournals");
          const merges = spyOn(engine, "checkMerges");

          yield* TestClock.adjust("1999 millis");
          yield* idle;
          expect(journals).toHaveBeenCalledTimes(0);
          yield* TestClock.adjust("1 millis");
          yield* idle;
          expect(journals).toHaveBeenCalledTimes(1);

          yield* TestClock.adjust("12999 millis");
          yield* idle;
          expect(triage).toHaveBeenCalledTimes(0);
          yield* TestClock.adjust("1 millis");
          yield* idle;
          expect(triage).toHaveBeenCalledTimes(1);

          yield* TestClock.adjust("104999 millis");
          yield* idle;
          expect(merges).toHaveBeenCalledTimes(0);
          yield* TestClock.adjust("1 millis");
          yield* idle;
          expect(merges).toHaveBeenCalledTimes(1);
          expect(journals).toHaveBeenCalledTimes(60);
          expect(triage).toHaveBeenCalledTimes(8);
        }),
      ),
    20_000,
  );

  test("the inbox expiry looks every hour, at the time the layer's clock says", () =>
    runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        // Old enough half an hour after start, not at start. The frozen
        // Date stays at TEST_NOW, so only the runner's clock can expire it.
        const at = TEST_NOW.getTime() - 14 * DAY_MS + 30 * 60_000;
        const row = store.insertMessage({
          channel: "slack",
          externalId: "old",
          threadKey: "slack:C1:old",
          author: "U2",
          authorName: "Sam",
          title: "DM with Sam",
          body: "old news",
          receivedAt: new Date(at).toISOString(),
        })!;
        yield* TestClock.adjust("59 minutes");
        expect(store.getMessage(row.id)!.archived_at).toBeNull();
        yield* TestClock.adjust("1 minute");
        expect(store.getMessage(row.id)!.archived_at).not.toBeNull();
      }),
    ));
});

describe("a connector's poll", () => {
  test("runs at start and on its clock, as work idle waits for", () => {
    const c = new HeldConnector();
    return runEngine(
      engineTest(store, fake, {
        plugins: [pluginOf("p", { connectors: [c] })],
      }),
      Effect.gen(function* () {
        const { idle } = yield* EngineService;
        expect(c.polls).toBe(1);
        const waiting = yield* Effect.forkChild(idle);
        yield* Effect.yieldNow;
        expect(waiting.pollUnsafe()).toBeUndefined();
        c.answerAll();
        yield* Fiber.join(waiting);

        yield* TestClock.adjust("999 millis");
        expect(c.polls).toBe(1);
        yield* TestClock.adjust("1 millis");
        expect(c.polls).toBe(2);
        c.answerAll();
        yield* idle;
      }),
    );
  });

  test("follows its schedule on the layer's clock", () => {
    const c = new HeldConnector(
      Schedule.exponential("1 second").pipe(Schedule.upTo({ times: 3 })),
    );
    return runEngine(
      engineTest(store, fake, {
        plugins: [pluginOf("p", { connectors: [c] })],
      }),
      Effect.gen(function* () {
        const at: number[] = [];
        let seen = 0;
        // Four runs (now, then 1, 2 and 4 s apart), then the schedule is done.
        for (let ms = 0; ms <= 10_000; ms += 500) {
          if (ms > 0) {
            yield* TestClock.adjust("500 millis");
          }
          if (c.polls > seen) {
            seen = c.polls;
            at.push(ms);
          }
          c.answerAll();
        }
        expect(at).toEqual([0, 1_000, 3_000, 7_000]);
        expect(c.polls).toBe(4);
      }),
    );
  });

  test("still in flight when the engine's scope closes is interrupted, and its clock stops", async () => {
    const c = new HeldConnector();
    let idleAfter: Promise<void> | null = null;
    await runEngine(
      engineTest(store, fake, {
        plugins: [pluginOf("p", { connectors: [c] })],
      }),
      Effect.gen(function* () {
        const { engine } = yield* EngineService;
        expect(c.polls).toBe(1);
        idleAfter = engine.idle();
      }),
      { leavesWork: true },
    );
    // Never answered, yet the engine's work is done: the scope interrupted it.
    await idleAfter;
    expect(c.answers).toHaveLength(1);
    expect(c.polls).toBe(1);
  });
});

describe("work the engine tracks", () => {
  test("engine.idle() waits for spawned work, the plain way to ask", () =>
    runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine } = yield* EngineService;
        yield* Effect.promise(() => engine.idle());
        let answer = () => {};
        engine.spawn("held", () => new Promise<void>((r) => (answer = r)));
        let quiet = false;
        const waited = engine.idle().then(() => {
          quiet = true;
        });
        yield* Effect.promise(() => new Promise((r) => setImmediate(r)));
        expect(quiet).toBe(false);
        answer();
        yield* Effect.promise(() => waited);
        expect(quiet).toBe(true);
      }),
    ));

  test("a caller's tracked work rejects once the scope closes under it", async () => {
    let tracked: Promise<number> | null = null;
    await runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine } = yield* EngineService;
        tracked = engine.track(() => new Promise<number>(() => {}));
      }),
      { leavesWork: true },
    );
    expect(tracked).not.toBeNull();
    await expect(tracked!).rejects.toBeDefined();
  });

  test("a rejection comes back to the caller as it was thrown", () =>
    runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine, track, idle } = yield* EngineService;
        const boom = new Error("boom");
        const viaRunner = yield* Effect.promise(() =>
          engine.track(() => Promise.reject(boom)).catch((e: unknown) => e),
        );
        expect(viaRunner).toBe(boom);
        const exit = yield* Effect.exit(track(() => Promise.reject(boom)));
        expect(exit._tag).toBe("Failure");
        yield* idle;
      }),
    ));
});
