import { beforeEach, describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { BrainStopped } from "../src/brain";
import { Door, through } from "../src/doors";
import { Engine } from "../src/engine";
import { MuxFailed } from "../src/mux";
import { ProcFailed } from "../src/proc";
import type { Store } from "../src/store";
import { FakeMux } from "./support/fake-mux";
import { freshHome, testConfig } from "./support/helpers";
import { testSeams, useMux } from "./support/seams";

const muxFailed = new MuxFailed({ op: "list-sessions", detail: "no server" });

describe("through", () => {
  test("a door it names fails the Effect with that door's tagged error", async () => {
    const op = await Effect.runPromise(
      through(
        Door.mux,
        Door.brain,
      )(() => Promise.reject(muxFailed)).pipe(
        Effect.catchTag("MuxFailed", (e) => Effect.succeed(e.op)),
      ),
    );
    expect(op).toBe("list-sessions");
    const stopped = await Effect.runPromise(
      through(
        Door.mux,
        Door.brain,
      )(() => Promise.reject(new BrainStopped())).pipe(
        Effect.catchTag("BrainStopped", () => Effect.succeed("stopped")),
      ),
    );
    expect(stopped).toBe("stopped");
  });

  test("a door it leaves out, or a plain throw, is a defect", async () => {
    for (const thrown of [
      new ProcFailed({ command: "git fetch", code: 1, stderr: "denied" }),
      new Error("no task 7"),
    ]) {
      const exit = await Effect.runPromiseExit(
        through(Door.mux)(() => Promise.reject(thrown)),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.hasDies(exit.cause)).toBe(true);
        expect(Cause.squash(exit.cause)).toBe(thrown);
      }
    }
  });
});

describe("a desk method's failures", () => {
  let store: Store;
  let engine: Engine;

  beforeEach(() => {
    store = freshHome();
  });

  function withMux(state: FakeMux["state"]) {
    const mux = useMux(new FakeMux());
    mux.state = state;
    engine = new Engine({ store, seams: testSeams(), config: testConfig() });
    return engine.desk;
  }

  test("tmux failing reaches the caller by its tag", async () => {
    const desk = withMux(() => Promise.reject(muxFailed));
    const said = await Effect.runPromise(
      desk
        .adoptableSessions()
        .pipe(
          Effect.catchTag("MuxFailed", (e) =>
            Effect.succeed(`tmux: ${e.message}`),
          ),
        ),
    );
    expect(said).toBe("tmux: no server");
    engine.stop();
  });

  test("desk.run rejects with the tagged error as it was thrown", async () => {
    const desk = withMux(() => Promise.reject(muxFailed));
    await expect(desk.run(desk.adoptableSessions())).rejects.toBe(muxFailed);
    engine.stop();
  });
});
