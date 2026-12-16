// A plan-driven project with auto-start: its rail row says auto while on,
// its Plan tab opens on a line saying what goes next or where it waits, a
// held step says hold, and p,a turns it off and on.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import {
  HOLD,
  planFile,
  STEPS_CLOSE,
  STEPS_OPEN,
  writeStepFile,
} from "@riker/core/plan";
import type { Store } from "@riker/core/store";
import { Kind } from "@riker/core/types";
import { pressKeys } from "./support/keys";

let store: Store;

let destroy: (() => void) | undefined;
let home: string | undefined;
afterEach(() => {
  destroy?.();
  if (home) {
    rmSync(home, { recursive: true, force: true });
  }
});

const BRIEF =
  "What to change\nX.\n\nWhere\npackages/core/src/poll.ts\n\nWhy\nY.\n";

test("the Plan tab and the rail show auto-start; p,a toggles it", async () => {
  home = mkdtempSync(join(tmpdir(), "riker-plan-auto-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const p = store.createProject({
    name: "autoplan",
    tmuxSession: "autoplan",
    repos: [],
  });
  const make = (title: string) => {
    const t = engine.desk.newTask(title, Kind.coding, "", { projectId: p.id });
    writeStepFile(store, p, t.id, BRIEF);
    return t;
  };
  const a = make("Poll issues");
  const b = make("Decide on Linear");
  const file = planFile(store, p);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `# autoplan\n\n${STEPS_OPEN}\n- [ ] [Poll issues](steps/${a.id}.md)\n- [ ] [Decide on Linear](steps/${b.id}.md) ${HOLD}\n${STEPS_CLOSE}\n`,
  );
  store.setAutoStart(p.id, true);

  const setup = await testRender(() => <App engine={engine} />, {
    width: 150,
    height: 45,
  });
  destroy = () => setup.renderer.destroy();
  const settle = async (ms = 40) => {
    await Bun.sleep(ms);
    await setup.renderOnce();
  };
  const frame = () => setup.captureCharFrame();
  const frameWith = async (want: string, gone = false, ms = 3000) => {
    const end = performance.now() + ms;
    while (frame().includes(want) === gone && performance.now() < end) {
      await settle(20);
    }
    return frame();
  };
  const press = async (key: string) => {
    pressKeys(setup.mockInput, key);
    await settle();
  };
  await settle();
  await press("/");
  for (const c of "autoplan") {
    setup.mockInput.pressKey(c);
  }
  setup.mockInput.pressEnter();
  await settle();

  const row = (await frameWith("» auto"))
    .split("\n")
    .find((l) => l.includes("» auto"));
  expect(row).toContain("» auto");

  await press("p,p");
  let shown = await frameWith("auto-start on · next: Poll issues");
  expect(shown).toContain("auto-start on · next: Poll issues");
  const held = shown.split("\n").find((l) => l.includes("Decide on Linear"));
  expect(held).toContain("hold");

  await press("p,a");
  shown = await frameWith("auto-start on ·", true);
  expect(store.getProject(p.id)!.auto_start).toBe(0);
  expect(shown).not.toContain("auto-start on ·");
  expect(shown).not.toContain("» auto");

  await press("p,a");
  shown = await frameWith("auto-start on · next: Poll issues");
  expect(store.getProject(p.id)!.auto_start).toBe(1);
});
