import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import type { Store } from "@riker/core/store";
import { configureLog } from "@riker/core/log";
import { resetPerf } from "@riker/core/perf";
import { readTally } from "@riker/core/read-model";

let store: Store;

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

// Every task row says whether a task action runs on it, and names its
// project. Each is one read for the whole rail; a row that read it itself
// ran it once per row on every redraw (the N+1 behind second-long
// refreshes).
test("a redraw reads action turns, projects and next steps once, not once per row", async () => {
  home = mkdtempSync(join(tmpdir(), "riker-rail-reads-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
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
  // A tasks write rebuilds every row and touches neither read's table, so
  // neither read runs again (before, each ran once per row).
  store.updateTask(5, { agent_state: "idle" });
  await settle();
  store.updateTask(5, { agent_state: "working" });
  await settle();
  const { top } = tally();
  const ran = (read: string) =>
    Number(new RegExp(`(?:^|,)${read}×(\\d+)`).exec(top)?.[1] ?? 0);
  expect(ran("latestActionTurns")).toBe(0);
  expect(ran("project")).toBe(0);
  // Next steps read tasks, so once per redraw, whatever the rows.
  expect(ran("nextSteps")).toBeLessThanOrEqual(2);
});
