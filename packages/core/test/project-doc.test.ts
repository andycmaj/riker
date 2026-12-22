import { beforeEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { codingBrief, turnPrompt } from "../src/agents";
import { Engine } from "../src/engine";
import { journalFile, writeJournal } from "../src/journal";
import {
  projectContext,
  projectDetail,
  projectLine,
  taskLine,
} from "../src/lookup";
import { MOVES } from "../src/moves";
import {
  applyProjectDoc,
  parseProjectDoc,
  renderProjectDoc,
} from "../src/project-doc";
import { type Store, taskRef } from "../src/store";
import {
  hasPlan,
  planFile,
  readPlan,
  STEPS_CLOSE,
  STEPS_OPEN,
  withBrief,
} from "../src/plan";
import { Kind, TaskStatus } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome, testConfig, config } from "./support/helpers";
import { testSeams, useMux } from "./support/seams";

let store: Store;

let engine: Engine;

beforeEach(() => {
  store = freshHome();
  fakeBrain(() => null);
  useMux(new FakeMux());
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

const notion = "https://notion.so/ledger-plan";

function ledger() {
  return store.createProject({ name: "Ledger", tmuxSession: "ledger" });
}

describe("project docs, and the moves goals and briefs had", () => {
  test("moves attach and take off docs", async () => {
    const p = ledger();
    const link = await engine.runMove("project_link", {
      project: "Ledger",
      url: notion,
      title: "the plan",
    });
    expect(link.result).toBe(`linked the plan (${notion}) to Ledger`);
    expect(store.linksForProject(p.id).map((l) => [l.url, l.title])).toEqual([
      [notion, "the plan"],
    ]);

    const bad = await engine.runMove("project_link", {
      project: "Ledger",
      url: "javascript:alert(1)",
    });
    expect(bad.ok).toBe(false);
    const miss = await engine.runMove("project_unlink", {
      project: "Ledger",
      url: "https://x.test",
    });
    expect(miss.result).toBe(
      `Ledger has no link https://x.test. Links: ${notion}`,
    );
    expect(
      (
        await engine.runMove("project_unlink", {
          project: "Ledger",
          url: notion,
        })
      ).ok,
    ).toBe(true);
    expect(store.linksForProject(p.id)).toEqual([]);
  });

  test("goal, goal_new, goal_set and project_brief are no moves", async () => {
    ledger();
    for (const verb of ["goal", "goal_new", "goal_set", "project_brief"]) {
      const out = await engine.runMove(verb, { project: "Ledger" });
      expect(out.ok).toBe(false);
      expect(out.result).toStartWith(`no move ${verb}:`);
    }
    expect(MOVES.new.args).not.toHaveProperty("goal");
  });

  test("new in a plan-driven project says to link it in its step", async () => {
    const p = ledger();
    const made = await engine.runMove("new", {
      title: "Tidy",
      project: "Ledger",
    });
    const tidy = store.listTasks().at(-1)!;
    expect(made.result).toBe(
      `${taskRef(tidy.id)} made (general in project Ledger)`,
    );

    engine.desk.writePlan(p.id, "## Export\n- [ ] CSV\n", "you", 0);
    const planned = await engine.runMove("new", {
      title: "CSV",
      project: "Ledger",
    });
    const csv = store.listTasks().at(-1)!;
    expect(planned.result).toContain(
      `Link it into its step of Ledger's plan with: step ${taskRef(csv.id)} --step "<the step's text>"`,
    );
  });
});

describe("what a project says it is for", () => {
  test("a bucket shows its brief from before plans; a plan-driven one its plan's opening", () => {
    const p = ledger();
    store.updateProject(p.id, { brief: "Ship the ledger export." });
    const loose = engine.desk.newTask("c", Kind.general, "", {
      projectId: p.id,
    });
    const done = engine.desk.newTask("d", Kind.general, "", {
      projectId: p.id,
    });
    store.updateTask(done.id, { status: TaskStatus.done });

    const bucket = projectDetail(store, store.getProject(p.id)!);
    expect(bucket).toContain(
      "No plan: a bucket of tasks.\nBrief (from before plans):\nShip the ledger export.",
    );
    expect(bucket).toContain(`Open tasks:\n  ${taskLine(store, loose)}`);
    expect(bucket).not.toContain(taskLine(store, done));
    expect(bucket).not.toMatch(/goal/i);
    expect(projectLine(store, p)).not.toMatch(/goal/i);

    const q = store.createProject({ name: "Books", tmuxSession: "books" });
    engine.desk.writePlan(
      q.id,
      "# Books\nClose the month.\n\n## A\n",
      "you",
      0,
    );
    const planned = projectDetail(store, store.getProject(q.id)!);
    expect(planned).toContain(`Plan: ${planFile(store, q)}\nClose the month.`);
  });
});

describe("what a task in a project is told", () => {
  test("in a bucket: its brief from before plans and its docs", () => {
    const p = ledger();
    store.updateProject(p.id, { brief: "Ship the ledger export." });
    store.addProjectEdge(p.id, notion, "you", "the plan");
    const task = engine.desk.newTask("x", Kind.coding, "do x", {
      projectId: p.id,
    });
    const context = projectContext(store, task);
    expect(context).toBe(
      [
        "## The project: Ledger",
        "Ship the ledger export.",
        `Project doc: the plan ${notion}`,
      ].join("\n"),
    );
    expect(codingBrief(store, config(), task)).toContain(context);
    expect(turnPrompt(store, task, [], "test")).toContain(context);
  });

  test("in a plan-driven project: the plan, never a goal line", () => {
    const p = ledger();
    const task = engine.desk.newTask("x", Kind.coding, "do x", {
      projectId: p.id,
    });
    engine.desk.writePlan(
      p.id,
      `# Ledger\nShip it.\n\n${STEPS_OPEN}\n## Export\n- [ ] CSV [work](task:${task.id})\n${STEPS_CLOSE}\n`,
      "you",
      0,
    );
    const context = projectContext(store, task);
    expect(context).toStartWith(
      "## The project: Ledger\nThe project's plan opens:\nShip it.",
    );
    expect(context).toContain(
      'This task is the plan\'s step "CSV", under Export',
    );
    expect(context).not.toMatch(/goal/i);
  });

  test("a project with nothing written adds nothing", () => {
    const p = ledger();
    const task = engine.desk.newTask("x", Kind.coding, "", { projectId: p.id });
    expect(projectContext(store, task)).toBe("");
    expect(codingBrief(store, config(), task)).not.toContain("## The project");
  });
});

describe("a brief goes into the plan's opening", () => {
  test("after the writer's opening and before the first section, once", () => {
    expect(withBrief("# L\nOurs.\n\n## A\n- [ ] x\n", "Theirs.")).toBe(
      "# L\nOurs.\n\nTheirs.\n\n## A\n- [ ] x\n",
    );
    expect(withBrief("## A\n- [ ] x\n", "Theirs.")).toBe(
      "Theirs.\n\n## A\n- [ ] x\n",
    );
    expect(withBrief("# L\n", "Theirs.")).toBe("# L\n\nTheirs.\n");
    const once = withBrief("# L\n## A\n", "Theirs.");
    expect(withBrief(once, "Theirs.")).toBe(once);
    expect(withBrief("# L\n", "  ")).toBe("# L\n");
  });

  test("a plan's write takes the brief in and clears it", () => {
    const p = ledger();
    store.updateProject(p.id, { brief: "Ship the ledger export." });
    const wrote = engine.desk.writePlan(
      p.id,
      "## Export\n- [ ] CSV\n",
      "manager RIKER-0001",
      0,
    );
    expect(wrote).toMatchObject({ ok: true });
    expect(readPlan(store, store.getProject(p.id)!)).toBe(
      "Ship the ledger export.\n\n## Export\n- [ ] CSV\n",
    );
    expect(store.getProject(p.id)!.brief).toBe("");
  });

  test("a stale write leaves the brief where it is", () => {
    const p = ledger();
    engine.desk.writePlan(p.id, "## A\n", "you", 0);
    store.updateProject(p.id, { brief: "Ship it." });
    expect(engine.desk.writePlan(p.id, "## B\n", "you", 0)).toMatchObject({
      ok: false,
    });
    expect(store.getProject(p.id)!.brief).toBe("Ship it.");
  });

  test("at start a plan-driven project folds its brief in; a bucket keeps its", () => {
    const planned = ledger();
    engine.desk.writePlan(planned.id, "# Ledger\n\n## A\n", "you", 0);
    store.updateProject(planned.id, { brief: "Ship it." });
    const bucket = store.createProject({ name: "Misc", tmuxSession: "misc" });
    store.updateProject(bucket.id, { brief: "Odds and ends." });
    const said = store.createProject({ name: "Said", tmuxSession: "said" });
    engine.desk.writePlan(said.id, "# Said\nAlready.\n\n## A\n", "you", 0);
    store.updateProject(said.id, { brief: "Already." });

    engine.desk.foldBriefs();

    const now = store.getProject(planned.id)!;
    expect(readPlan(store, now)).toBe("# Ledger\n\nShip it.\n\n## A\n");
    expect(now.brief).toBe("");
    expect(store.latestPlanVersion(planned.id)).toMatchObject({
      n: 2,
      by: "riker",
    });
    expect(store.getProject(bucket.id)!.brief).toBe("Odds and ends.");
    expect(hasPlan(store, store.getProject(bucket.id)!)).toBe(false);
    // An opening that already says it only drops the brief: no new version.
    expect(store.getProject(said.id)!.brief).toBe("");
    expect(store.latestPlanVersion(said.id)!.n).toBe(1);
  });

  test("a bucket's first plan opens on its brief and an empty Steps section", () => {
    const p = ledger();
    store.updateProject(p.id, { brief: "Ship it." });
    expect(engine.desk.plan(p.id)).toMatchObject({
      text: `# Ledger\n\nShip it.\n\n${STEPS_OPEN}\n\n${STEPS_CLOSE}\n`,
      version: 0,
    });
    expect(hasPlan(store, store.getProject(p.id)!)).toBe(false);
    store.updateProject(p.id, { brief: "" });
    expect(engine.desk.plan(p.id)!.text).toBe(
      `# Ledger\n\n${STEPS_OPEN}\n\n${STEPS_CLOSE}\n`,
    );
  });
});

describe("the project file the owner edits", () => {
  test("it renders repos and docs, no goals, and an unchanged file changes nothing", () => {
    const p = ledger();
    store.addProjectEdge(p.id, notion, "you", "the plan");
    const text = renderProjectDoc(
      store,
      testSeams(),
      store.getProject(p.id)!,
      config(),
    );
    expect(text).not.toMatch(/goal/i);
    expect(text).not.toContain("brief");
    expect(text).toContain(`## Docs\n- the plan ${notion}`);
    expect(parseProjectDoc(text)).toEqual({
      name: p.name,
      brief: "",
      repos: [],
      docs: [{ url: notion, title: "the plan" }],
      autoStart: false,
    });
    expect(
      applyProjectDoc(store, testSeams(), testConfig(), p.id, text, "you"),
    ).toBe("");
  });

  test("a bucket's brief shows under the title until the owner deletes it", () => {
    const p = ledger();
    store.updateProject(p.id, { brief: "Ship the ledger export." });
    const text = renderProjectDoc(
      store,
      testSeams(),
      store.getProject(p.id)!,
      config(),
    );
    expect(text).toContain(
      "-->\n\nShip the ledger export.\n\nAuto-start: off\n\n## Repos",
    );
    expect(
      applyProjectDoc(store, testSeams(), testConfig(), p.id, text, "you"),
    ).toBe("");
    expect(
      applyProjectDoc(
        store,
        testSeams(),
        testConfig(),
        p.id,
        text.replace("Ship the ledger export.\n", ""),
        "you",
      ),
    ).toBe("Ledger: brief dropped");
    expect(store.getProject(p.id)!.brief).toBe("");
  });

  test("text under the title of a project without a brief is not kept", () => {
    const p = ledger();
    const said = applyProjectDoc(
      store,
      testSeams(),
      testConfig(),
      p.id,
      "# Ledger\nShip it.\n## Goals\n- [ ] G1 old goal\n## Docs\n- https://example.com/spec",
      "you",
    );
    expect(said).toBe(
      "Ledger: the text under the title is not kept: say what the project is for in its plan (p,E), docs updated",
    );
    expect(store.getProject(p.id)!.brief).toBe("");
    expect(store.linksForProject(p.id).map((l) => l.url)).toEqual([
      "https://example.com/spec",
    ]);
  });

  test("a doc line without a title clears the old one", () => {
    const p = ledger();
    store.addProjectEdge(p.id, notion, "you", "the plan");
    applyProjectDoc(
      store,
      testSeams(),
      testConfig(),
      p.id,
      `## Docs\n- ${notion}`,
      "you",
    );
    expect(store.linksForProject(p.id).map((l) => l.title)).toEqual([null]);
  });
});

describe("renaming a project", () => {
  test("project_rename moves the journal folder, leaves a link and repoints its doc", async () => {
    await engine.runMove("project_new", { name: "Ledger" });
    const p = store.listProjects().find((x) => x.name === "Ledger")!;
    const task = engine.desk.newTask("Export CSV", Kind.coding, "", {
      projectId: p.id,
    });
    const before = writeJournal(store, p, "- an entry", "2026-11-24T10:00:00Z");
    expect(store.linksForProject(p.id).map((l) => l.url)).toEqual([before]);

    const out = await engine.runMove("project_rename", {
      project: "ledger",
      name: "Books",
    });
    expect(out.ok).toBe(true);
    expect(out.result).toStartWith(
      "Ledger is now Books (tmux session books); journal folder moved to",
    );
    const now = store.getProject(p.id)!;
    expect(now.name).toBe("Books");
    expect(store.getTask(task.id)!.project_id).toBe(p.id);
    const after = journalFile(store, now);
    expect(after).toBe(join(dirname(dirname(before)), "books", "journal.md"));
    expect(readFileSync(after, "utf8")).toContain("an entry");
    expect(lstatSync(dirname(before)).isSymbolicLink()).toBe(true);
    expect(readFileSync(before, "utf8")).toContain("an entry");
    expect(store.linksForProject(p.id)).toMatchObject([
      { url: after, title: "Journal" },
    ]);
  });

  test("a folder already named for it keeps the old one in use", async () => {
    await engine.runMove("project_new", { name: "Ledger" });
    const p = store.listProjects().find((x) => x.name === "Ledger")!;
    const before = writeJournal(store, p, "- an entry", "2026-11-24T10:00:00Z");
    mkdirSync(join(dirname(dirname(before)), "books"), { recursive: true });
    const out = await engine.runMove("project_rename", {
      project: "Ledger",
      name: "Books",
    });
    expect(out.result).toContain("journal folder stays at");
    expect(journalFile(store, store.getProject(p.id)!)).toBe(before);
  });

  test("a project never written to just takes the name", async () => {
    await engine.runMove("project_new", { name: "Ledger" });
    const out = await engine.runMove("project_rename", {
      project: "Ledger",
      name: "Books",
    });
    expect(out.result).toBe("Ledger is now Books (tmux session books)");
    const now = store.getProject(
      store.listProjects().find((x) => x.name === "Books")!.id,
    )!;
    expect(journalFile(store, now)).toEndWith("/projects/books/journal.md");
  });

  test("a name another project has is refused, and agents may not rename", async () => {
    await engine.runMove("project_new", { name: "Ledger" });
    await engine.runMove("project_new", { name: "Books" });
    const taken = await engine.runMove("project_rename", {
      project: "Ledger",
      name: "books",
    });
    expect(taken).toMatchObject({
      ok: false,
      result: "there is already a project Books",
    });
    const mine = engine.desk.newTask("mine", Kind.general);
    const agent = await engine.runMove(
      "project_rename",
      { project: "Ledger", name: "Other" },
      `agent ${taskRef(mine.id)}`,
    );
    expect(agent.ok).toBe(false);
  });

  test("a new # heading in the project file renames it", async () => {
    await engine.runMove("project_new", { name: "Ledger" });
    const p = store.listProjects().find((x) => x.name === "Ledger")!;
    const text = engine.desk.projectDoc(p.id)!;
    expect(parseProjectDoc(text).name).toBe("Ledger");
    store.updateProject(p.id, { brief: "Brief." });
    const said = await engine.desk.run(
      engine.desk.editProject(
        p.id,
        engine.desk
          .projectDoc(p.id)!
          .replace("# Ledger", "# Books")
          .replace("Brief.\n", ""),
      ),
    );
    expect(said).toBe("Ledger is now Books; brief dropped");
    expect(store.getProject(p.id)).toMatchObject({
      name: "Books",
      tmux_session: "books",
      brief: "",
    });
    expect(
      await engine.desk.run(
        engine.desk.editProject(p.id, engine.desk.projectDoc(p.id)!),
      ),
    ).toBe("");
  });
});
