import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import {
  BrainExited,
  BrainFailed,
  BrainStopped,
  type BrainError,
} from "../src/brain";
import { Engine as EngineService } from "../src/engine-layer";
import { jobEffect } from "../src/engine-jobs";
import { Job, plainJobs } from "../src/jobs";
import { resetLog } from "../src/log";
import { MuxFailed } from "../src/mux";
import { paths } from "../src/paths";
import { type RikerPlugin, type Triage, pluginOf } from "../src/plugins";
import { plainRunner } from "../src/runner";
import type { Store } from "../src/store";
import { frozenClock } from "./support/clock";
import { engineTest, runEngine } from "./support/effect";
import { FakeMux } from "./support/fake-mux";
import { freshHome } from "./support/helpers";
import { useMux } from "./support/seams";

let store: Store;
let fake: FakeMux;

frozenClock();

beforeEach(() => {
  store = freshHome({ log: { enabled: true, level: "debug" } });
  resetLog();
  fake = new FakeMux();
  useMux(fake);
});

const logged = () =>
  existsSync(paths.log()) ? readFileSync(paths.log(), "utf8") : "";

const fails = (err: unknown) => () => Promise.reject(err);

const run = <T>(job: Job, work: () => Promise<T>) =>
  Effect.runPromise(jobEffect(job, work));

const exited = new BrainExited({ code: 1, stderr: "secret digest words" });

describe("a door job on the layer", () => {
  test("work that answers is the job's value", async () => {
    expect(await run(Job.triage, async () => 3)).toEqual({
      ok: true,
      value: 3,
    });
  });

  test("each brain tag is handled by name, none rejects", async () => {
    expect(await run(Job.triage, fails(exited))).toEqual({ ok: false });
    expect(
      await run(Job.docPass, fails(new BrainFailed({ text: "no answer" }))),
    ).toEqual({ ok: false });
    expect(await run(Job.nextSteps, fails(new BrainStopped()))).toEqual({
      ok: false,
    });
    const lines = logged();
    expect(lines).toContain("triage failed");
    expect(lines).toContain("claude exited 1: secret digest words");
    expect(lines).toContain("doc pass failed");
    expect(lines).toContain("no answer");
    expect(lines).toMatch(/DEBUG.*next steps stopped/);
  });

  test("the journal's failure keeps its words out of the log", async () => {
    expect(await run(Job.journals, fails(exited))).toEqual({ ok: false });
    const lines = logged();
    expect(lines).toContain("journal tick failed");
    expect(lines).toContain("BrainExited");
    expect(lines).not.toContain("secret digest words");
  });

  test("a mux failure is a warning naming its tmux command", async () => {
    const err = new MuxFailed({ op: "list-windows", detail: "lost server" });
    expect(await run(Job.reconcile, fails(err))).toEqual({ ok: false });
    expect(await run(Job.merges, fails(err))).toEqual({ ok: false });
    const lines = logged();
    expect(lines).toMatch(/WARN.*reconcile failed.*list-windows/);
    expect(lines).toMatch(/WARN.*merge check failed.*lost server/);
  });

  test("a throw that is no tag of the job's door is a defect, logged", async () => {
    expect(await run(Job.triage, fails(new TypeError("a bug")))).toEqual({
      ok: false,
    });
    const muxInBrainJob = new MuxFailed({ op: "x", detail: "not a brain's" });
    expect(await run(Job.nextSteps, fails(muxInBrainJob))).toEqual({
      ok: false,
    });
    const lines = logged();
    expect(lines).toMatch(/ERROR.*triage failed.*a bug/);
    expect(lines).toMatch(/ERROR.*next steps failed.*not a brain's/);
  });

  test("a tag left unhandled stays in the type", () => {
    const call: Effect.Effect<number, BrainError> = Effect.fail(
      new BrainStopped(),
    );
    const handled = call.pipe(
      Effect.catchTags({
        BrainStopped: () => Effect.succeed(0),
        BrainExited: () => Effect.succeed(0),
      }),
    );
    // @ts-expect-error BrainFailed is not handled, so it is still an error
    const done: Effect.Effect<number> = handled;
    expect(done).toBeDefined();
  });
});

describe("a door job on a plain engine", () => {
  test("logs any failure under the job's name and never rejects", async () => {
    const jobs = plainJobs(plainRunner());
    expect(await jobs.run(Job.reconcile, fails(new Error("gone")))).toEqual({
      ok: false,
    });
    expect(logged()).toMatch(/ERROR.*reconcile failed.*gone/);
  });
});

// Triage that throws what the test says.
function triageThrowing(err: unknown): RikerPlugin {
  const triage: Pick<Triage, "next"> = { next: () => Promise.reject(err) };
  return pluginOf("throws", { triage: triage as Triage });
}

describe("the engine's door jobs on its layer", () => {
  test("a brain that exits ends the triage pass; the engine goes on", () =>
    runEngine(
      engineTest(store, fake, {
        offline: true,
        plugins: [triageThrowing(exited)],
      }),
      Effect.gen(function* () {
        const { engine, idle } = yield* EngineService;
        const ran = yield* Effect.promise(() => engine.triageInbox());
        yield* idle;
        expect(ran).toBe(0);
        expect(logged()).toMatch(/ERROR.*triage failed.*claude exited 1/);
      }),
    ));

  test("tmux failing a reconcile is a warning, never a rejection", () =>
    runEngine(
      engineTest(store, fake),
      Effect.gen(function* () {
        const { engine, idle } = yield* EngineService;
        yield* idle;
        spyOn(fake, "state").mockRejectedValue(
          new MuxFailed({ op: "list-sessions", detail: "server exited" }),
        );
        // A tmux event reads tmux even while the watch runs.
        yield* Effect.promise(() => engine.reconcile("tmux"));
        expect(logged()).toMatch(
          /WARN.*reconcile failed.*list-sessions.*server exited/,
        );
      }),
    ));
});
