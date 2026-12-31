import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { codingBrief } from "../src/agents";
import { digestWanted } from "../src/digests";
import { Engine } from "../src/engine";
import { sessionStarted } from "../src/lifecycle";
import { taskDetail } from "../src/lookup";
import { projectPicture, wakeReason, wakesPending } from "../src/manager";
import { managerAsker } from "../src/moves";
import {
  currentPlan,
  fenceSteps,
  HOLD,
  mirrorPlan,
  parsePlan,
  planForTask,
  planLines,
  projectPlan,
  readPlan,
  stepFile,
  STEPS_CLOSE,
  STEPS_OPEN,
} from "../src/plan";
import { type Store, taskRef } from "../src/store";
import {
  DigestBy,
  DigestOutcome,
  Kind,
  SessionKind,
  TaskStatus,
  TurnRole,
  type ProjectRow,
} from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
import { frozenClock } from "./support/clock";
import { testSeams, useMux } from "./support/seams";

let store: Store;

frozenClock();

let engine: Engine;
const config = () => testConfig().get();

beforeEach(() => {
  store = freshHome({ repos: { "acme/api": "/src/api" } });
  fakeBrain(() => null);
  useMux(new FakeMux());
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

const PLAN = [
  "# Billing",
  "Invoices onto Stripe.",
  "",
  "Design: https://example.com/design",
  "",
  STEPS_OPEN,
  "## Ingest",
  "- [ ] Poll issues",
  "",
  "  What to change",
  "  Poll GitHub issues every five minutes.",
  "",
  "  Why",
  "  Issues are missed today.",
  "",
  "- [ ] Parse labels",
  "- [ ] Decide on Linear [notes](https://example.com/linear)",
  "",
  "## Cutover",
  "- [ ] Switch DNS",
  STEPS_CLOSE,
  "",
  "## Notes",
  "The owner's own notes.",
  "",
].join("\n");

function billing(text = PLAN): ProjectRow {
  const p = store.createProject({
    name: "Billing",
    tmuxSession: "billing",
    repos: ["acme/api"],
  });
  expect(engine.desk.writePlan(p.id, text, "you", 0)).toMatchObject({
    ok: true,
  });
  return store.getProject(p.id)!;
}

const lastTask = () => store.listTasks().at(-1)!;

const lastTrigger = (taskId: number) =>
  store
    .turnsForTask(taskId)
    .filter((t) => t.role === TurnRole.trigger)
    .at(-1)?.body ?? "";

describe("new --step", () => {
  test("makes the task and moves the step's body into its brief file, the title linking it", async () => {
    const p = billing();
    const out = await engine.runMove("new", {
      title: "Poll issues",
      kind: "coding",
      project: "Billing",
      step: "poll issues",
    });
    expect(out).toMatchObject({ ok: true });
    const task = lastTask();
    const file = stepFile(store, p, task.id);
    expect(out.result).toContain(`its brief is the step's file ${file}`);
    expect(readFileSync(file, "utf8")).toBe(
      "What to change\nPoll GitHub issues every five minutes.\n\nWhy\nIssues are missed today.\n",
    );
    expect(task.summary).toBe("");
    const plan = readPlan(store, p);
    expect(plan).toContain(
      `- [ ] [Poll issues](steps/${task.id}.md)\n\n- [ ] Parse labels`,
    );
    expect(plan).not.toContain("Poll GitHub issues");
    expect(plan).toContain("The owner's own notes.");
    expect(parsePlan(plan).steps[0]).toMatchObject({
      task: task.id,
      addresses: [`task:${task.id}`],
      body: "",
    });
    expect(store.planEdges(p.id)).toContain(`task:${task.id}`);
  });

  test("--brief stands in for a step with no body", async () => {
    const p = billing();
    await engine.runMove("new", {
      title: "Parse labels",
      project: "Billing",
      step: "Parse labels",
      brief: "Read each issue's labels into its task.",
    });
    expect(readFileSync(stepFile(store, p, lastTask().id), "utf8")).toBe(
      "Read each issue's labels into its task.\n",
    );
  });

  test("refuses a step it cannot find, or one made already, before making anything", async () => {
    billing();
    const before = store.listTasks().length;
    const missing = await engine.runMove("new", {
      title: "x",
      project: "Billing",
      step: "Nothing like it",
    });
    expect(missing).toMatchObject({ ok: false });
    expect(missing.result).toContain('no step "Nothing like it"');
    expect(missing.result).toContain('"Switch DNS"');
    await engine.runMove("new", {
      title: "DNS",
      project: "Billing",
      step: "Switch DNS",
    });
    const again = await engine.runMove("new", {
      title: "DNS again",
      project: "Billing",
      step: "Switch DNS",
    });
    expect(again.result).toContain("is made already");
    expect(store.listTasks().length).toBe(before + 1);
  });
});

describe("step", () => {
  test("links a task named by task:N: its title links the file, written from its summary", async () => {
    const p0 = store.createProject({ name: "Billing", tmuxSession: "billing" });
    const task = engine.desk.newTask("Labels", Kind.coding, "Parse labels.", {
      projectId: p0.id,
    });
    engine.desk.writePlan(
      p0.id,
      `# Billing\n\n${STEPS_OPEN}\n- [x] Labels [work](task:${task.id}) [pr](https://github.com/acme/api/pull/9)\n${STEPS_CLOSE}\n`,
      "you",
      0,
    );
    const p = store.getProject(p0.id)!;
    const out = await engine.runMove("step", {
      task: taskRef(task.id),
      step: "Labels",
    });
    expect(out.result).toContain("from its summary");
    expect(readPlan(store, p)).toContain(
      `- [x] [Labels](steps/${task.id}.md) [pr](https://github.com/acme/api/pull/9)\n`,
    );
    expect(readFileSync(stepFile(store, p, task.id), "utf8")).toBe(
      "Parse labels.\n",
    );
    expect(store.getTask(task.id)!.summary).toBe("");
  });

  test("a step's body wins over the summary, and a file is written only once", async () => {
    const p = billing();
    const task = engine.desk.newTask("Poll", Kind.coding, "From a thread.", {
      projectId: p.id,
    });
    const out = await engine.runMove("step", {
      task: taskRef(task.id),
      step: "Poll issues",
    });
    expect(out.result).toContain("from the step's body");
    expect(store.getTask(task.id)!.summary).toBe("From a thread.");
    expect(readFileSync(stepFile(store, p, task.id), "utf8")).toContain(
      "Poll GitHub issues",
    );
  });

  test("refuses another task's step and a plan with no Steps section", async () => {
    const p = billing();
    await engine.runMove("new", {
      title: "DNS",
      project: "Billing",
      step: "Switch DNS",
    });
    const dns = lastTask();
    engine.desk.writePlan(
      p.id,
      readPlan(store, p).replace(
        `[Switch DNS](steps/${dns.id}.md)`,
        `Switch DNS [work](task:${dns.id})`,
      ),
      "you",
      currentPlan(store, p).version,
    );
    const other = engine.desk.newTask("Other", Kind.coding, "", {
      projectId: p.id,
    });
    const taken = await engine.runMove("step", {
      task: taskRef(other.id),
      step: "Switch DNS",
    });
    expect(taken.result).toContain(`is ${taskRef(dns.id)}'s`);

    const bare = store.createProject({ name: "Bare", tmuxSession: "bare" });
    engine.desk.writePlan(bare.id, "# Bare\n\n## A\n- [ ] x\n", "you", 0);
    const t = engine.desk.newTask("x", Kind.coding, "", { projectId: bare.id });
    const none = await engine.runMove("step", {
      task: taskRef(t.id),
      step: "x",
    });
    expect(none.result).toContain("has no Steps section");
  });

  // Linking rebuilds the step's line: the hold must come through it, or a
  // manager's link is refused and anyone else's lifts the hold unseen.
  for (const [who, by] of [
    ["the manager", (p: ProjectRow) => managerAsker(store.ensureManager(p.id))],
    ["another writer", () => "you"],
  ] as const) {
    test(`a held step keeps its hold when ${who} links it`, async () => {
      const p = billing(
        PLAN.replace("- [ ] Parse labels", `- [ ] Parse labels ${HOLD}`),
      );
      const task = engine.desk.newTask("Labels", Kind.coding, "Parse labels.", {
        projectId: p.id,
      });
      const out = await engine.runMove(
        "step",
        { task: taskRef(task.id), step: "Parse labels" },
        by(p),
      );
      expect(out).toMatchObject({ ok: true });
      expect(readPlan(store, p)).toContain(
        `- [ ] [Parse labels](steps/${task.id}.md) ${HOLD}\n`,
      );
      const step = parsePlan(readPlan(store, p)).steps.find(
        (s) => s.task === task.id,
      )!;
      expect(step.hold).toBe(true);
    });
  }

  test("a refused link says why and leaves no step file", () => {
    // A held step with no words takes the task's title when linked, so the
    // hold no longer names the same step and a manager's write is refused.
    const p = billing(PLAN.replace("- [ ] Parse labels", `- [ ] ${HOLD}`));
    const task = engine.desk.newTask("Labels", Kind.coding, "Parse labels.", {
      projectId: p.id,
    });
    const version = currentPlan(store, p).version;
    const linked = engine.desk.linkStep(
      task.id,
      "",
      managerAsker(store.ensureManager(p.id)),
    );
    expect(linked).toMatchObject({ ok: false });
    expect(linked.ok ? "" : linked.why).toContain(
      "a hold is the owner's to lift",
    );
    expect(existsSync(stepFile(store, p, task.id))).toBe(false);
    expect(currentPlan(store, p).version).toBe(version);
  });
});

// A plan with "Poll issues" made as a coding task, and a manager.
async function made() {
  const p = billing();
  await engine.runMove("new", {
    title: "Poll issues",
    kind: "coding",
    project: "Billing",
    step: "Poll issues",
  });
  const task = lastTask();
  const manager = store.ensureManager(p.id);
  return { p, task, manager };
}

describe("a step's brief", () => {
  test("is the task's brief: in its coding brief, its detail and its project context", async () => {
    const { p, task } = await made();
    const brief = codingBrief(store, config(), task);
    expect(brief).toContain(
      "From the plan:\nWhat to change\nPoll GitHub issues every five minutes.",
    );
    expect(brief).toContain(
      `This step's brief, which is your task's brief: ${stepFile(store, p, task.id)}`,
    );
    expect(brief).toContain(
      "The other steps in Ingest:\n- [ ] Parse labels (not made yet)\n- [ ] Decide on Linear (https://example.com/linear)",
    );
    // A step's task is written up at done, for the manager's Outcome.
    expect(digestWanted(store, config(), task)).toBe(true);
    expect(brief).toContain("--did");
    const detail = taskDetail(store, task);
    expect(detail.indexOf("From the plan")).toBeLessThan(
      detail.indexOf("Repo:"),
    );
    expect(planForTask(store, task, p)).toContain(
      'step "Poll issues", under Ingest.',
    );
  });

  test("the brief move rewrites the file after the agent started; the running agent gets a note and the line", async () => {
    const { p, task } = await made();
    sessionStarted(store, {
      id: "s1",
      taskId: task.id,
      kind: SessionKind.tmux,
      cwd: "/tmp",
      startedBy: "owner",
    });
    const out = await engine.runMove("brief", {
      task: taskRef(task.id),
      text: "Poll every minute instead.",
    });
    expect(out).toMatchObject({ ok: true });
    expect(out.result).toContain("step brief rewritten");
    expect(readFileSync(stepFile(store, p, task.id), "utf8")).toBe(
      "Poll every minute instead.\n",
    );
    const notes = store.notesLeftFor(task.id);
    expect(notes).toHaveLength(1);
    expect(notes[0].body).toContain(
      "It now reads:\n\nPoll every minute instead.",
    );
    const typed = store
      .turnsForTask(task.id)
      .filter((t) => t.role === TurnRole.you);
    expect(typed.at(-1)?.body).toContain("rewrote your step's brief");
  });

  test("its own coding agent may rewrite it, and the manager wakes to read it", async () => {
    const { task, manager } = await made();
    const by = `agent ${taskRef(task.id)}`;
    const out = await engine.runMove(
      "brief",
      { task: taskRef(task.id), text: "Narrower: issues only." },
      by,
    );
    expect(out).toMatchObject({ ok: true });
    expect(store.notesLeftFor(task.id)).toHaveLength(0);
    expect(wakesPending(store)).toBe(true);
    expect(engine.wakeOnEvents()).toEqual([manager.id]);
    expect(lastTrigger(manager.id)).toContain(
      `${taskRef(task.id)}'s agent rewrote its step's brief`,
    );

    const loose = engine.desk.newTask("Loose", Kind.coding, "x", {});
    const refused = await engine.runMove(
      "brief",
      { task: taskRef(loose.id), text: "y" },
      `agent ${taskRef(loose.id)}`,
    );
    expect(refused).toMatchObject({ ok: false });
    expect(refused.result).toContain("is no plan step");
  });
});

describe("the plan's readers", () => {
  test("the manager: an open step's brief under its line, marked; a done one folded to its line and Outcome", async () => {
    const { p, task } = await made();
    await engine.runMove("new", {
      title: "DNS",
      project: "Billing",
      step: "Switch DNS",
      brief: "Point DNS at the new host.",
    });
    const dns = lastTask();
    store.updateTask(dns.id, { status: TaskStatus.done });
    const text = readPlan(store, p).replace(
      `[Switch DNS](steps/${dns.id}.md)`,
      `[Switch DNS](steps/${dns.id}.md)\n\n  Outcome: moved on the 3rd.`,
    );
    engine.desk.writePlan(p.id, text, "you", currentPlan(store, p).version);
    const picture = projectPicture(store, store.getProject(p.id)!);
    expect(picture).toContain(
      `- [ ] [Poll issues](steps/${task.id}.md)\n  <!-- riker:brief steps/${task.id}.md`,
    );
    expect(picture).toContain("  Poll GitHub issues every five minutes.");
    expect(picture).not.toContain("Point DNS at the new host.");
    expect(picture).toContain("Outcome: moved on the 3rd.");
  });

  test("a draft that copies the shown briefs back writes the Steps section without them", async () => {
    const { p, manager } = await made();
    const picture = projectPicture(store, p);
    const shown = picture.slice(
      picture.indexOf(STEPS_OPEN),
      picture.indexOf(STEPS_CLOSE) + STEPS_CLOSE.length,
    );
    const out = await engine.runMove(
      "plan",
      {
        project: "Billing",
        text: shown.replace(
          "- [ ] Switch DNS",
          "- [ ] Switch DNS\n- [ ] Retire the old host",
        ),
        base: String(currentPlan(store, p).version),
      },
      managerAsker(manager),
    );
    expect(out).toMatchObject({ ok: true });
    const plan = readPlan(store, p);
    expect(plan).toContain("- [ ] Retire the old host");
    expect(plan).not.toContain("riker:brief");
    expect(plan).not.toContain("Poll GitHub issues");
  });

  test("a mirror carries every brief under its step", async () => {
    const { p, task } = await made();
    const mirror = mirrorPlan(store, p);
    expect(mirror).toContain(
      `[Poll issues](steps/${task.id}.md)\n\n  What to change\n  Poll GitHub issues every five minutes.`,
    );
    expect(mirror).not.toContain("riker:brief");
  });

  test("the Plan tab: a brief or body under each step, the markers not drawn", async () => {
    const { p } = await made();
    const lines = planLines(projectPlan(store, p.id)!);
    expect(
      lines.some((l) => l.kind === "prose" && l.text.includes("riker:steps")),
    ).toBe(false);
    const steps = lines.filter((l) => l.kind === "step");
    expect(steps.map((l) => l.kind === "step" && l.body.length > 0)).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(steps[0]).toMatchObject({
      body: [
        "What to change",
        "Poll GitHub issues every five minutes.",
        "",
        "Why",
        "Issues are missed today.",
      ],
    });
  });
});

describe("a done step wakes its manager with the write-up", () => {
  test("did, decisions, learned and next come with the wake, and the Outcome is asked for", async () => {
    const { task, manager } = await made();
    engine.wakeManagers();
    store.addDigest({
      task_id: task.id,
      session_id: null,
      by: DigestBy.agent,
      outcome: DigestOutcome.ready,
      goals: "",
      did: "Polling every five minutes",
      decisions: "Used the REST API: GraphQL has no issue events",
      learned: "",
      next: "Parse labels next",
      blocked: "",
      questions: "",
      links: "{}",
      knowledge: "[]",
      covers_to: null,
    });
    store.updateTask(task.id, { status: TaskStatus.done });
    expect(engine.wakeManagers()).toEqual([manager.id]);
    const reason = lastTrigger(manager.id);
    expect(reason).toStartWith(`${taskRef(task.id)} done: revise the plan`);
    expect(reason).toContain(
      `${taskRef(task.id)}'s write-up:\nDid:\n- Polling every five minutes\nDecisions:\n- Used the REST API: GraphQL has no issue events\nNext:\n- Parse labels next`,
    );
    expect(reason).toContain("Write each done step's Outcome");
    expect(
      existsSync(stepFile(store, store.getProject(task.project_id!)!, task.id)),
    ).toBe(true);
  });
});

const LEGACY = [
  "# Billing",
  "Invoices onto Stripe.",
  "",
  "## Ingest",
  "",
  "- [x] Poll issues [work](task:1)",
  "- [ ] Parse labels",
  "  Read each label.",
  "",
  "## Cutover",
  "",
  "- [ ] Switch DNS",
  "",
  "# Notes",
  "",
  "Prose after the steps.",
  "",
].join("\n");

describe("a plan from before Steps sections", () => {
  test("its checklist is fenced from the first step's heading to the last step's body", () => {
    expect(fenceSteps(LEGACY)).toBe(
      [
        "# Billing",
        "Invoices onto Stripe.",
        "",
        STEPS_OPEN,
        "",
        "## Ingest",
        "",
        "- [x] Poll issues [work](task:1)",
        "- [ ] Parse labels",
        "  Read each label.",
        "",
        "## Cutover",
        "",
        "- [ ] Switch DNS",
        "",
        STEPS_CLOSE,
        "",
        "# Notes",
        "",
        "Prose after the steps.",
        "",
      ].join("\n"),
    );
    const plan = parsePlan(fenceSteps(LEGACY)!);
    expect(plan.steps.map((s) => s.text)).toEqual([
      "Poll issues",
      "Parse labels",
      "Switch DNS",
    ]);
    expect(plan.steps[1].body).toBe("Read each label.");
    expect(plan.opening).toBe("Invoices onto Stripe.");
  });

  test("a checklist under only the title is fenced from its first line; nothing else is", () => {
    expect(fenceSteps("# A\nWhy.\n\n- [ ] One\n- [ ] Two\n")).toBe(
      `# A\nWhy.\n\n${STEPS_OPEN}\n\n- [ ] One\n- [ ] Two\n\n${STEPS_CLOSE}\n`,
    );
    expect(fenceSteps("# A\nNo checklist.\n")).toBeNull();
    expect(fenceSteps("# A\n```\n- [ ] in code\n```\n")).toBeNull();
    expect(fenceSteps(PLAN)).toBeNull();
  });

  test("Riker fences it at start, once, and wakes the manager to link each task", async () => {
    const task = engine.desk.newTask("Poll issues", Kind.coding, "x", {});
    const p = billing(LEGACY.replace("task:1", `task:${task.id}`));
    store.updateTask(task.id, {
      project_id: p.id,
      summary: "Poll GitHub issues.",
    });
    const manager = store.ensureManager(p.id);
    expect(parsePlan(readPlan(store, p)).steps).toHaveLength(0);

    engine.desk.fencePlans();
    expect(parsePlan(readPlan(store, p)).steps).toHaveLength(3);
    expect(store.latestPlanVersion(p.id)).toMatchObject({ n: 2, by: "riker" });
    engine.desk.fencePlans();
    expect(store.latestPlanVersion(p.id)!.n).toBe(2);

    expect(engine.wakeOnEvents()).toEqual([manager.id]);
    const woke = lastTrigger(manager.id);
    expect(woke).toContain(
      "riker fenced the plan's checklist into its Steps section (version 2): revise the plan",
    );
    expect(woke).toContain(`run step RIKER-N --step "<the step's text>"`);
    expect(woke).not.toContain("write-up");

    const out = await engine.runMove(
      "step",
      { task: taskRef(task.id), step: "Poll issues" },
      managerAsker(manager),
    );
    expect(out).toMatchObject({ ok: true });
    expect(readFileSync(stepFile(store, p, task.id), "utf8")).toBe(
      "Poll GitHub issues.\n",
    );
    expect(readPlan(store, p)).toContain(
      `- [x] [Poll issues](steps/${task.id}.md)`,
    );
  });

  test("a wake line's rest that is no write-up is said as is", () => {
    expect(wakeReason(["X happened\nDo this."])).toBe(
      "X happened: revise the plan\n\nDo this.",
    );
  });
});
