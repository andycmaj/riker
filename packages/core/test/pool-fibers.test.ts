import { beforeEach, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { AgentPool } from "../src/agents";
import { SELF } from "../src/brand";
import type { Thought, ThoughtResult } from "../src/brain";
import { Engine } from "../src/engine";
import { Engine as EngineService } from "../src/engine-layer";
import { plainRunner } from "../src/runner";
import { EndReason } from "../src/lifecycle";
import type { Store } from "../src/store";
import { UndoStack } from "../src/undo";
import { AgentState, Kind, TurnStatus } from "../src/types";
import { engineTest, runEngine } from "./support/effect";
import { FakeMux } from "./support/fake-mux";
import { freshHome, withLimit } from "./support/helpers";
import { testSeams, useBrain, useMux } from "./support/seams";

let store: Store;

beforeEach(() => {
  store = freshHome();
});

function chatTask(title: string): number {
  return store.createTask({ title, kind: Kind.general, channel: "owner" }).id;
}

// A brain call that answers only when aborted, with what it saw.
function heldBrain() {
  const calls: Thought[] = [];
  let called = () => {};
  const first = new Promise<void>((r) => (called = r));
  useBrain(
    (call) =>
      new Promise<ThoughtResult>((_, reject) => {
        calls.push(call);
        call.signal?.addEventListener("abort", () =>
          reject(new Error("aborted")),
        );
        called();
      }),
  );
  return { calls, first };
}

function lastTurn(taskId: number) {
  return store.turnsForTask(taskId).at(-1)!;
}

describe("the pool's turns are fibers", () => {
  test("Stop interrupts the turn: its brain call is aborted and the turn is kept as stopped", async () => {
    const id = chatTask("Look into it");
    const brain = heldBrain();
    const pool = new AgentPool({
      store,
      seams: testSeams(),
      config: withLimit(2),
    });
    const ran = Effect.runPromise(pool.request(id, "go", "owner"));
    await brain.first;
    expect(pool.isRunning(id)).toBe(true);

    await Effect.runPromise(pool.stop(id));

    expect(pool.isRunning(id)).toBe(false);
    expect(brain.calls[0]!.signal?.aborted).toBe(true);
    expect(lastTurn(id)).toMatchObject({
      status: TurnStatus.failed,
      body: "Stopped; s resumes it.",
    });
    expect(store.latestSession(id)!.end_reason).toBe(EndReason.stop);
    expect(store.getTask(id)!.agent_state).toBe(AgentState.stopped);
    expect(await ran).toBe(true);
  });

  test("a second request while a turn runs starts none", async () => {
    const id = chatTask("Look into it");
    const brain = heldBrain();
    const pool = new AgentPool({
      store,
      seams: testSeams(),
      config: withLimit(2),
    });
    const ran = Effect.runPromise(pool.request(id, "go", "owner"));
    await brain.first;
    expect(await Effect.runPromise(pool.request(id, "again", "owner"))).toBe(
      false,
    );
    expect(brain.calls).toHaveLength(1);
    await Effect.runPromise(pool.stop(id));
    await ran;
  });

  test("requests while a turn runs get one more turn after it, with the latest reason", async () => {
    const id = chatTask("Look into it");
    let release = () => {};
    const first = new Promise<void>((r) => (release = r));
    let started = () => {};
    const inFirst = new Promise<void>((r) => (started = r));
    const calls: Thought[] = [];
    useBrain(async (call) => {
      calls.push(call);
      if (calls.length === 1) {
        started();
        await first;
      }
      return {
        text: `answer ${calls.length}`,
        structured: null,
        sessionId: call.sessionId ?? call.resume ?? null,
        durationMs: 1,
        isError: false,
      };
    });
    const pool = new AgentPool({
      store,
      seams: testSeams(),
      config: withLimit(2),
    });
    const ran = Effect.runPromise(pool.request(id, "go", "owner"));
    await inFirst;
    for (const reason of ["one came", "two came"]) {
      expect(await Effect.runPromise(pool.request(id, reason, SELF))).toBe(
        false,
      );
    }
    release();
    await ran;

    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).toContain("two came");
    expect(calls[1]!.prompt).not.toContain("one came");
    expect(pool.isRunning(id)).toBe(false);
  });

  test("a stopped turn runs no follow-up for what came while it ran", async () => {
    const id = chatTask("Look into it");
    const brain = heldBrain();
    const pool = new AgentPool({
      store,
      seams: testSeams(),
      config: withLimit(2),
    });
    const ran = Effect.runPromise(pool.request(id, "go", "owner"));
    await brain.first;
    await Effect.runPromise(pool.request(id, "a message came", SELF));
    await Effect.runPromise(pool.stop(id));
    await ran;

    expect(brain.calls).toHaveLength(1);
    expect(pool.isRunning(id)).toBe(false);
  });

  // The owner's lines in Home, or in a project's chat, while its agent's
  // headless turn runs: neither is in that turn, so one more reads both.
  for (const where of ["Home", "a project's chat"] as const) {
    test(`two lines typed in ${where} mid-turn get one turn after it that reads both`, async () => {
      useMux(new FakeMux());
      let release = () => {};
      const first = new Promise<void>((r) => (release = r));
      let started = () => {};
      const inFirst = new Promise<void>((r) => (started = r));
      const calls: Thought[] = [];
      useBrain(async (call) => {
        calls.push(call);
        if (calls.length === 1) {
          started();
          await first;
        }
        return {
          text: `answer ${calls.length}`,
          structured: null,
          sessionId: call.sessionId ?? call.resume ?? null,
          durationMs: 1,
          isError: false,
        };
      });
      const runner = plainRunner();
      const engine = new Engine({
        store,
        seams: testSeams(),
        config: withLimit(2),
        runner,
      });
      const project = store.createProject({
        name: "Billing",
        tmuxSession: "billing",
        repos: [],
      });
      const say = (text: string) =>
        engine.desk.run(
          where === "Home"
            ? engine.desk.say(store.homeTask().id, text)
            : engine.desk.sayToProject(project.id, text),
        );
      await say("where are we?");
      await inFirst;
      await say("and the invoices?");
      await say("and the refunds?");
      expect(calls).toHaveLength(1);
      release();
      await runner.idle();

      expect(calls).toHaveLength(2);
      expect(calls[1]!.prompt).toContain("and the invoices?");
      expect(calls[1]!.prompt).toContain("and the refunds?");
      runner.stop();
    });
  }

  test("stopAll interrupts every turn", async () => {
    const [a, b] = [chatTask("A"), chatTask("B")];
    const brain = heldBrain();
    const pool = new AgentPool({
      store,
      seams: testSeams(),
      config: withLimit(4),
    });
    const ran = [a, b].map((id) =>
      Effect.runPromise(pool.request(id, "go", "owner")),
    );
    await brain.first;
    expect(pool.runningCount()).toBe(2);

    await Effect.runPromise(pool.stopAll());

    expect(pool.runningCount()).toBe(0);
    expect(brain.calls.every((c) => c.signal?.aborted)).toBe(true);
    expect([lastTurn(a).body, lastTurn(b).body]).toEqual([
      "Stopped; s resumes it.",
      "Stopped; s resumes it.",
    ]);
    await Promise.all(ran);
  });

  test("closing the engine's layer interrupts a turn mid-call", async () => {
    useMux(new FakeMux());
    const brain = heldBrain();
    const id = chatTask("Look into it");
    await runEngine(
      engineTest(store, new FakeMux()),
      Effect.gen(function* () {
        const { engine } = yield* EngineService;
        yield* Effect.promise(() =>
          engine.desk.run(engine.desk.say(id, "what broke?")),
        );
        yield* Effect.promise(() => brain.first);
        expect(engine.pool.isRunning(id)).toBe(true);
      }),
      { leavesWork: true },
    );
    expect(brain.calls[0]!.signal?.aborted).toBe(true);
    expect(lastTurn(id).body).toBe("Stopped; s resumes it.");
  });
});

describe("a desk Effect's move", () => {
  // Two moves at once, each held until the test lets it go: the one let go
  // first resumes in a fiber the other move's scheduling may run.
  test("runs as the move that made it, whichever fiber resumes first", async () => {
    const undos = new UndoStack();
    const seen: string[] = [];
    const gates = new Map<string, () => void>();
    const step = (name: string) =>
      undos.trackEffect(
        Effect.promise(() => new Promise<void>((r) => gates.set(name, r))).pipe(
          Effect.andThen(
            Effect.sync(() => {
              seen.push(`${name}:${undos.by()}`);
            }),
          ),
          Effect.andThen(
            Effect.promise(() =>
              undos.within(async () => {
                await Promise.resolve();
                seen.push(`${name} awaited:${undos.by()}`);
              }),
            ),
          ),
        ),
        () => ({ type: "cannot", what: name, why: "it reached out" }),
      );
    const run = (by: string, name: string) =>
      undos.asMove(by, () => Effect.runPromise(undos.carry(step(name))));
    const one = run("manager RIKER-0001", "one");
    const two = run("you", "two");
    gates.get("two")!();
    gates.get("one")!();
    const [first, second] = await Promise.all([one, two]);

    expect(seen.sort()).toEqual([
      "one awaited:manager RIKER-0001",
      "one:manager RIKER-0001",
      "two awaited:you",
      "two:you",
    ]);
    expect([first.recorded, second.recorded]).toEqual([true, true]);
    expect(undos.size).toBe(2);
  });
});
