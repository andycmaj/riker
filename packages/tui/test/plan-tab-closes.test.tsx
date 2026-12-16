// The Plan tab can close in the same tick its cursor moves (Enter in the
// chat box switches the project to its chat): the scroll that the move
// queued still runs after, and must not read the closed tab's props.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { testRender } from "@opentui/solid";
import { App } from "../src/app";
import { installFixture } from "@riker/fixtures/demo";
import {
  planFile,
  STEPS_CLOSE,
  STEPS_OPEN,
  writeStepFile,
} from "@riker/core/plan";
import { type Store, taskRef } from "@riker/core/store";
import { Kind } from "@riker/core/types";
import { ProjectTab, setProjectTab } from "../src/components/plan-tab";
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

test("a cursor move then the Plan tab closing in one tick does not throw", async () => {
  home = mkdtempSync(join(tmpdir(), "riker-plan-closes-"));
  process.env.RIKER_HOME = home;
  const engine = installFixture("demo");
  store = engine.store;
  const p = store.createProject({
    name: "closeplan",
    tmuxSession: "closeplan",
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
    `# closeplan\n\n${STEPS_OPEN}\n- [ ] [Poll issues](steps/${a.id}.md)\n- [ ] [Decide on Linear](steps/${b.id}.md)\n${STEPS_CLOSE}\n`,
  );

  const errors: unknown[] = [];
  const onError = (e: unknown) => errors.push(e);
  process.on("uncaughtException", onError);
  try {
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
    const frameWith = async (want: string, ms = 3000) => {
      const end = performance.now() + ms;
      while (!frame().includes(want) && performance.now() < end) {
        await settle(20);
      }
      return frame();
    };
    await settle();
    pressKeys(setup.mockInput, "/");
    await settle();
    for (const c of "closeplan") {
      setup.mockInput.pressKey(c);
    }
    setup.mockInput.pressEnter();
    await settle();
    pressKeys(setup.mockInput, "p,p");
    expect(await frameWith("Decide on Linear")).toContain("Decide on Linear");
    pressKeys(setup.mockInput, "tab");
    await settle();

    pressKeys(setup.mockInput, "j");
    setProjectTab(p.id, ProjectTab.chat);
    await settle(200);

    expect(errors).toEqual([]);
  } finally {
    process.off("uncaughtException", onError);
  }
});
