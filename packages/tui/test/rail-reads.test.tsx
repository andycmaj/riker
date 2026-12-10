import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import * as store from "@riker/core/store";
import { configureLog } from "@riker/core/log";
import { resetPerf } from "@riker/core/perf";
import { readTally } from "@riker/core/read-model";

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  resetPerf();
  configureLog(() => ({ enabled: false, level: "error" }));
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

// Every task row says whether a task action runs on it. That read is one
// query over all turns; a row that ran it itself ran it once per row on
// every redraw (the N+1 behind second-long refreshes).
test("a redraw reads each task's latest action once, not once per row", async () => {
  home = mkdtempSync(join(tmpdir(), "riker-rail-reads-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  // Perf counts reads only while the log is on.
  configureLog(() => ({ enabled: true, level: "error" }));
  resetPerf();
  const setup = await testRender(() => <App engine={engine} />, {
    width: 140,
    height: 45,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async () => {
    await Bun.sleep(40);
    await setup.renderOnce();
  };
  await settle();

  const rows = store.listTasks().length;
  expect(rows).toBeGreaterThan(5);
  const tally = readTally(50);
  // A tasks write rebuilds the rail; a turns write is what the read is over.
  store.updateTask(5, { agent_state: "idle" });
  await settle();
  store.updateTask(5, { agent_state: "working" });
  await settle();
  const { top } = tally();
  const ran = Number(/latestActionTurns×(\d+)/.exec(top)?.[1] ?? 0);
  expect(ran).toBeLessThanOrEqual(2);
});
