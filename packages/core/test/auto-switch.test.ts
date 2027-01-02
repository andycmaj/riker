import { beforeEach, describe, expect, test } from "bun:test";
import { Engine } from "../src/engine";
import { managerSystem } from "../src/manager";
import { managerAsker } from "../src/moves";
import {
  droppedHolds,
  HOLD,
  parsePlan,
  STEPS_CLOSE,
  STEPS_OPEN,
} from "../src/plan";
import {
  applyProjectDoc,
  parseProjectDoc,
  renderProjectDoc,
} from "../src/project-doc";
import { type Store, taskRef } from "../src/store";
import { Kind } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { config, fakeBrain, freshHome, testConfig } from "./support/helpers";
import { frozenClock } from "./support/clock";
import { testSeams, useMux } from "./support/seams";

let store: Store;

frozenClock();

let engine: Engine;

beforeEach(() => {
  store = freshHome({ repos: { "acme/api": "/src/api" } });
  fakeBrain(() => null);
  useMux(new FakeMux());
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

function project(name = "Billing") {
  return store.createProject({
    name,
    tmuxSession: name.toLowerCase(),
    repos: ["acme/api"],
  });
}

const steps = (...lines: string[]) =>
  `# Billing\n\n${STEPS_OPEN}\n${lines.join("\n")}\n${STEPS_CLOSE}\n`;

const toggles = (projectId: number) =>
  (
    store.db
      .query("SELECT kind FROM project_events WHERE project_id = ? ORDER BY id")
      .all(projectId) as { kind: string }[]
  ).map((e) => e.kind);

describe("the auto-start switch", () => {
  test("is off by default; the owner's move turns it on and off, each toggle an event", async () => {
    const p = project();
    expect(store.getProject(p.id)!.auto_start).toBe(0);

    const on = await engine.runMove("auto", { project: "Billing", to: "on" });
    expect(on).toMatchObject({ ok: true });
    expect(on.result).toContain("auto-start on");
    expect(store.getProject(p.id)!.auto_start).toBe(1);

    // Twice on is no second toggle.
    await engine.runMove("auto", { project: "Billing", to: "on" });
    await engine.runMove("auto", { project: "Billing", to: "off" });
    expect(store.getProject(p.id)!.auto_start).toBe(0);
    expect(toggles(p.id)).toEqual(["auto_on", "auto_off"]);

    const bad = await engine.runMove("auto", {
      project: "Billing",
      to: "paused",
    });
    expect(bad).toMatchObject({ ok: false });
  });

  test("a manager or a task's agent may not turn it on", async () => {
    const p = project();
    const manager = store.ensureManager(p.id);
    const refused = await engine.runMove(
      "auto",
      { project: "Billing", to: "on" },
      managerAsker(manager),
    );
    expect(refused).toMatchObject({ ok: false });
    expect(refused.result).toContain("the owner's move");

    const work = engine.desk.newTask("Invoice export", Kind.coding, "", {
      projectId: p.id,
    });
    const agent = await engine.runMove(
      "auto",
      { project: "Billing", to: "on" },
      `agent ${taskRef(work.id)}`,
    );
    expect(agent).toMatchObject({ ok: false });
    expect(store.getProject(p.id)!.auto_start).toBe(0);

    // The Assistant, on the owner's word.
    expect(
      await engine.runMove(
        "auto",
        { project: "Billing", to: "on" },
        "assistant",
      ),
    ).toMatchObject({ ok: true });
  });

  test("the manager is told, while it is on, that Riker starts the next step", () => {
    const p = project();
    const off = managerSystem(store, config(), store.getProject(p.id)!);
    expect(off).not.toContain("Auto-start is on");
    expect(off).toContain("Hold any step whose work is a decision");
    engine.desk.setAutoStart(p.id, true);
    expect(managerSystem(store, config(), store.getProject(p.id)!)).toContain(
      "Auto-start is on: after your turn on a wake, Riker starts",
    );
  });

  test("p,a toggles it on the desk", () => {
    const p = project();
    expect(engine.desk.toggleAutoStart(p.id)).toContain("auto-start on");
    expect(engine.desk.toggleAutoStart(p.id)).toContain("auto-start off");
    expect(store.getProject(p.id)!.auto_start).toBe(0);
    expect(engine.desk.undos.peek()).toBeUndefined();
  });

  test("the project doc shows it on its Auto-start line and sets it", () => {
    const p = project();
    const text = renderProjectDoc(
      store,
      testSeams(),
      store.getProject(p.id)!,
      config(),
    );
    expect(text).toContain("\nAuto-start: off\n");
    expect(parseProjectDoc(text).autoStart).toBe(false);

    const said = applyProjectDoc(
      store,
      testSeams(),
      testConfig(),
      p.id,
      text.replace("Auto-start: off", "Auto-start: on"),
      "you",
    );
    expect(said).toBe("Billing: auto-start on");
    expect(store.getProject(p.id)!.auto_start).toBe(1);
    expect(parseProjectDoc("# Billing\n\n## Repos\n").autoStart).toBeNull();
  });
});

describe("holds", () => {
  test("a step marked riker:hold is held, its text without the mark", () => {
    const plan = parsePlan(
      steps(
        "- [ ] [Poll issues](steps/12.md)",
        `- [ ] Decide on Linear ${HOLD}`,
        `- [ ] [Ship it](steps/14.md) <!--riker:hold-->`,
      ),
    );
    expect(plan.steps.map((s) => [s.text, s.hold, s.task])).toEqual([
      ["Poll issues", false, 12],
      ["Decide on Linear", true, null],
      ["Ship it", true, 14],
    ]);
  });

  test("a hold dropped or its step taken out is dropped; one moved is not", () => {
    const before = steps(
      `- [ ] Decide on Linear ${HOLD}`,
      `- [ ] [Ship it](steps/14.md) ${HOLD}`,
    );
    expect(
      droppedHolds(
        before,
        steps(
          `- [ ] [Ship it](steps/14.md) ${HOLD}`,
          `- [ ] Decide  on linear ${HOLD}`,
        ),
      ),
    ).toEqual([]);
    expect(
      droppedHolds(
        before,
        steps(
          "- [ ] Decide on Linear",
          `- [ ] [Ship now](steps/14.md) ${HOLD}`,
        ),
      ),
    ).toEqual(["Decide on Linear"]);
    // Linked to its task, the step keeps its words and so its hold.
    expect(
      droppedHolds(
        before,
        steps(
          `- [ ] [Decide on Linear](steps/15.md) ${HOLD}`,
          `- [ ] [Ship it](steps/14.md) ${HOLD}`,
        ),
      ),
    ).toEqual([]);
    expect(droppedHolds(before, steps("- [ ] Decide on Linear"))).toEqual([
      "Decide on Linear",
      "Ship it",
    ]);
  });

  test("a manager's write that drops a hold is refused; it may add one; the owner lifts one", async () => {
    const p = project();
    const manager = store.ensureManager(p.id);
    const by = managerAsker(manager);
    engine.desk.writePlan(
      p.id,
      steps("- [ ] Poll issues", `- [ ] Decide on Linear ${HOLD}`),
      "you",
      0,
    );

    const lifted = await engine.runMove(
      "plan",
      {
        project: "Billing",
        text: "- [ ] Poll issues\n- [ ] Decide on Linear\n",
        base: "1",
      },
      by,
    );
    expect(lifted).toMatchObject({ ok: false });
    expect(lifted.result).toContain("a hold is the owner's to lift");
    expect(lifted.result).toContain('"Decide on Linear"');
    expect(store.latestPlanVersion(p.id)!.n).toBe(1);

    const added = await engine.runMove(
      "plan",
      {
        project: "Billing",
        text: `- [ ] Poll issues ${HOLD}\n- [ ] Decide on Linear ${HOLD}\n`,
        base: "1",
      },
      by,
    );
    expect(added).toMatchObject({ ok: true });

    // Putting back version 1 would lift the hold it added: also refused.
    const revert = await engine.runMove("plan_revert", { to: "1" }, by);
    expect(revert).toMatchObject({ ok: false });

    const owner = await engine.runMove("plan", {
      project: "Billing",
      text: "- [ ] Poll issues\n- [ ] Decide on Linear\n",
      base: "2",
    });
    expect(owner).toMatchObject({ ok: true });
    expect(
      parsePlan(store.latestPlanVersion(p.id)!.text).steps.some((s) => s.hold),
    ).toBe(false);
  });
});
