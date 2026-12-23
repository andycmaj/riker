import { beforeEach, describe, expect, test } from "bun:test";
import { codingLaunch } from "../src/agents";
import { Engine } from "../src/engine";
import { projectDetail } from "../src/lookup";
import { MANAGER_DENIED } from "../src/moves";
import { pluginOf } from "../src/plugins";
import type { SyncSettings } from "../src/sync-target";
import type { Store } from "../src/store";
import { bindingFor, IGNORED, SYNC_STATES } from "../src/sync";
import {
  openSetupTask,
  setupProject,
  SYNC_SETUP_START,
} from "../src/sync-setup";
import { Kind, TaskStatus, type ProjectRow } from "../src/types";
import { frozenClock } from "./support/clock";
import { FakeMux } from "./support/fake-mux";
import { FakeTarget } from "./support/fake-sync-target";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
import { testSeams, useMux } from "./support/seams";

frozenClock(new Date("2026-12-20T12:00:00.000Z"));

let store: Store;
let target: FakeTarget;
let engine: Engine;

beforeEach(() => {
  store = freshHome();
  fakeBrain(() => null);
  useMux(new FakeMux());
  target = new FakeTarget();
  engine = new Engine({
    store,
    seams: testSeams(),
    config: testConfig(),
    plugins: [pluginOf("fake", { syncTargets: [target] })],
  });
});

const SETTINGS: SyncSettings = {
  target: "fake",
  taskStates: Object.fromEntries(SYNC_STATES.map((s) => [s, "Doing"])),
  projectStates: { active: "Doing", done: "Done", archived: IGNORED },
  targetSettings: { board: 3 },
};

function project(name = "Billing"): ProjectRow {
  return store.createProject({
    name,
    tmuxSession: name.toLowerCase(),
    repos: [],
  });
}

const propose = (p: ProjectRow, by = "you", text = JSON.stringify(SETTINGS)) =>
  engine.runMove("sync_propose", { project: p.name, text }, by);

describe("sync_propose and the owner's approval", () => {
  test("a valid draft waits on a System task; y binds the project and closes the task", async () => {
    const p = project();
    const out = await propose(p);
    expect(out.ok).toBe(true);
    expect(out.result).toContain(
      "the owner approves (y) or rejects (x) it there",
    );
    expect(bindingFor(store, p.id)).toBeNull();
    const task = openSetupTask(store, p.id)!;
    expect(task.kind).toBe(Kind.system);
    const shown = store.turnsForTask(task.id).at(-1)!.body;
    expect(shown).toContain("Sync Billing to fake: items in the fake tracker");
    expect(shown).toContain("- archived: ignored");
    expect(shown).toContain('"board": 3');

    expect(engine.desk.acceptDocs(task.id)).toBe("Billing now syncs to fake");
    expect(bindingFor(store, p.id)?.settings).toEqual(SETTINGS);
    expect(store.getTask(task.id)?.status).toBe(TaskStatus.done);
  });

  test("x rejects it: nothing is bound", async () => {
    const p = project();
    await propose(p);
    const task = openSetupTask(store, p.id)!;
    expect(engine.desk.rejectDocs(task.id)).toContain("sync proposal rejected");
    expect(bindingFor(store, p.id)).toBeNull();
  });

  test("a draft core or the target finds wrong is not proposed, and says why", async () => {
    const p = project();
    const bad = await propose(
      p,
      "you",
      JSON.stringify({ ...SETTINGS, taskStates: {} }),
    );
    expect(bad.result).toStartWith(
      "not proposed:\n- taskStates.open is not mapped",
    );
    target.checkErrors = ["no board 3"];
    const checked = await propose(p);
    expect(checked.result).toBe("not proposed:\n- no board 3");
    expect(openSetupTask(store, p.id)).toBeNull();
  });

  test("only the project's own setup interview may propose as an agent", async () => {
    const p = project();
    const other = project("Misc");
    engine.desk.setupSync(p.id);
    const setup = openSetupTask(store, p.id)!;
    expect(setupProject(store, setup)).toBe(p.id);
    const coding = store.createTask({
      title: "Work",
      kind: Kind.coding,
      channel: "owner",
      projectId: p.id,
    });

    expect(
      (await propose(p, `agent RIKER-${String(coding.id).padStart(4, "0")}`))
        .ok,
    ).toBe(false);
    const ref = `agent RIKER-${String(setup.id).padStart(4, "0")}`;
    const wrong = await propose(other, ref);
    expect(wrong.result).toContain(
      "only Misc's sync setup may propose its binding",
    );
    expect((await propose(p, ref)).ok).toBe(true);
  });
});

describe("the setup interview", () => {
  test("its System task runs interactive claude with the sync brief", () => {
    const p = project();
    expect(engine.desk.setupSync(p.id)).toContain(
      "Billing: sync setup starting in RIKER-",
    );
    const task = openSetupTask(store, p.id)!;
    expect(task.title).toBe("Sync: set up Billing");
    const launch = codingLaunch(store, testConfig().get(), task);
    expect(launch.argv.at(-1)).toBe(SYNC_SETUP_START);
  });

  test("with no target installed it says so and makes no task", () => {
    const bare = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
    });
    const p = project();
    expect(bare.desk.setupSync(p.id)).toBe(
      "no sync target installed: a plugin brings one",
    );
    expect(openSetupTask(store, p.id)).toBeNull();
  });

  test("sync_describe lists the targets, then reads one", async () => {
    expect((await engine.runMove("sync_describe", {})).result).toBe(
      "sync targets: fake",
    );
    expect(
      (await engine.runMove("sync_describe", { target: "fake" })).result,
    ).toBe("states: Todo, Doing, Done");
  });
});

describe("owner-only moves", () => {
  test("a manager and a coding agent may not set up, stop or force sync, or mark a project", async () => {
    for (const verb of [
      "sync_setup",
      "sync_propose",
      "sync_unbind",
      "sync_now",
      "project_done",
      "project_reopen",
    ]) {
      expect(MANAGER_DENIED.has(verb)).toBe(true);
    }
    const p = project();
    const coding = store.createTask({
      title: "Work",
      kind: Kind.coding,
      channel: "owner",
      projectId: p.id,
    });
    const out = await engine.runMove(
      "project_done",
      { project: p.name },
      `agent RIKER-${String(coding.id).padStart(4, "0")}`,
    );
    expect(out.ok).toBe(false);
    expect(store.getProject(p.id)?.done_at).toBeNull();
  });

  test("project_done and project_reopen are the owner's mark, shown on the project", async () => {
    const p = project();
    expect(
      (await engine.runMove("project_done", { project: p.name })).result,
    ).toBe("Billing: marked done");
    expect(
      (await engine.runMove("project_done", { project: p.name })).result,
    ).toBe("Billing is already done");
    expect(projectDetail(store, store.getProject(p.id)!)).toContain(
      "Marked done by the owner 2026-12-20",
    );
    expect(
      (await engine.runMove("project_reopen", { project: p.name })).result,
    ).toBe("Billing: reopened");
    expect(store.getProject(p.id)?.done_at).toBeNull();
  });

  test("sync_unbind stops a bound project; the detail shows where it syncs until then", async () => {
    const p = project();
    await propose(p);
    engine.desk.acceptDocs(openSetupTask(store, p.id)!.id);
    expect(projectDetail(store, store.getProject(p.id)!)).toContain(
      "Sync: fake; bound 2026-12-20",
    );
    expect(
      (await engine.runMove("sync_unbind", { project: p.name })).result,
    ).toBe("Billing: sync stopped; nothing in the target was deleted");
    expect(projectDetail(store, store.getProject(p.id)!)).not.toContain(
      "Sync:",
    );
  });
});
