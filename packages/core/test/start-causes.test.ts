// What every launch of a task's agent does, whoever asked for it and
// whether it ran at once or waited for a slot.

import { beforeEach, describe, expect, test } from "bun:test";
import { repo } from "@riker/code-review-plannotator/test/support/repo";
import { autoFailed, markAutoFailed } from "../src/auto-start";
import { EdgeKind } from "../src/edges";
import { Engine } from "../src/engine";
import { renderLine } from "../src/journal";
import { sessionActivity } from "../src/lifecycle";
import type { MadeWorktree, Worktree } from "../src/mux";
import { type ReviewSource, pluginOf } from "../src/plugins";
import type { Store } from "../src/store";
import {
  AgentState,
  Kind,
  TaskEventKind,
  TurnRole,
  type TaskRow,
} from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
import { testSeams, useMux } from "./support/seams";

let store: Store;
let fake: FakeMux;
let engine: Engine;

function boot(reviews?: ReviewSource) {
  engine = new Engine({
    store,
    seams: testSeams(),
    config: testConfig(),
    plugins: reviews ? [pluginOf("gh", { reviews })] : [],
  });
}

beforeEach(() => {
  store = freshHome({
    autostart: false,
    repos: { "acme/api": "/src/api" },
    maxActiveAgents: 1,
  });
  fakeBrain(() => ({ about: "a", did: "b", next: "c", state: "done" }));
  fake = new FakeMux();
  useMux(fake);
  boot();
});

const codingTask = (title: string) =>
  engine.desk.newTask(title, Kind.coding, "", { repo: "acme/api" });

const starts = (taskId: number) =>
  store
    .taskEventsAfter(0)
    .filter((e) => e.task_id === taskId && e.kind === TaskEventKind.started)
    .map((e) => e.detail);

const said = (taskId: number) =>
  store
    .turnsForTask(taskId)
    .filter((t) => t.role === TurnRole.trigger)
    .map((t) => t.body)
    .join("\n");

function timerRings(task: TaskRow) {
  const turn = store.addTurn({
    taskId: task.id,
    role: TurnRole.you,
    author: "timer",
    body: "check the deploy",
  });
  engine.desk.runEffects([
    { type: "timer", taskId: task.id, turnId: turn.id, reason: "due" },
  ]);
}

// A task whose session has ended, so a start resumes it.
async function endedTask() {
  const task = codingTask("Add a flag");
  await engine.desk.run(engine.desk.startAgent(task.id, { branch: "flag" }));
  await engine.desk.run(engine.desk.stopAgent(task.id));
  return task;
}

const CAUSES: {
  cause: string;
  ask: (task: TaskRow) => unknown;
  by: string;
  clears: boolean;
}[] = [
  {
    cause: "the owner",
    ask: (t) => engine.desk.run(engine.desk.startAgent(t.id)),
    by: "owner",
    clears: true,
  },
  {
    cause: "a manager",
    ask: (t) =>
      engine.desk.run(
        engine.desk.startAgent(t.id, { by: "manager RIKER-0301" }),
      ),
    by: "manager RIKER-0301",
    clears: true,
  },
  {
    cause: "auto-start",
    ask: (t) => engine.desk.run(engine.desk.startAgent(t.id, { by: "auto" })),
    by: "auto",
    clears: false,
  },
  { cause: "a timer", ask: timerRings, by: "timer", clears: false },
  {
    cause: "the author's push",
    ask: (t) => engine.desk.authorPushed(t.id, "@alice pushed"),
    by: "the author's push",
    clears: false,
  },
];

describe("a start asked for by", () => {
  for (const { cause, ask, by, clears } of CAUSES) {
    test(`${cause} is recorded once, at once`, async () => {
      const task = await endedTask();
      markAutoFailed(store, task.id, "no slot");
      await ask(task);
      await engine.idle();
      expect(fake.windows).toHaveLength(1);
      expect(starts(task.id)).toEqual(["owner", by]);
      expect(autoFailed(store, task.id)).toBe(clears ? null : "no slot");
    });

    test(`${cause} is recorded once, when its turn comes`, async () => {
      const task = await endedTask();
      const busy = codingTask("Busy");
      await engine.desk.run(
        engine.desk.startAgent(busy.id, { branch: "busy" }),
      );
      markAutoFailed(store, task.id, "no slot");
      await ask(task);
      await engine.idle();
      expect(store.getTask(task.id)!.agent_state).toBe(AgentState.queued);
      expect(starts(task.id)).toEqual(["owner"]);
      expect(autoFailed(store, task.id)).toBe("no slot");

      sessionActivity(
        store,
        { taskId: busy.id, sessionId: store.latestSession(busy.id)!.id },
        AgentState.waiting,
        "which way?",
      );
      engine.pool.drain();
      await engine.idle();
      expect(fake.windows).toHaveLength(2);
      expect(starts(task.id)).toEqual(["owner", by]);
      expect(autoFailed(store, task.id)).toBe(clears ? null : "no slot");
    });
  }
});

test("the history says what started an agent no one asked for", async () => {
  const task = await endedTask();
  timerRings(task);
  await engine.idle();
  await engine.desk.run(engine.desk.stopAgent(task.id));
  engine.desk.authorPushed(task.id, "@alice pushed");
  await engine.idle();
  const lines = store
    .taskEventsAfter(0)
    .filter((e) => e.kind === TaskEventKind.started)
    .map((e) => renderLine(task, e));
  expect(lines[1]).toContain("agent started by timer");
  expect(lines[2]).toContain("agent started by the author's push");
});

test("a live agent that only hears a note is not started again", async () => {
  const task = codingTask("Add a flag");
  await engine.desk.run(engine.desk.startAgent(task.id, { branch: "flag" }));
  await engine.desk.run(engine.desk.startAgent(task.id, { note: "also" }));
  expect(starts(task.id)).toEqual(["owner"]);
});

test("a chat agent's Start is recorded, and its later turns are not", async () => {
  const task = engine.desk.newTask("Look into it", Kind.general);
  await engine.desk.run(engine.desk.startAgent(task.id));
  await engine.idle();
  await engine.desk.run(engine.desk.say(task.id, "and this"));
  await engine.idle();
  expect(starts(task.id)).toEqual(["owner"]);
});

test("the onboarding interview is recorded as a start", async () => {
  engine.desk.onboard();
  await engine.idle();
  const task = store.getTask(
    store.taskEventsAfter(0).find((e) => e.kind === TaskEventKind.started)
      ?.task_id ?? 0,
  );
  expect(task?.title).toBe("Your docs: the interview");
  expect(starts(task!.id)).toEqual(["owner"]);
});

test("a timer's resume that fails says why on the task, and keeps its line", async () => {
  const task = await endedTask();
  fake.newWindow = () => Promise.reject(new Error("tmux is gone"));
  timerRings(task);
  await engine.idle();
  expect(starts(task.id)).toEqual(["owner"]);
  expect(said(task.id)).toContain("Could not resume: tmux is gone");
  expect(store.pendingTurns(task.id).map((t) => t.body)).toEqual([
    "check the deploy",
  ]);
});

describe("a review's agent", () => {
  const PR = "https://github.com/acme/api/pull/40";

  class PrMux extends FakeMux {
    readonly checkout = repo();
    override async worktree(w: Worktree): Promise<MadeWorktree> {
      this.worktrees.push({ ...w, path: this.checkout });
      return { path: this.checkout, branch: w.branch };
    }
  }

  for (const cause of ["push", "owner"]) {
    test(`resumed by the ${cause} reads the PR's head, with no setup hooks`, async () => {
      const mux = new PrMux();
      mux.checkouts.set(mux.checkout, {
        kind: "worktree",
        main: "/src/api",
      });
      useMux(mux);
      let heads = 0;
      boot({
        context: () => Promise.reject(new Error("no guide runs here")),
        head: async () => {
          heads++;
          return { oid: "b".repeat(40), branch: "pr-head-40" };
        },
      });
      const task = engine.desk.newTask("Review acme/api#40", Kind.coding);
      store.updateTask(task.id, {
        repo: "acme/api",
        branch: "pr:40",
        url: PR,
      });
      store.addEdge(task.id, EdgeKind.reviews, PR, "triage");
      await engine.desk.run(
        engine.desk.startAgent(task.id, { branch: "pr:40" }),
      );
      await engine.desk.run(engine.desk.stopAgent(task.id));
      expect(heads).toBe(1);
      expect(store.getTask(task.id)!.worktree_bare).toBe(1);

      if (cause === "push") {
        engine.desk.authorPushed(task.id, "@alice pushed");
      } else {
        await engine.desk.run(engine.desk.startAgent(task.id));
      }
      await engine.idle();
      expect(mux.windows).toHaveLength(1);
      expect(heads).toBe(2);
      expect(mux.setUp).toHaveLength(0);
      expect(store.getTask(task.id)!.worktree_bare).toBe(1);
    });
  }
});
