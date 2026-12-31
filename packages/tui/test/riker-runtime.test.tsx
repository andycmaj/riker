// The TUI's one runtime, built as index.tsx builds it: building it starts
// the engine, a desk call through riker.run is the engine's work, and
// disposing it stops the engine and interrupts what is left.

import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import * as Effect from "effect/Effect";
import { useRiker, RikerProvider } from "../src/context/riker";
import { fixtureSetup } from "@riker/fixtures/demo";
import {
  Engine as EngineService,
  engineRuntime,
  type EngineRuntime,
} from "@riker/core/engine-layer";

let destroy: (() => void) | undefined;
let home: string | undefined;
let runtime: EngineRuntime | undefined;
afterEach(async () => {
  destroy?.();
  await runtime?.dispose();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

async function boot() {
  home = mkdtempSync(join(tmpdir(), "riker-runtime-"));
  process.env.RIKER_HOME = home;
  const setup = fixtureSetup("demo");
  runtime = engineRuntime(setup);
  const { engine } = await runtime.runPromise(
    EngineService.use(Effect.succeed),
  );
  let riker: ReturnType<typeof useRiker> | undefined;
  const Probe = () => {
    riker = useRiker();
    return <text>probe</text>;
  };
  const shown = await testRender(
    () => (
      <RikerProvider engine={engine} runtime={runtime}>
        <Probe />
      </RikerProvider>
    ),
    { width: 40, height: 5 },
  );
  destroy = () => shown.renderer.destroy();
  return { engine, riker: riker! };
}

const idle = () => runtime!.runPromise(EngineService.use((e) => e.idle));

test("building the runtime starts the engine; riker.run is its work", async () => {
  const { engine, riker } = await boot();
  expect(engine.store.homeTask()).toBeDefined();
  let answer = (_n: number) => {};
  const asked = riker.run(
    Effect.promise(() => new Promise<number>((r) => (answer = r))),
  );
  let quiet = false;
  const waited = idle().then(() => {
    quiet = true;
  });
  await new Promise((r) => setImmediate(r));
  expect(quiet).toBe(false);
  answer(7);
  expect(await asked).toBe(7);
  await waited;
  expect(quiet).toBe(true);
});

test("disposing it stops the engine and rejects a desk call still in flight", async () => {
  const { engine, riker } = await boot();
  const stop = spyOn(engine, "stop");
  const asked = riker.run(Effect.promise(() => new Promise<never>(() => {})));
  await runtime!.dispose();
  runtime = undefined;
  expect(stop).toHaveBeenCalledTimes(1);
  await expect(asked).rejects.toBeDefined();
});
