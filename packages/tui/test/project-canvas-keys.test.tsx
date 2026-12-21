// A project's Canvas keeps its keys in the footer, not its header, and the
// footer lists only what acts on a project: no task tabs, and its links
// (the demo project has two) under o and l.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import { pressKeys } from "./support/keys";

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a project's Canvas shows its keys in the footer only", async () => {
  home = mkdtempSync(join(tmpdir(), "riker-project-canvas-keys-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  const setup = await testRender(() => <App engine={engine} />, {
    width: 200,
    height: 45,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  const frame = () => setup.captureCharFrame();
  const frameWith = async (want: string, ms = 3000) => {
    const end = performance.now() + ms;
    while (!frame().includes(want) && performance.now() < end) {
      await settle(20);
    }
    return frame();
  };
  await settle();
  setup.mockInput.pressKey("/");
  await settle();
  for (const c of "ledger fixes") {
    setup.mockInput.pressKey(c);
  }
  await settle();
  setup.mockInput.pressKey("RETURN");
  expect(await frameWith("Project · ledger fixes")).toContain(
    "Project · ledger fixes",
  );
  pressKeys(setup.mockInput, "g,a");
  await settle(80);

  const lines = frame().split("\n");
  const top = lines.findIndex((l) => l.includes("Project · ledger fixes"));
  expect(top).toBeGreaterThanOrEqual(0);
  const header = lines.slice(top, top + 4).join("\n");
  expect(header).not.toContain("talk to its manager");
  expect(header).not.toContain("auto-start on/off");

  const footer = lines.findLast((l) => l.includes("? help")) ?? "";
  expect(footer).toContain("p project");
  expect(footer).toContain("xa archive");
  // o holds o,o for its links and o,j for its journal.
  expect(footer).toContain("o open");
  expect(footer).toContain("l links");
  expect(footer).not.toContain("a agent");

  // The g group has no task tabs on a project.
  setup.mockInput.pressKey("g");
  const popup = await frameWith("go to the rail");
  expect(popup).not.toContain("go to the task's brief");
  expect(popup).toContain("jump your tmux client");
});
