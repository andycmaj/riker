// The seams as services (core/engine-layer.ts): each layer puts its impl
// in place for its scope and the one it found back after, the engine's
// layer will not type-check without every seam, and a test reaches a seam
// only through test/support/seams.ts, which starts it refusing.

import { beforeEach, describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { think, type Brain as BrainFn } from "../src/brain";
import { Engine as RikerEngine } from "../src/engine";
import {
  Brain,
  Config,
  Db,
  Embedder,
  Engine,
  engineLayer,
  Mux,
  Sender,
  StraySource,
  ToolsEntry,
} from "../src/engine-layer";
import { mux, TmuxMux, timedMux } from "../src/mux";
import { currentToolsEntry, toolsEntry } from "../src/self";
import { findStrays } from "../src/strays";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
import {
  refusedCalls,
  resetSeams,
  testSeams,
  TOOLS_ENTRY,
  useMux,
} from "./support/seams";

const ROOT = join(import.meta.dir, "../../..");

beforeEach(() => {
  freshHome();
});

// Builds the layer, runs body inside its scope, then closes it.
const within = <A, ROut>(layer: Layer.Layer<ROut>, body: () => A): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(layer);
        return body();
      }),
    ),
  );

describe("a seam's layer", () => {
  test("puts its impl in place for its scope and the old one back", async () => {
    const fake = new FakeMux();
    const before = {
      mux: mux(),
      entry: currentToolsEntry(),
    };
    const inside = await within(
      Layer.mergeAll(
        Mux.layer(fake),
        ToolsEntry.layer("/elsewhere/riker-tools.ts"),
      ),
      () => ({
        mux: mux(),
        entry: toolsEntry(),
      }),
    );
    expect(inside).toEqual({
      mux: fake,
      entry: "/elsewhere/riker-tools.ts",
    });
    expect(mux()).toBe(before.mux);
    expect(currentToolsEntry()).toBe(before.entry);
  });

  test("the service is what the layer was given", async () => {
    const fake = new FakeMux();
    const got = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* Mux;
      }).pipe(Effect.provide(Mux.layer(fake))),
    );
    expect(got).toBe(fake);
  });

  test("a real mux put back is not timed twice", async () => {
    const real = timedMux(new TmuxMux("riker-seams-test"));
    useMux(real);
    await within(Mux.layer(new FakeMux()), () => undefined);
    expect(mux()).toBe(real);
  });

  test("a live layer reads the global as it is", async () => {
    const fake = useMux(new FakeMux());
    const got = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* Mux;
      }).pipe(Effect.provide(Mux.live)),
    );
    expect(got).toBe(fake);
  });
});

describe("an engine's seams", () => {
  test("are its own: two engines in one process each ask their own brain", async () => {
    const asked: string[] = [];
    const brain =
      (name: string): BrainFn =>
      () => {
        asked.push(name);
        return Promise.resolve({
          text: "",
          structured: { ideas: [] },
          sessionId: null,
          durationMs: 1,
          isError: false,
        });
      };
    const engine = (name: string) =>
      new RikerEngine({
        config: testConfig(),
        seams: { ...testSeams(), brain: brain(name) },
        offline: true,
      });
    const a = engine("a");
    const b = engine("b");
    const askedBy = async (e: RikerEngine) => {
      await e.advisorNow();
      return [...new Set(asked.splice(0))];
    };
    expect(await askedBy(a)).toEqual(["a"]);
    expect(await askedBy(b)).toEqual(["b"]);
    expect(await askedBy(a)).toEqual(["a"]);
  });
});

describe("the engine's layer", () => {
  test("hands the engine its seams: a draft goes out through its Sender", async () => {
    useMux(new FakeMux());
    fakeBrain(() => null);
    const sent: string[] = [];
    const seams = Layer.mergeAll(
      Config.layer(testConfig()),
      Db.live,
      Brain.live,
      Mux.live,
      Sender.layer((action) => {
        sent.push(action.type);
        return Promise.resolve("sent by the layer's sender");
      }),
      Embedder.live,
      StraySource.live,
      ToolsEntry.live,
    );
    const receipt = await Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* Engine;
        return yield* Effect.promise(() =>
          engine.desk.drafts.send({ type: "note" }, testConfig().get()),
        );
      }).pipe(
        Effect.provide(
          engineLayer({ offline: true }).pipe(Layer.provide(seams)),
        ),
      ),
    );
    expect(receipt).toBe("sent by the layer's sender");
    expect(sent).toEqual(["note"]);
  });

  test("needs every seam: one left out does not type-check", () => {
    const allButSender = Layer.mergeAll(
      Config.layer(testConfig()),
      Db.live,
      Brain.live,
      Mux.live,
      Embedder.live,
      StraySource.live,
      ToolsEntry.live,
    );
    // @ts-expect-error: Sender is not provided
    const engine: Layer.Layer<Engine> = engineLayer().pipe(
      Layer.provide(allButSender),
    );
    expect(engine).toBeDefined();
  });
});

describe("a test's seams", () => {
  test("start refusing: no claude, no tmux, no ps", async () => {
    await expect(think(testSeams(), { prompt: "hi" })).rejects.toThrow(
      "this test gave no brain",
    );
    expect(() => mux().hostWindow()).toThrow("this test gave no mux");
    await expect(findStrays(testSeams())).rejects.toThrow("this test gave no");
    expect(refusedCalls().length).toBe(3);
    // The preload fails a test that leaves a refusal behind.
    resetSeams();
    expect(refusedCalls()).toEqual([]);
  });

  test("start with no embedder, no sender and the real riker-tools", async () => {
    expect(await testSeams().embedder({})).toBeNull();
    expect(testSeams().sender).toBeNull();
    expect(toolsEntry()).toBe(TOOLS_ENTRY);
  });

  test("are set through support/seams.ts, never a set* from src", async () => {
    const SETTERS =
      /\bset(Brain|Mux|Sender|Embedder|EmbedderLoad|StraySource|StrayFinder|ToolsEntry)\(/;
    const wrong: string[] = [];
    for (const file of new Glob("packages/*/test/**/*.{ts,tsx}").scanSync(
      ROOT,
    )) {
      if (file.endsWith("test/support/seams.ts")) {
        continue;
      }
      const text = await Bun.file(join(ROOT, file)).text();
      if (SETTERS.test(text)) {
        wrong.push(file);
      }
    }
    expect(wrong).toEqual([]);
  });
});
