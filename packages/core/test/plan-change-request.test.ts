import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { chatMovesHelp } from "../src/agents";
import { Engine } from "../src/engine";
import { managerSystem, wakeReason } from "../src/manager";
import { managerAsker } from "../src/moves";
import {
  currentPlan,
  planFile,
  planForTask,
  STEPS_CLOSE,
  STEPS_OPEN,
} from "../src/plan";
import { type Store, taskRef } from "../src/store";
import { Kind, TaskStatus, TurnRole } from "../src/types";
import { frozenClock } from "./support/clock";
import { FakeMux } from "./support/fake-mux";
import { testSeams, useMux } from "./support/seams";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";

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

function taskIn(projectId: number | null, title: string) {
  return engine.desk.newTask(title, Kind.general, "", {
    projectId: projectId ?? undefined,
  });
}

function writePlanFile(p: { id: number }, text: string) {
  const file = planFile(store, store.getProject(p.id)!);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const triggers = (managerId: number) =>
  store
    .turnsForTask(managerId)
    .filter((t) => t.role === TurnRole.trigger)
    .map((t) => t.body);

// A plan-driven project with a manager, `polling` linked to its first step.
function planned() {
  const p = project();
  const polling = taskIn(p.id, "Poll issues");
  writePlanFile(
    p,
    [
      "# Billing",
      "Bill customers monthly.",
      "",
      STEPS_OPEN,
      `- [ ] Poll issues every minute [work](task:${polling.id})`,
      "- [ ] Send invoices",
      STEPS_CLOSE,
      "",
    ].join("\n"),
  );
  const manager = store.ensureManager(p.id);
  return { p, polling, manager };
}

const ask = (
  taskId: number,
  args: Record<string, string>,
  by = `agent ${taskRef(taskId)}`,
) =>
  engine.runMove(
    "request_plan_changes",
    { task: taskRef(taskId), ...args },
    by,
  );

describe("request_plan_changes", () => {
  test("a task's agent wakes its manager with its ref, its step and its words; the plan is unchanged", async () => {
    const { p, polling, manager } = planned();
    const file = planFile(store, store.getProject(p.id)!);
    // The file written above is read as a version of its own first.
    const version = currentPlan(store, store.getProject(p.id)!).version;
    const before = readFileSync(file, "utf8");
    const ref = taskRef(polling.id);

    const out = await ask(polling.id, {
      change: "Split this step: the webhook half needs its own PR",
      step: "Poll issues",
    });
    expect(out).toMatchObject({ ok: true });
    expect(out.result).toContain(`asked Billing's manager`);

    expect(readFileSync(file, "utf8")).toBe(before);
    expect(store.latestPlanVersion(p.id)?.n).toBe(version);

    expect(engine.wakeOnEvents()).toEqual([manager.id]);
    const reason = triggers(manager.id).at(-1)!;
    expect(reason.split("\n")[0]).toBe(`${ref} asks for a plan change`);
    expect(reason).toContain(`Asked by its agent on ${ref} "Poll issues"`);
    expect(reason).toContain('About the step "Poll issues every minute"');
    expect(reason).toContain("the webhook half needs its own PR");
    expect(reason).toContain("accept it, adjust it or decline it");
    expect(reason).toContain(`move tell ${ref}`);
    expect(reason).not.toContain("revise the plan");

    // The manager's turn reading it changes nothing either.
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(store.latestPlanVersion(p.id)?.n).toBe(version);
  });

  test("without --step it names the task's own step", async () => {
    const { polling, manager } = planned();
    await ask(polling.id, { change: "Add a step to backfill old issues" });
    engine.wakeOnEvents();
    const ref = taskRef(polling.id);
    expect(triggers(manager.id).at(-1)).toContain(
      `It names no step; ${ref} is the step "Poll issues every minute".`,
    );
  });

  test("a step the plan lacks is refused, and nothing is queued", async () => {
    const { polling, manager } = planned();
    const out = await ask(polling.id, {
      change: "x",
      step: "Deploy to Mars",
    });
    expect(out).toMatchObject({ ok: false });
    expect(out.result).toContain('no step "Deploy to Mars"');
    expect(out.result).toContain("Leave --step out");
    expect(engine.wakeOnEvents()).toEqual([]);
    expect(triggers(manager.id)).toEqual([]);
  });

  test("a request held behind a manager's turn wakes it once that turn ends", async () => {
    const { polling, manager } = planned();
    const running = (
      engine.pool as unknown as { running: Map<number, unknown> }
    ).running;
    running.set(manager.id, {});
    await ask(polling.id, { change: "Merge the two steps" });
    expect(engine.wakeOnEvents()).toEqual([]);
    running.delete(manager.id);
    expect(engine.wakeOnEvents()).toEqual([manager.id]);
    expect(triggers(manager.id).at(-1)).toContain("Merge the two steps");
  });

  test("a task in no project, a bucket, or a plan without a manager is refused with why", async () => {
    const loose = taskIn(null, "Loose");
    const none = await ask(loose.id, { change: "x" });
    expect(none).toMatchObject({ ok: false });
    expect(none.result).toContain("is in no project");

    const bucket = project("Support");
    const inBucket = taskIn(bucket.id, "Triage");
    store.ensureManager(bucket.id);
    const noPlan = await ask(inBucket.id, { change: "x" });
    expect(noPlan).toMatchObject({ ok: false });
    expect(noPlan.result).toContain("Support has no plan");

    const solo = project("Solo");
    const inSolo = taskIn(solo.id, "Step one");
    writePlanFile(solo, `${STEPS_OPEN}\n- [ ] Step one\n${STEPS_CLOSE}\n`);
    const noManager = await ask(inSolo.id, { change: "x" });
    expect(noManager).toMatchObject({ ok: false });
    expect(noManager.result).toContain("Solo has no manager to ask");
  });

  test("an agent asks only for its own task, and the manager is told to write the plan itself", async () => {
    const { polling, manager } = planned();
    const other = taskIn(polling.project_id, "Other");
    const out = await ask(
      polling.id,
      { change: "x" },
      `agent ${taskRef(other.id)}`,
    );
    expect(out).toMatchObject({ ok: false });
    expect(out.result).toContain("an agent changes only its own task");

    const self = await ask(polling.id, { change: "x" }, managerAsker(manager));
    expect(self).toMatchObject({ ok: false });
    expect(self.result).toContain("you write the plan yourself");
    expect(engine.wakeOnEvents()).toEqual([]);
  });
});

describe("what each side reads", () => {
  test("the manager may accept, adjust or decline, and says why it declines; the move is not in its list", () => {
    const { p } = planned();
    const system = managerSystem(
      store,
      testConfig().get(),
      store.getProject(p.id)!,
    );
    expect(system).toContain("request_plan_changes");
    expect(system).toContain("you need not accept it");
    expect(system).toContain("accept it, adjust it, or decline it");
    expect(system).toContain("why when you decline");
    expect(system).not.toContain("- move request_plan_changes");
  });

  test("an agent's moves list it, and a plan task's brief says how to ask while there is a manager", () => {
    expect(chatMovesHelp()).toContain("request_plan_changes");
    const { p, polling, manager } = planned();
    const project = store.getProject(p.id)!;
    expect(planForTask(store, polling, project)).toContain(
      `move request_plan_changes ${taskRef(polling.id)}`,
    );
    store.updateTask(manager.id, { status: TaskStatus.done });
    expect(planForTask(store, polling, project)).not.toContain(
      "request_plan_changes",
    );
  });

  test("a wake with a done task and a request still says to revise the plan", () => {
    const reason = wakeReason([
      "RIKER-0012 done",
      "RIKER-0013 asks for a plan change\nThe request:\nsplit it",
    ]);
    expect(reason.split("\n")[0]).toBe(
      "RIKER-0012 done, RIKER-0013 asks for a plan change: revise the plan",
    );
    expect(reason).toContain("split it");
  });
});
