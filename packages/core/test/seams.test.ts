import type { Store } from "@riker/core/store";
// The seams (core/seams.ts) are handed down, never read from a module
// global: an engine reaches outside only through the Seams it was given,
// the engine's layer will not type-check without every seam, and a test
// reaches a seam only through test/support/seams.ts, which starts it
// refusing.

import { beforeEach, describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { think, type AgentRuntime } from "../src/brain";
import { fixedEmbedder } from "../src/embed";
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
} from "../src/engine-layer";
import type { MuxState } from "../src/mux";
import { toolsCliPath } from "../src/self";
import { findStrays } from "../src/strays";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
import {
  refusedCalls,
  resetSeams,
  testSeams,
  TOOLS_CLI_PATH,
  useMux,
} from "./support/seams";

let store: Store;

const ROOT = join(import.meta.dir, "../../..");

beforeEach(() => {
  store = freshHome();
});

// Every seam a fake, but for the sender a test names.
function fakeSeams(sender: Layer.Layer<Sender> = Sender.live) {
  return Layer.mergeAll(
    Config.layer(testConfig()),
    Db.layer(store),
    Brain.layer(testSeams().brain),
    Mux.layer(new FakeMux()),
    sender,
    Embedder.layer(fixedEmbedder(null)),
    StraySource.layer(testSeams().strays),
  );
}

// A FakeMux that counts its reads of tmux.
class CountingMux extends FakeMux {
  reads = 0;
  override state(opts?: { strict?: boolean }): Promise<MuxState> {
    this.reads++;
    return super.state(opts);
  }
}

describe("a seam's layer", () => {
  test("is the service it was given", async () => {
    const fake = new FakeMux();
    const got = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* Mux;
      }).pipe(Effect.provide(Mux.layer(fake))),
    );
    expect(got).toBe(fake);
  });
});

describe("the engine's layer", () => {
  test("hands the engine its seams: a draft goes out through its Sender", async () => {
    fakeBrain(() => null);
    const sent: string[] = [];
    const sender = Sender.layer((action) => {
      sent.push(action.type);
      return Promise.resolve("sent by the layer's sender");
    });
    const receipt = await Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* Engine;
        return yield* Effect.promise(() =>
          engine.desk.drafts.send({ type: "note" }, testConfig().get()),
        );
      }).pipe(
        Effect.provide(
          engineLayer({ offline: true }).pipe(Layer.provide(fakeSeams(sender))),
        ),
      ),
    );
    expect(receipt).toBe("sent by the layer's sender");
    expect(sent).toEqual(["note"]);
  });

  test("needs every seam: one left out does not type-check", () => {
    const allButSender = Layer.mergeAll(
      Config.layer(testConfig()),
      Db.layer(store),
      Brain.layer(testSeams().brain),
      Mux.layer(new FakeMux()),
      Embedder.layer(fixedEmbedder(null)),
      StraySource.layer(testSeams().strays),
    );
    // @ts-expect-error: Sender is not provided
    const engine: Layer.Layer<Engine> = engineLayer().pipe(
      Layer.provide(allButSender),
    );
    expect(engine).toBeDefined();
  });
});

describe("an engine's seams", () => {
  test("are its own: two engines in one process each ask their own brain", async () => {
    const asked: string[] = [];
    const brain =
      (name: string): AgentRuntime =>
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
        store,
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

  test("are its own: two engines each read their own tmux", async () => {
    const one = new CountingMux();
    const two = new CountingMux();
    const engine = (mux: FakeMux) =>
      new RikerEngine({
        store,
        config: testConfig(),
        seams: { ...testSeams(), mux },
        offline: true,
      });
    await engine(one).reconcile();
    expect(one.reads).toBeGreaterThan(0);
    expect(two.reads).toBe(0);
    const before = one.reads;
    await engine(two).reconcile();
    expect(two.reads).toBeGreaterThan(0);
    expect(one.reads).toBe(before);
  });
});

describe("a test's seams", () => {
  test("start refusing: no claude, no tmux, no ps", async () => {
    await expect(think(store, testSeams(), { prompt: "hi" })).rejects.toThrow(
      "this test gave no brain",
    );
    expect(() => testSeams().mux.hostWindow()).toThrow("this test gave no mux");
    await expect(findStrays(store, testSeams())).rejects.toThrow(
      "this test gave no",
    );
    expect(refusedCalls().length).toBe(3);
    // The preload fails a test that leaves a refusal behind.
    resetSeams();
    expect(refusedCalls()).toEqual([]);
  });

  test("start with no embedder, no sender and the real riker-tools", async () => {
    expect(await testSeams().embedder({})).toBeNull();
    expect(testSeams().sender).toBeNull();
    expect(toolsCliPath()).toBe(TOOLS_CLI_PATH);
  });

  test("take a fake through a use* helper", () => {
    const fake = useMux(new FakeMux());
    expect(testSeams().mux).toBe(fake);
  });

  test("are set through support/seams.ts, never a set* from src", async () => {
    const SETTERS =
      /\bset(Brain|Mux|Sender|Embedder|EmbedderLoad|StraySource|StrayFinder|ToolsCliPath)\(/;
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
