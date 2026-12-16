import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { documents, DocSource } from "../src/documents";
import { Engine } from "../src/engine";
import {
  journalFile,
  journalTick,
  lineChanges,
  versionWords,
} from "../src/journal";
import { managerAsker } from "../src/moves";
import {
  currentPlan,
  planFile,
  readPlan,
  STEPS_CLOSE,
  STEPS_OPEN,
} from "../src/plan";
import type { Store } from "../src/store";
import { projectNode, subjectKey, taskNode } from "../src/subjects";
import { Kind, TurnRole } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { config, fakeBrain, freshHome, testConfig } from "./support/helpers";
import { frozenClock } from "./support/clock";
import { testSeams, useMux } from "./support/seams";

let store: Store;

frozenClock();

let engine: Engine;

beforeEach(() => {
  store = freshHome({ journal: { enabled: true } });
  fakeBrain(() => null);
  useMux(new FakeMux());
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

const PR = "https://github.com/acme/api/pull/88";
const PAGE =
  "https://www.notion.so/acme/Cutover-runbook-0123456789abcdef0123456789abcdef";

function project(name = "Billing") {
  return store.createProject({
    name,
    tmuxSession: name.toLowerCase(),
    repos: ["acme/api"],
  });
}

function planned() {
  const p = project();
  const csv = engine.desk.newTask("CSV export", Kind.coding, "", {
    projectId: p.id,
  });
  const text = [
    "# Billing",
    "",
    STEPS_OPEN,
    "## Export",
    `- [ ] CSV export [work](task:${csv.id})`,
    `- [x] Parse old invoices [pr](${PR})`,
    "- [ ] Gone task [work](task:9999)",
    "",
    "## Cutover",
    `- [ ] Switch DNS [runbook](${PAGE})`,
    STEPS_CLOSE,
    "",
  ].join("\n");
  const wrote = engine.desk.writePlan(p.id, text, "you", 0);
  expect(wrote).toMatchObject({ ok: true });
  return { p, csv, text };
}

describe("plans edges", () => {
  test("each version ties the project to every task and Subject it links", () => {
    const { p, csv } = planned();
    expect(store.planEdges(p.id).sort()).toEqual(
      [taskNode(csv.id), subjectKey(PR)!, subjectKey(PAGE)!].sort(),
    );
  });

  test("a line taken out takes its edge with it, and one added adds its", () => {
    const { p, csv, text } = planned();
    const next = text
      .replace(/- \[x\] Parse old invoices.*\n/, "")
      .replace(
        "## Cutover",
        "## Cutover\n- [ ] Docs [doc](https://example.com/guide)",
      );
    engine.desk.writePlan(p.id, next, "you", 1);
    const edges = store.planEdges(p.id);
    expect(edges).not.toContain(subjectKey(PR)!);
    expect(edges).toContain(taskNode(csv.id));
    expect(edges).toContain(subjectKey("https://example.com/guide")!);
  });

  test("a file edited outside Riker sets them too, as its version lands", () => {
    const { p } = planned();
    writeFileSync(planFile(store, p), "## Only prose now\n");
    expect(currentPlan(store, p).version).toBe(2);
    expect(store.planEdges(p.id)).toEqual([]);
  });

  test("related walks from one step's work to the rest of the plan", () => {
    const { p, csv } = planned();
    const near = store.related(PR);
    expect(near.tasks.map((t) => t.id)).toContain(csv.id);
    expect(near.subjects.map((s) => s.key)).toContain(subjectKey(PAGE)!);
    expect(
      store.related(taskNode(csv.id)).subjects.map((s) => s.key),
    ).toContain(subjectKey(PR)!);
    expect(store.related(projectNode(p.id)).tasks.map((t) => t.id)).toEqual([
      csv.id,
    ]);
  });

  test("the Docs tab lists what the plan links under the project, not as a link to take off", () => {
    const { p } = planned();
    const row = documents(store.documentSources()).find(
      (r) => r.key === subjectKey(PAGE),
    )!;
    expect(row.owners).toEqual([
      expect.objectContaining({
        source: DocSource.plan,
        projectId: p.id,
        taskId: null,
      }),
    ]);
  });

  test("they route and hold nothing: a planned PR is no task's thread", () => {
    planned();
    expect(store.openTaskForThread(PR)).toBeNull();
    expect(store.openTaskWith(subjectKey(PR)!)).toBeNull();
  });
});

describe("plan revert", () => {
  test("puts an earlier version back as a new one, edges and all", async () => {
    const { p, text } = planned();
    engine.desk.writePlan(
      p.id,
      `${STEPS_OPEN}\n## Cutover\n- [ ] Switch DNS\n${STEPS_CLOSE}\n`,
      "you",
      1,
    );
    expect(store.planEdges(p.id)).toEqual([]);

    const out = await engine.runMove("plan_revert", {
      project: "Billing",
      to: "1",
    });
    expect(out).toMatchObject({ ok: true });
    expect(out.result).toContain("version 1's text again (version 3)");
    expect(readPlan(store, p)).toBe(text.trimEnd() + "\n");
    const v3 = store.planVersion(p.id, 3)!;
    expect(v3).toMatchObject({ reverts: 1, by: "you" });
    expect(store.planEdges(p.id)).toContain(subjectKey(PR)!);
  });

  test("says why when there is nothing to put back", async () => {
    project("Search");
    const none = await engine.runMove("plan_revert", {
      project: "Search",
      to: "1",
    });
    expect(none).toMatchObject({ ok: false });
    expect(none.result).toContain("Search has no plan to put back");

    planned();
    const missing = await engine.runMove("plan_revert", {
      project: "Billing",
      to: "4",
    });
    expect(missing.result).toContain("versions 1 to 1, not 4");
    const same = await engine.runMove("plan_revert", {
      project: "Billing",
      to: "1",
    });
    expect(same.result).toContain("at version 1 already");
  });

  test("the manager hears of the owner's revert, and may make its own", async () => {
    const { p } = planned();
    engine.desk.writePlan(p.id, "## Rewritten\n", "you", 1);
    const manager = store.ensureManager(p.id);
    await engine.runMove("plan_revert", { project: "Billing", to: "1" });
    const heard = store
      .turnsForTask(manager.id)
      .filter((t) => t.role === TurnRole.trigger)
      .map((t) => t.body);
    expect(heard).toContain(
      "you put the plan back to version 1 (now version 3).",
    );

    const own = await engine.runMove(
      "plan_revert",
      { to: "2" },
      managerAsker(manager),
    );
    expect(own).toMatchObject({ ok: true });
    expect(store.planVersion(p.id, 4)!.reverts).toBe(2);
  });
});

describe("the journal's line per version", () => {
  test("counts the lines a version added and took out", () => {
    expect(lineChanges("", "a\nb\n")).toEqual({ added: 2, removed: 0 });
    expect(lineChanges("a\nb\nc\n", "a\nx\nc\nd\n")).toEqual({
      added: 2,
      removed: 1,
    });
    expect(lineChanges("a\nb\n", "b\na\n")).toEqual({ added: 1, removed: 1 });
  });

  test("words who wrote it, whether it put one back, and its counts", async () => {
    const { p } = planned();
    const manager = store.ensureManager(p.id);
    await engine.runMove(
      "plan",
      { text: "Prose only", base: "1", whole: "true" },
      managerAsker(manager),
    );
    await engine.runMove("plan_revert", { project: "Billing", to: "1" });
    expect(versionWords(store, store.planVersion(p.id, 1)!)).toBe(
      "written by you, +11 -0",
    );
    expect(versionWords(store, store.planVersion(p.id, 2)!)).toBe(
      "rewritten by the manager, +1 -11",
    );
    expect(versionWords(store, store.planVersion(p.id, 3)!)).toBe(
      "put back to version 1 by you, +11 -1",
    );
  });

  test("the tick writes one line per version after its first look", async () => {
    const { p } = planned();
    expect(await journalTick(store, testSeams(), config())).toBe(0);
    engine.desk.writePlan(
      p.id,
      `${STEPS_OPEN}\n## Export\n- [ ] CSV\n${STEPS_CLOSE}\n`,
      "you",
      1,
    );
    await engine.runMove("plan_revert", { project: "Billing", to: "1" });
    await journalTick(store, testSeams(), config());
    const text = readFileSync(journalFile(store, p), "utf8");
    expect(text).toContain("plan v2  rewritten by you, +1 -8");
    expect(text).toContain("plan v3  put back to version 1 by you, +8 -1");
    expect(text).not.toContain("plan v1");
    expect(text.indexOf("plan v3")).toBeLessThan(text.indexOf("plan v2"));
    expect(await journalTick(store, testSeams(), config())).toBe(0);
  });

  test("a project with its journal off gets no line", async () => {
    const { p } = planned();
    store.updateProject(p.id, { journal: 0 });
    await journalTick(store, testSeams(), config());
    engine.desk.writePlan(p.id, "## Export\n", "you", 1);
    await journalTick(store, testSeams(), config());
    expect(() => readFileSync(journalFile(store, p), "utf8")).toThrow();
  });
});
