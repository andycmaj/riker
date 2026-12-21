import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { autoView, type AutoReading } from "../src/auto-start";
import { Engine } from "../src/engine";
import { journalFile, journalTick } from "../src/journal";
import {
  HOLD,
  planFile,
  STEPS_CLOSE,
  STEPS_OPEN,
  writeStepFile,
} from "../src/plan";
import { type Store, taskRef } from "../src/store";
import { AgentState, Kind, type ProjectRow, type TaskRow } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { config, fakeBrain, freshHome, testConfig } from "./support/helpers";
import { frozenClock } from "./support/clock";
import { testSeams, useMux } from "./support/seams";

let store: Store;

frozenClock();

let engine: Engine;
let fake: FakeMux;

beforeEach(() => {
  store = freshHome({
    journal: { enabled: true },
    repos: { "acme/api": "/src/api" },
  });
  fakeBrain(() => null);
  fake = new FakeMux();
  useMux(fake);
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

const BRIEF =
  "What to change\nX.\n\nWhere\npackages/core/src/plan.ts\n\nWhy\nY.\n";

function project(): ProjectRow {
  return store.createProject({
    name: "Billing",
    tmuxSession: "billing",
    repos: ["acme/api"],
  });
}

function step(p: ProjectRow, title: string): TaskRow {
  const t = engine.desk.newTask(title, Kind.coding, "", {
    projectId: p.id,
    repo: "acme/api",
  });
  writeStepFile(store, p, t.id, BRIEF);
  return t;
}

const line = (t: TaskRow, extra = "") =>
  `- [ ] [${t.title}](steps/${t.id}.md)${extra}`;

function plan(p: ProjectRow, ...lines: string[]) {
  const file = planFile(store, p);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `# Billing\n\n${STEPS_OPEN}\n${lines.join("\n")}\n${STEPS_CLOSE}\n`,
  );
}

const view = async (p: ProjectRow) =>
  (await engine.desk.run(engine.desk.autoView(p.id))) ?? {
    line: null,
    why: new Map(),
  };

describe("seeing auto-start", () => {
  test("the Plan tab's line: nothing off, the next step, when it goes, where it holds", async () => {
    const p = project();
    const a = step(p, "Poll issues");
    const b = step(p, "File issues");
    const c = step(p, "Decide on Linear");
    plan(p, line(a), line(b), line(c, ` ${HOLD}`));
    expect((await view(p)).line).toBeNull();

    engine.desk.setAutoStart(p.id, true);
    expect((await view(p)).line).toBe("auto-start on · next: Poll issues");

    store.updateTask(a.id, { agent_state: AgentState.working });
    let v = await view(p);
    expect(v.line).toBe(
      `auto-start on · next: Poll issues, not ready · ${taskRef(a.id)}'s agent is at work: one at a time`,
    );
    expect(v.why.get(4)).toBe("its agent ran before: yours to resume");

    store.updateTask(a.id, { agent_state: AgentState.none });
    store.createSession({
      id: "s-a",
      taskId: a.id,
      kind: "tmux",
      cwd: "/tmp",
      startedBy: "owner",
    });
    await engine.desk.run(engine.desk.close(a.id));
    store.updateTask(b.id, { agent_state: AgentState.ready });
    store.createSession({
      id: "s-b",
      taskId: b.id,
      kind: "tmux",
      cwd: "/tmp",
      startedBy: "owner",
    });
    v = await view(p);
    expect(v.line).toBe("auto-start on · next: File issues, not ready");

    await engine.desk.run(engine.desk.close(b.id));
    v = await view(p);
    expect(v.line).toBe("auto-start on · waiting at hold: Decide on Linear");
    // A hold is its own mark on the row: no reason repeats it.
    expect(v.why.size).toBe(0);
  });

  test("a step after one not done says when it goes", () => {
    const reading = {
      on: true,
      ready: null,
      blocked: null,
      steps: [
        {
          step: { line: 4, text: "Poll issues", hold: false },
          task: null,
          after: "RIKER-0426",
          why: ["waits on RIKER-0426 being done"],
          next: false,
        },
      ],
    } as unknown as AutoReading;
    expect(autoView(reading).line).toBe(
      "auto-start on · next: Poll issues when RIKER-0426 is done",
    );
  });

  test("the journal gets a line per toggle and per start by itself", async () => {
    const p = project();
    const a = step(p, "Poll issues");
    plan(p, line(a));
    expect(await journalTick(store, testSeams(), config())).toBe(0);
    await engine.autoStartTick();

    engine.desk.setAutoStart(p.id, true);
    expect(await engine.autoStartTick()).toEqual([a.id]);
    engine.desk.setAutoStart(p.id, false);
    await journalTick(store, testSeams(), config());
    const text = readFileSync(journalFile(store, p), "utf8");
    expect(text).toContain(
      "project  auto-start turned on: the plan starts its next ready step by itself",
    );
    expect(text).toContain(
      `${taskRef(a.id)}  agent started by itself  (Poll issues)`,
    );
    expect(text).toContain(
      "project  auto-start turned off: no step starts without you",
    );
  });
});
