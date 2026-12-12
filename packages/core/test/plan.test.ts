import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { whereThingsStand } from "../src/assistant";
import { Engine } from "../src/engine";
import { projectContext, projectLine } from "../src/lookup";
import { managerSystem, projectPicture } from "../src/manager";
import { managerAsker } from "../src/moves";
import { setMux } from "../src/mux";
import { docDraftsDir } from "../src/paths";
import {
  currentPlan,
  parsePlan,
  planFile,
  planForTask,
  planLines,
  projectPlan,
  readAgainstWork,
  readPlan,
} from "../src/plan";
import * as store from "../src/store";
import { Kind, TaskStatus } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
import { frozenClock } from "./support/clock";

frozenClock();

let engine: Engine;

beforeEach(() => {
  freshHome({ repos: { "acme/api": "/src/api" } });
  fakeBrain(() => null);
  setMux(new FakeMux());
  engine = new Engine({ config: testConfig() });
});

function project(name = "Billing") {
  return store.createProject({
    name,
    tmuxSession: name.toLowerCase(),
    repos: ["acme/api"],
  });
}

function taskIn(projectId: number, title: string) {
  return engine.desk.newTask(title, Kind.coding, "", { projectId });
}

function draft(name: string, text: string): string {
  const file = join(docDraftsDir(), name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

const SAMPLE = `# Billing
Invoices out of the old system, onto Stripe.

## Export
- [ ] CSV export [work](task:7)
- [x] Parse old invoices [pr](https://github.com/acme/api/pull/88)

### Edge cases
- [ ] Credit notes

\`\`\`md
- [ ] not a step inside a fence
## not a heading
\`\`\`

## Cutover
Prose about the cutover.
- [ ] Switch DNS
`;

describe("parsePlan", () => {
  test("reads the title, opening, sections with their lines, and steps with their links", () => {
    const plan = parsePlan(SAMPLE);
    expect(plan.title).toBe("Billing");
    expect(plan.opening).toBe("Invoices out of the old system, onto Stripe.");
    expect(
      plan.sections.map((s) => [s.path.join(" > "), s.start, s.end]),
    ).toEqual([
      ["Export", 4, 15],
      ["Export > Edge cases", 8, 15],
      ["Cutover", 16, 19],
    ]);
    expect(plan.steps).toEqual([
      {
        line: 5,
        text: "CSV export",
        checked: false,
        addresses: ["task:7"],
        section: ["Export"],
      },
      {
        line: 6,
        text: "Parse old invoices",
        checked: true,
        addresses: ["https://github.com/acme/api/pull/88"],
        section: ["Export"],
      },
      {
        line: 9,
        text: "Credit notes",
        checked: false,
        addresses: [],
        section: ["Export", "Edge cases"],
      },
      {
        line: 18,
        text: "Switch DNS",
        checked: false,
        addresses: [],
        section: ["Cutover"],
      },
    ]);
  });

  test("an empty file is a plan of nothing", () => {
    expect(parsePlan("")).toMatchObject({
      title: null,
      opening: "",
      sections: [],
      steps: [],
    });
  });
});

describe("a project's plan", () => {
  test("is none at first: the project is a bucket, at version 0", () => {
    const p = project();
    expect(readPlan(p)).toBe("");
    expect(currentPlan(p).version).toBe(0);
    expect(projectPicture(p)).toContain("No plan: this project is a bucket");
    expect(projectLine(p)).not.toContain("plan");
  });

  test("the plan move writes it from the version it was drafted from, and counts each write", async () => {
    const p = project();
    const file = draft(
      "plan.md",
      "# Billing\nWhat it is for.\n\n## Export\n- [ ] CSV\n",
    );
    const out = await engine.runMove("plan", {
      project: "Billing",
      file,
      base: "0",
    });
    expect(out).toMatchObject({ ok: true });
    expect(out.result).toContain("version 1");
    expect(readPlan(p)).toContain("## Export");
    expect(currentPlan(p).version).toBe(1);

    const again = await engine.runMove("plan", {
      project: "Billing",
      text: "Just prose now",
      base: "1",
    });
    expect(again.result).toContain("version 2");
  });

  test("a file edited outside Riker is a version of its own, by the owner", () => {
    const p = project();
    expect(engine.desk.writePlan(p.id, "## A\n", "you", 0)).toMatchObject({
      ok: true,
    });
    writeFileSync(planFile(p), "## A\n- [ ] edited by hand\n");
    const now = currentPlan(p);
    expect(now.version).toBe(2);
    expect(store.planVersion(p.id, 2)!.by).toBe("you");
  });

  test("a rewrite drafted from an older version does not land: a task in the project carries it to the owner", async () => {
    const p = project();
    engine.desk.writePlan(p.id, "## A\n- [ ] one\n- [ ] two\n", "you", 0);
    writeFileSync(planFile(p), "## A\n- [ ] one\n- [ ] two\n- [ ] three\n");
    const manager = store.ensureManager(p.id);
    const out = await engine.runMove(
      "plan",
      {
        project: "Billing",
        text: "One rewritten line",
        base: "1",
      },
      managerAsker(manager),
    );
    expect(out).toMatchObject({ ok: true });
    expect(out.result).toContain("version 2 now, not 1");
    expect(readPlan(p)).toContain("three");
    const reconcile = store
      .listTasks()
      .find((t) => t.title.startsWith("Reconcile Billing's plan"))!;
    expect(reconcile.kind).toBe(Kind.task);
    expect(reconcile.project_id).toBe(p.id);
    expect(reconcile.summary).toContain("from version 1");
  });

  test("a manager writes only its own project's plan", async () => {
    project();
    const other = project("Search");
    const manager = store.ensureManager(other.id);
    const out = await engine.runMove(
      "plan",
      { project: "Billing", text: "x", base: "0" },
      managerAsker(manager),
    );
    expect(out).toMatchObject({ ok: false });
    expect(out.result).toContain("works only in Search");
  });

  test("a step's state comes from its work; ticks that disagree and unplanned tasks are said", () => {
    const p = project();
    const csv = taskIn(p.id, "CSV export");
    const parse = taskIn(p.id, "Parse old invoices");
    const stray = taskIn(p.id, "Something else");
    store.updateTask(parse.id, { status: TaskStatus.done });
    const text = [
      "## Export",
      `- [x] CSV export [work](task:${csv.id})`,
      `- [ ] Parse [work](task:${parse.id})`,
      "- [x] Talked to finance",
      "- [ ] Gone [work](task:9999)",
    ].join("\n");
    const r = readAgainstWork(p, text);
    expect(r.work.map((w) => w.done)).toEqual([false, true, true, false]);
    expect(r.done).toBe(2);
    expect(r.unplanned.map((t) => t.id)).toEqual([stray.id]);
    expect(r.disagree).toEqual([
      `line 2 "CSV export" is ticked, but ${store.taskRef(csv.id)} is not done`,
      'line 3 "Parse" is not ticked, but its work is done',
      'line 5 "Gone" links task:9999: no such task',
    ]);
  });
});

describe("the Plan tab's lines", () => {
  test("title, headings, steps with their work, and prose with links as their text", () => {
    const p = project();
    const csv = taskIn(p.id, "CSV export");
    const text = SAMPLE.replace("task:7", `task:${csv.id}`).replace(
      "Prose about the cutover.",
      "Prose, see [the runbook](https://example.com/runbook).",
    );
    const lines = planLines(readAgainstWork(p, text));
    const shape = lines.map((l) =>
      l.kind === "step"
        ? `step ${l.work.step.text}`
        : l.kind === "blank"
          ? "blank"
          : `${l.kind} ${l.text}`,
    );
    expect(shape).toEqual([
      "title Billing",
      "prose Invoices out of the old system, onto Stripe.",
      "blank",
      "heading Export",
      "step CSV export",
      "step Parse old invoices",
      "blank",
      "heading Edge cases",
      "step Credit notes",
      "blank",
      "prose ```md",
      "prose - [ ] not a step inside a fence",
      "prose ## not a heading",
      "prose ```",
      "blank",
      "heading Cutover",
      "prose Prose, see the runbook.",
      "step Switch DNS",
    ]);
    const steps = lines.filter((l) => l.kind === "step");
    expect(steps[0]).toMatchObject({ disagrees: false });
    expect(steps[0]?.kind === "step" && steps[0].work.tasks[0]?.id).toBe(
      csv.id,
    );
    // A URL no task holds is outside work, shown as its own chip.
    expect(steps[1]?.kind === "step" && steps[1].work.outside).toEqual([
      "https://github.com/acme/api/pull/88",
    ]);
  });

  test("a step whose tick and work disagree is marked", () => {
    const p = project();
    const csv = taskIn(p.id, "CSV export");
    const lines = planLines(
      readAgainstWork(p, `## Now\n- [x] CSV export [work](task:${csv.id})`),
    );
    expect(lines[1]).toMatchObject({ kind: "step", disagrees: true });
  });

  test("a bucket has no plan to read", () => {
    const p = project();
    expect(projectPlan(p.id)).toBeNull();
    mkdirSync(dirname(planFile(p)), { recursive: true });
    writeFileSync(planFile(p), "## Now\n- [ ] one\n");
    expect(projectPlan(p.id)?.work).toHaveLength(1);
  });
});

describe("who reads the plan", () => {
  function planned() {
    const p = project();
    const csv = taskIn(p.id, "CSV export");
    const other = taskIn(p.id, "Unplanned work");
    engine.desk.writePlan(
      p.id,
      [
        "# Billing",
        "Invoices onto Stripe.",
        "",
        "## Export",
        "Export comes first.",
        `- [ ] CSV export [work](task:${csv.id})`,
        "",
        "## Cutover",
        "- [ ] Switch DNS",
      ].join("\n"),
      "you",
      0,
    );
    return { p, csv, other };
  }

  test("the manager: the plan whole, its steps' work, and what disagrees", () => {
    const { p, csv, other } = planned();
    const picture = projectPicture(p);
    expect(picture).toContain("Plan (version 1, 0/2 steps done;");
    expect(picture).toContain("## Cutover");
    expect(picture).toContain(
      `line 6 CSV export: ${store.taskRef(csv.id)} open`,
    );
    expect(picture).toContain(
      `${store.taskRef(other.id)} (Unplanned work) is open and no step links it`,
    );
    expect(managerSystem(testConfig().get(), p)).toContain(
      "[work](task:412) for a task",
    );
  });

  test("a task: the opening, its own section, the outline and the file", () => {
    const { p, csv, other } = planned();
    const mine = planForTask(csv, p);
    expect(mine).toContain("Invoices onto Stripe.");
    expect(mine).toContain('step "CSV export", under Export:');
    expect(mine).toContain("Export comes first.");
    expect(mine).not.toContain("Switch DNS");
    expect(mine).toContain("- Export\n- Cutover");
    expect(mine).toContain(planFile(p));
    expect(projectContext(csv)).toContain("Export comes first.");
    expect(planForTask(other, p)).toContain(
      "No step in the plan links this task yet.",
    );
  });

  test("Home: each plan's counts and top sections", () => {
    planned();
    const where = whereThingsStand();
    expect(where).toContain("plan 0/2 steps done, 1 unplanned task");
    expect(where).toContain("plan: Export · Cutover");
  });
});
