import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { whereThingsStand } from "../src/assistant";
import { Engine } from "../src/engine";
import { projectContext, projectLine } from "../src/lookup";
import { managerSystem, projectPicture } from "../src/manager";
import { managerAsker } from "../src/moves";
import { docDraftsDir } from "../src/paths";
import {
  currentPlan,
  draftedSteps,
  expandSteps,
  parsePlan,
  planFile,
  planForTask,
  planLines,
  projectPlan,
  readAgainstWork,
  readPlan,
  type PlanLine,
  spliceSteps,
  stepsSection,
  STEPS_CLOSE,
  STEPS_OPEN,
  stripBriefs,
} from "../src/plan";
import { type Store, taskRef } from "../src/store";
import { Kind, TaskStatus } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { askMove } from "./support/move-files";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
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

function taskIn(projectId: number, title: string) {
  return engine.desk.newTask(title, Kind.coding, "", { projectId });
}

const steps = (lines: PlanLine[]) => lines.filter((l) => l.kind === "step");

function draft(name: string, text: string): string {
  const file = join(docDraftsDir(), name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

const fence = (...lines: string[]) =>
  [STEPS_OPEN, ...lines, STEPS_CLOSE].join("\n");

const SAMPLE = `# Billing
Invoices out of the old system, onto Stripe.

${fence(
  "## Export",
  "- [ ] CSV export [work](task:7)",
  "- [x] Parse old invoices [pr](https://github.com/acme/api/pull/88)",
  "",
  "### Edge cases",
  "- [ ] Credit notes",
  "",
  "  What to change",
  "  Credit notes export as negative invoices.",
  "",
  "```md",
  "- [ ] not a step inside a fence",
  "## not a heading",
  "```",
  "",
  "## Cutover",
  "Prose about the cutover.",
  "- [ ] [Switch DNS](steps/12.md) [runbook](https://example.com/dns)",
)}

## Notes
- [ ] a checklist line outside the Steps section is prose
`;

describe("parsePlan", () => {
  test("reads the title, opening, sections, and steps only inside the Steps section", () => {
    const plan = parsePlan(SAMPLE);
    expect(plan.title).toBe("Billing");
    expect(plan.opening).toBe("Invoices out of the old system, onto Stripe.");
    expect(plan.stepsAt).toEqual({ open: 4, close: 23 });
    expect(
      plan.sections.map((s) => [s.path.join(" > "), s.start, s.end]),
    ).toEqual([
      ["Export", 5, 19],
      ["Export > Edge cases", 9, 19],
      ["Cutover", 20, 24],
      ["Notes", 25, 27],
    ]);
    expect(plan.steps).toEqual([
      {
        line: 6,
        end: 6,
        text: "CSV export",
        checked: false,
        addresses: ["task:7"],
        section: ["Export"],
        task: null,
        body: "",
        indent: 0,
        hold: false,
      },
      {
        line: 7,
        end: 7,
        text: "Parse old invoices",
        checked: true,
        addresses: ["https://github.com/acme/api/pull/88"],
        section: ["Export"],
        task: null,
        body: "",
        indent: 0,
        hold: false,
      },
      {
        line: 10,
        end: 13,
        text: "Credit notes",
        checked: false,
        addresses: [],
        section: ["Export", "Edge cases"],
        task: null,
        body: "What to change\nCredit notes export as negative invoices.",
        indent: 0,
        hold: false,
      },
      {
        line: 22,
        end: 22,
        text: "Switch DNS",
        checked: false,
        addresses: ["task:12", "https://example.com/dns"],
        section: ["Cutover"],
        task: 12,
        body: "",
        indent: 0,
        hold: false,
      },
    ]);
  });

  test("a plan without the markers has no steps", () => {
    const plan = parsePlan("# A\nWhat for.\n\n## Now\n- [ ] one\n");
    expect(plan.stepsAt).toBeNull();
    expect(plan.steps).toEqual([]);
    expect(plan.opening).toBe("What for.");
  });

  test("an empty file is a plan of nothing", () => {
    expect(parsePlan("")).toMatchObject({
      title: null,
      opening: "",
      sections: [],
      steps: [],
      stepsAt: null,
    });
  });
});

describe("the Steps section", () => {
  test("is spliced into the plan as it is, the rest of the file kept", () => {
    const text = `# A\nOpening.\n\n${fence("- [ ] old")}\n\n## Notes\nkept\n`;
    expect(stepsSection(text)).toBe("- [ ] old");
    const next = spliceSteps(text, "- [ ] new\n- [ ] two");
    expect(next).toBe(
      `# A\nOpening.\n\n${fence("", "- [ ] new\n- [ ] two", "")}\n\n## Notes\nkept\n`,
    );
    expect(draftedSteps(`prose\n${fence("- [ ] x")}`)).toBe("- [ ] x");
    expect(draftedSteps("- [ ] bare")).toBe("- [ ] bare");
  });

  test("a brief laid under its step for a reader comes back out of a draft", () => {
    const text = fence("- [ ] [Poll](steps/4.md)", "- [ ] Next");
    const shown = expandSteps(text, () => "What to change\nPoll it.", {
      marked: true,
    });
    expect(shown).toContain("  What to change\n  Poll it.");
    expect(shown).toContain("<!-- riker:brief steps/4.md");
    expect(stripBriefs(shown)).toBe(text);
    const folded = expandSteps(text, () => "brief", { fold: () => true });
    expect(folded).toBe(text);
  });
});

describe("a project's plan", () => {
  test("is none at first: the project is a bucket, at version 0", () => {
    const p = project();
    expect(readPlan(store, p)).toBe("");
    expect(currentPlan(store, p).version).toBe(0);
    expect(projectPicture(store, p)).toContain(
      "No plan: this project is a bucket",
    );
    expect(projectLine(store, p)).not.toContain("plan");
  });

  test("the plan move writes it from the version it was drafted from, and counts each write", async () => {
    const p = project();
    const file = draft(
      "plan.md",
      `# Billing\nWhat it is for.\n\n${fence("## Export", "- [ ] CSV")}\n`,
    );
    const first = await askMove(engine, "plan", {
      project: "Billing",
      file,
      base: "0",
    });
    expect(first.result).toContain("no Steps section yet");
    const out = await askMove(engine, "plan", {
      project: "Billing",
      file: draft("plan.md", readFileSync(file, "utf8")),
      base: "0",
      whole: "true",
    });
    expect(out).toMatchObject({ ok: true });
    expect(out.result).toContain("version 1");
    expect(readPlan(store, p)).toContain("## Export");
    expect(currentPlan(store, p).version).toBe(1);

    const again = await engine.runMove("plan", {
      project: "Billing",
      text: "- [ ] Just one step now",
      base: "1",
    });
    expect(again.result).toContain("version 2");
    expect(readPlan(store, p)).toBe(
      `# Billing\nWhat it is for.\n\n${fence("", "- [ ] Just one step now", "")}\n`,
    );
  });

  test("the owner's edit to the prose never crosses a Steps write; an edit to the steps does", async () => {
    const p = project();
    engine.desk.writePlan(
      p.id,
      `# Billing\nWhat for.\n\n${fence("- [ ] one")}\n`,
      "you",
      0,
    );
    writeFileSync(
      planFile(store, p),
      `# Billing\nWhat for, said better.\n\n${fence("- [ ] one")}\n`,
    );
    const manager = store.ensureManager(p.id);
    const ok = await engine.runMove(
      "plan",
      { project: "Billing", text: "- [ ] one\n- [ ] two", base: "1" },
      managerAsker(manager),
    );
    expect(ok.result).toContain("version 3");
    expect(readPlan(store, p)).toContain("What for, said better.");
    expect(readPlan(store, p)).toContain("- [ ] two");

    writeFileSync(
      planFile(store, p),
      readPlan(store, p).replace("- [ ] two", "- [x] two"),
    );
    const crossed = await engine.runMove(
      "plan",
      { project: "Billing", text: "- [ ] three", base: "3" },
      managerAsker(manager),
    );
    expect(crossed.result).toContain("version 4 now, not 3");
    expect(readPlan(store, p)).not.toContain("three");
  });

  test("a file edited outside Riker is a version of its own, by the owner", () => {
    const p = project();
    expect(engine.desk.writePlan(p.id, "## A\n", "you", 0)).toMatchObject({
      ok: true,
    });
    writeFileSync(planFile(store, p), "## A\n- [ ] edited by hand\n");
    const now = currentPlan(store, p);
    expect(now.version).toBe(2);
    expect(store.planVersion(p.id, 2)!.by).toBe("you");
  });

  test("a rewrite drafted from an older version does not land: a task in the project carries it to the owner", async () => {
    const p = project();
    engine.desk.writePlan(
      p.id,
      fence("## A", "- [ ] one", "- [ ] two"),
      "you",
      0,
    );
    writeFileSync(
      planFile(store, p),
      fence("## A", "- [ ] one", "- [ ] two", "- [ ] three"),
    );
    const manager = store.ensureManager(p.id);
    const out = await engine.runMove(
      "plan",
      {
        project: "Billing",
        text: "- [ ] One rewritten line",
        base: "1",
      },
      managerAsker(manager),
    );
    expect(out).toMatchObject({ ok: true });
    expect(out.result).toContain("version 2 now, not 1");
    expect(readPlan(store, p)).toContain("three");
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
    const text = fence(
      "## Export",
      `- [x] CSV export [work](task:${csv.id})`,
      `- [ ] Parse [work](task:${parse.id})`,
      "- [x] Talked to finance",
      "- [ ] Gone [work](task:9999)",
    );
    const r = readAgainstWork(store, p, text);
    expect(r.work.map((w) => w.done)).toEqual([false, true, true, false]);
    expect(r.done).toBe(2);
    expect(r.unplanned.map((t) => t.id)).toEqual([stray.id]);
    expect(r.disagree).toEqual([
      `line 3 "CSV export" is ticked, but ${taskRef(csv.id)} is not done`,
      'line 4 "Parse" is not ticked, but its work is done',
      'line 6 "Gone" links task:9999: no such task',
    ]);
    expect(readAgainstWork(store, p, "## A\n- [ ] one\n").disagree).toEqual([
      expect.stringContaining("checklist lines but no Steps section"),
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
    const lines = planLines(readAgainstWork(store, p, text));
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
      "blank",
      "heading Notes",
      "prose - [ ] a checklist line outside the Steps section is prose",
    ]);
    // A step's body goes under it, not as lines of its own.
    expect(steps(lines)[2]).toMatchObject({
      body: ["What to change", "Credit notes export as negative invoices."],
    });
    const made = steps(lines);
    expect(made[0]).toMatchObject({ disagrees: false });
    expect(made[0]?.kind === "step" && made[0].work.tasks[0]?.id).toBe(csv.id);
    // A URL no task holds is outside work, shown as its own chip.
    expect(made[1]?.kind === "step" && made[1].work.outside).toEqual([
      "https://github.com/acme/api/pull/88",
    ]);
  });

  test("a step whose tick and work disagree is marked", () => {
    const p = project();
    const csv = taskIn(p.id, "CSV export");
    const lines = planLines(
      readAgainstWork(
        store,
        p,
        fence("## Now", `- [x] CSV export [work](task:${csv.id})`),
      ),
    );
    expect(lines[1]).toMatchObject({ kind: "step", disagrees: true });
  });

  test("a bucket has no plan to read", () => {
    const p = project();
    expect(projectPlan(store, p.id)).toBeNull();
    mkdirSync(dirname(planFile(store, p)), { recursive: true });
    writeFileSync(planFile(store, p), fence("## Now", "- [ ] one"));
    expect(projectPlan(store, p.id)?.work).toHaveLength(1);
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
        fence(
          "## Export",
          "Export comes first.",
          `- [ ] CSV export [work](task:${csv.id})`,
          "- [x] Old export read",
          "",
          "## Cutover",
          "- [ ] Switch DNS",
        ),
      ].join("\n"),
      "you",
      0,
    );
    return { p, csv, other };
  }

  test("the manager: the plan whole, its steps' work, and what disagrees", () => {
    const { p, csv, other } = planned();
    const picture = projectPicture(store, p);
    expect(picture).toContain("Plan (version 1, 1/3 steps done;");
    expect(picture).toContain("## Cutover");
    expect(picture).toContain(`line 7 CSV export: ${taskRef(csv.id)} open`);
    expect(picture).toContain(
      `${taskRef(other.id)} (Unplanned work) is open and no step links it`,
    );
    expect(managerSystem(store, testConfig().get(), p)).toContain(
      "[Poll issues](steps/412.md)",
    );
  });

  test("a task: the opening, its own section, the outline and the file", () => {
    const { p, csv, other } = planned();
    const mine = planForTask(store, csv, p);
    expect(mine).toContain("Invoices onto Stripe.");
    expect(mine).toContain('step "CSV export", under Export.');
    expect(mine).toContain(
      "The other steps in Export:\n- [x] Old export read (not made yet)",
    );
    expect(mine).not.toContain("Switch DNS");
    expect(mine).toContain("- Export\n- Cutover");
    expect(mine).toContain(planFile(store, p));
    expect(projectContext(store, csv)).toContain("Old export read");
    expect(planForTask(store, other, p)).toContain(
      "No step in the plan links this task yet.",
    );
  });

  test("Home: each plan's counts and top sections", () => {
    planned();
    const where = whereThingsStand(store);
    expect(where).toContain("plan 1/3 steps done, 1 unplanned task");
    expect(where).toContain("plan: Export · Cutover");
  });
});
