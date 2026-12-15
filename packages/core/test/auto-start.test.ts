import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  briefGap,
  markAutoFailed,
  readyStep,
  touches,
  whereNames,
  type AutoReading,
} from "../src/auto-start";
import {
  HOLD,
  planFile,
  STEPS_CLOSE,
  STEPS_OPEN,
  writeStepFile,
} from "../src/plan";
import * as store from "../src/store";
import {
  AgentState,
  Kind,
  SessionKind,
  TaskStatus,
  type ProjectRow,
  type TaskRow,
} from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { config, freshHome } from "./support/helpers";
import { frozenClock } from "./support/clock";
import { testSeams, useMux } from "./support/seams";

frozenClock();

let fake: FakeMux;

beforeEach(() => {
  freshHome({ repos: { "acme/api": "/src/api" } });
  fake = new FakeMux();
  useMux(fake);
});

const BRIEF = (where: string) =>
  `What to change\nPoll the issues endpoint.\n\nWhere\n${where}\n\nWhy\nThe owner wants issues in the inbox.\n`;

function project(): ProjectRow {
  const p = store.createProject({
    name: "Billing",
    tmuxSession: "billing",
    repos: ["acme/api"],
  });
  store.updateProject(p.id, { auto_start: 1 });
  return store.getProject(p.id)!;
}

function task(p: ProjectRow, title: string, kind: Kind = Kind.coding): TaskRow {
  return store.createTask({
    channel: "owner",
    title,
    kind,
    projectId: p.id,
    repo: "acme/api",
  });
}

function brief(p: ProjectRow, t: TaskRow, where = "packages/core/src/poll.ts") {
  writeStepFile(p, t.id, BRIEF(where));
}

function plan(p: ProjectRow, body: string) {
  const file = planFile(p);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `# Billing\n\n${STEPS_OPEN}\n${body}\n${STEPS_CLOSE}\n`);
}

const step = (t: TaskRow, extra = "") =>
  `- [ ] [${t.title}](steps/${t.id}.md)${extra}`;

const reasons = (r: AutoReading, t: TaskRow) =>
  r.steps.find((v) => v.task?.id === t.id)?.why ?? null;

const check = (p: ProjectRow, slotFree = true) =>
  readyStep(p, { config: config(), mux: testSeams().mux, slotFree });

describe("readyStep", () => {
  test("off, nothing is read and nothing starts", async () => {
    const p = project();
    store.updateProject(p.id, { auto_start: 0 });
    const a = task(p, "Poll issues");
    brief(p, a);
    plan(p, step(a));
    expect(await check(p)).toEqual({
      on: false,
      ready: null,
      steps: [],
      blocked: null,
    });
  });

  test("the first step ready in plan order starts once the step before it is done, not merged", async () => {
    const p = project();
    const a = task(p, "Poll issues");
    const b = task(p, "File issues");
    brief(p, a);
    brief(p, b);
    plan(p, [step(a), step(b)].join("\n"));

    let r = await check(p);
    expect(r.ready?.task?.id).toBe(a.id);
    expect(reasons(r, b)).toEqual([
      `waits on ${store.taskRef(a.id)} being done`,
    ]);
    expect(r.steps.find((v) => v.task?.id === b.id)?.next).toBe(false);

    // a ran and merged: b still waits on a being done.
    store.updateTask(a.id, {
      agent_state: AgentState.ready,
      merged_at: "2026-12-13T09:00:00.000Z",
    });
    r = await check(p);
    expect(r.ready).toBeNull();
    expect(reasons(r, b)).toEqual([
      `waits on ${store.taskRef(a.id)} being done`,
    ]);

    store.updateTask(a.id, { status: TaskStatus.done });
    r = await check(p);
    expect(r.ready?.task?.id).toBe(b.id);
    expect(r.steps.map((v) => v.task?.id)).toEqual([b.id]);
  });

  test("order holds within a section; another section's first step is its own", async () => {
    const p = project();
    const a = task(p, "Poll issues");
    const b = task(p, "File issues");
    const c = task(p, "Docs page");
    for (const t of [a, b, c]) {
      brief(p, t);
    }
    store.updateTask(a.id, { agent_state: AgentState.ready });
    plan(p, ["## Ingest", step(a), step(b), "## Docs", step(c)].join("\n"));
    const r = await check(p);
    expect(reasons(r, a)).toEqual(["its agent ran before: yours to resume"]);
    expect(reasons(r, b)).toEqual([
      `waits on ${store.taskRef(a.id)} being done`,
    ]);
    expect(reasons(r, c)).toEqual([]);
    expect(r.ready?.task?.id).toBe(c.id);
  });

  test("each rule a step is not ready by says so", async () => {
    const p = project();
    const other = store.createProject({
      name: "Search",
      tmuxSession: "search",
      repos: ["acme/api"],
    });
    const later = task(p, "Later one");
    store.updateTask(later.id, { status: TaskStatus.later });
    const general = task(p, "Ask legal", Kind.general);
    const blocker = task(p, "Unrelated");
    const blocked = task(p, "Blocked one");
    store.addBlocker(blocked.id, blocker.id, "you");
    const waiting = task(p, "Waits on Sam");
    store.updateTask(waiting.id, { waiting_on: "Sam" });
    const held = task(p, "Decide on Linear");
    const thin = task(p, "Thin brief");
    writeStepFile(p, thin.id, "What to change\nSomething.\n");
    const vague = task(p, "Vague where");
    writeStepFile(
      p,
      vague.id,
      "What to change\nX.\n\nWhere\nsomewhere in the code\n\nWhy\nY.\n",
    );
    const nofile = task(p, "No brief");
    const failed = task(p, "Failed before");
    markAutoFailed(failed.id, "it needs a path");
    const ran = task(p, "Ran before");
    store.createSession({
      id: "s-ran",
      taskId: ran.id,
      kind: SessionKind.tmux,
      cwd: "/tmp",
      startedBy: "owner",
    });
    const theirs = store.createTask({
      channel: "owner",
      title: "Theirs",
      kind: Kind.coding,
      projectId: other.id,
      repo: "acme/api",
    });
    for (const t of [later, general, blocked, waiting, held, failed, ran]) {
      brief(p, t);
    }
    // Each in a section of its own, so plan order alone keeps none waiting.
    plan(
      p,
      [
        ["Later", step(later)],
        ["General", step(general)],
        ["Blocked", step(blocked)],
        ["Waiting", step(waiting)],
        ["Held", step(held, ` ${HOLD}`)],
        ["Thin", step(thin)],
        ["Vague", step(vague)],
        ["No file", step(nofile)],
        ["Failed", step(failed)],
        ["Ran", step(ran)],
        ["Theirs", step(theirs)],
        ["Unmade", "- [ ] Write the docs"],
        ["Outside", "- [ ] [A page](https://example.com/page)"],
      ]
        .map(([h, s]) => `## ${h}\n${s}`)
        .join("\n"),
    );
    const r = await check(p);
    expect(reasons(r, later)).toEqual(["put away for later"]);
    expect(reasons(r, general)).toEqual(["a general task: no agent to start"]);
    expect(reasons(r, blocked)).toEqual([
      `blocked by ${store.taskRef(blocker.id)}`,
    ]);
    expect(reasons(r, waiting)).toEqual(["waits on Sam"]);
    expect(reasons(r, held)).toEqual(["held: yours to start"]);
    expect(reasons(r, thin)).toEqual(["its brief has no Where, Why"]);
    expect(reasons(r, vague)).toEqual([
      "its brief's Where names no path or repo",
    ]);
    expect(reasons(r, nofile)).toEqual(["it has no brief file"]);
    expect(reasons(r, failed)).toEqual([
      "its start by itself failed (it needs a path): start it yourself",
    ]);
    expect(reasons(r, ran)).toEqual(["its agent ran before: yours to resume"]);
    expect(reasons(r, theirs)).toEqual([
      `${store.taskRef(theirs.id)} is in another project`,
    ]);
    const unmade = r.steps.find((v) => v.step.text === "Write the docs");
    expect(unmade?.why).toEqual(["not made yet: no task to start"]);
    const outside = r.steps.find((v) => v.step.text === "");
    expect(outside?.why).toEqual(["its work is outside Riker"]);
    expect(r.ready).toBeNull();
  });

  test("one touching what a live agent is changing waits, naming it", async () => {
    const p = project();
    const a = task(p, "Poll issues");
    brief(p, a, "core/plan.ts and docs/plans-design.md");
    plan(p, step(a));
    const live = store.createTask({
      channel: "owner",
      title: "Elsewhere",
      kind: Kind.coding,
      repo: "acme/api",
    });
    store.updateTask(live.id, {
      agent_state: AgentState.working,
      worktree: "/wt/live",
    });
    fake.changed.set("/wt/live", ["packages/core/src/plan.ts", "README.md"]);

    let r = await check(p);
    expect(reasons(r, a)).toEqual([
      `touches core/plan.ts, ${store.taskRef(live.id)} is changing it`,
    ]);
    expect(r.ready).toBeNull();

    fake.changed.set("/wt/live", ["packages/core/src/journal.ts"]);
    r = await check(p);
    expect(r.ready?.task?.id).toBe(a.id);

    // A Where naming only the repo touches every file in it.
    brief(p, a, "acme/api");
    r = await check(p);
    expect(reasons(r, a)).toEqual([
      `touches acme/api, ${store.taskRef(live.id)} is changing it`,
    ]);
  });

  test("starts nothing while a plan agent works, past the cap, or with no slot", async () => {
    const p = project();
    const a = task(p, "Poll issues");
    const b = task(p, "Docs page");
    brief(p, a);
    brief(p, b);
    plan(p, ["## One", step(a), "## Two", step(b)].join("\n"));
    store.updateTask(a.id, { agent_state: AgentState.idle });

    let r = await check(p);
    expect(r.blocked).toBe(
      `${store.taskRef(a.id)}'s agent is at work: one at a time`,
    );
    expect(r.ready).toBeNull();
    expect(reasons(r, b)).toEqual([]);

    // Said done and waiting for the owner: no longer at work.
    store.updateTask(a.id, { agent_state: AgentState.ready });
    r = await check(p, false);
    expect(r.blocked).toBe("no free agent slot (4 at once)");
    r = await check(p);
    expect(r.ready?.task?.id).toBe(b.id);
  });
});

describe("the brief and what it names", () => {
  test("a brief needs what, where and why, and Where a path or repo", () => {
    expect(briefGap(BRIEF("packages/core/src/x.ts"), [])).toBeNull();
    expect(briefGap(BRIEF("the acme/api repo"), ["acme/api"])).toBeNull();
    expect(briefGap(BRIEF("manager.ts, moves.ts"), [])).toBeNull();
    expect(briefGap(null, [])).toBe("it has no brief file");
    expect(briefGap("Why\nbecause\n", [])).toBe(
      "its brief has no What to change, Where",
    );
  });

  test("Where's names split into repos and paths, URLs left out", () => {
    expect(
      whereNames(
        "docs/plans-design.md (the design), packages/core/src/manager.ts, moves.ts; acme/api. See https://x.io/a/b.md",
        ["acme/api"],
      ),
    ).toEqual({
      repos: ["acme/api"],
      paths: [
        "docs/plans-design.md",
        "packages/core/src/manager.ts",
        "moves.ts",
      ],
    });
  });

  test("a path touches the file it names, short or whole, and the folders holding it", () => {
    const f = "packages/core/src/plan.ts";
    expect(touches("packages/core/src/plan.ts", f)).toBe(true);
    expect(touches("core/plan.ts", f)).toBe(true);
    expect(touches("plan.ts", f)).toBe(true);
    expect(touches("packages/core", f)).toBe(true);
    expect(touches("packages/core/", f)).toBe(true);
    expect(touches("core/journal.ts", f)).toBe(false);
    expect(touches("tui/plan.ts", f)).toBe(false);
    expect(touches("packages/tui", f)).toBe(false);
  });
});
