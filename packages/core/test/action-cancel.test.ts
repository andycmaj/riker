// Cancelling a task action the owner started, at any point of its setup or
// run: it stops, and the task reads as it did before it began (the action's
// turn gone, a worktree made for it removed, its branch put back).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setGuideTool } from "@riker/code-review-plannotator/guide";
import { repo } from "@riker/code-review-plannotator/test/support/repo";
import { BrainStopped, type Thought, type ThoughtResult } from "../src/brain";
import { Engine } from "../src/engine";
import { isRunning } from "../src/action-runs";
import { runMove } from "../src/moves";
import { type MadeWorktree, type Worktree } from "../src/mux";
import { type Store, taskRef } from "../src/store";
import { Kind, TurnRole } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { freshHome, testConfig } from "./support/helpers";
import { testSeams, useBrain, useMux } from "./support/seams";

let store: Store;

// wt on pr:N checks out a real repo's feature branch, as a linked worktree
// Riker may remove. holdWorktrees() keeps wt at work until it is released.
class PrMux extends FakeMux {
  private hold: Promise<void> | null = null;
  private entered = () => {};
  constructor(private readonly checkout: string) {
    super();
    this.checkouts.set(checkout, { kind: "worktree", main: "/src/api" });
  }
  holdWorktrees() {
    let release!: () => void;
    this.hold = new Promise((r) => (release = r));
    const entered = new Promise<void>((r) => (this.entered = r));
    return { entered, release };
  }
  override async worktree(w: Worktree): Promise<MadeWorktree> {
    this.entered();
    if (this.hold) {
      await this.hold;
    }
    this.worktrees.push({ ...w, path: this.checkout });
    return { path: this.checkout, branch: w.branch };
  }
}

let mux: PrMux;
let checkout: string;
let calls: Thought[];
// Resolved once the model has been asked.
let asked: Promise<void>;

function waitingBrain() {
  let heard!: () => void;
  asked = new Promise((r) => (heard = r));
  useBrain(async (call): Promise<ThoughtResult> => {
    calls.push(call);
    heard();
    await new Promise<void>((r) => {
      if (call.signal?.aborted) {
        r();
      }
      call.signal?.addEventListener("abort", () => r());
    });
    throw new BrainStopped();
  });
}

beforeEach(() => {
  store = freshHome({ autostart: false, repos: { "acme/api": "/src/api" } });
  checkout = repo();
  mux = new PrMux(checkout);
  useMux(mux);
  calls = [];
  waitingBrain();
  setGuideTool({
    async save() {
      throw new Error("a cancelled guide is never saved");
    },
  });
});
afterEach(() => setGuideTool(null));

function review() {
  const engine = new Engine({
    store,
    seams: testSeams(),
    config: testConfig(),
  });
  const t = engine.desk.newTask("Review acme/api#40", Kind.coding);
  store.updateTask(t.id, {
    repo: "acme/api",
    branch: "pr:40",
    url: "https://github.com/acme/api/pull/40",
  });
  return { engine, task: store.getTask(t.id)! };
}

const turnIds = (taskId: number) => store.turnsForTask(taskId).map((t) => t.id);

describe("cancelling a guided review", () => {
  test("mid-run: the model call stops, its turn and the worktree made for it go", async () => {
    const { engine, task } = review();
    const before = turnIds(task.id);

    const started = await engine.desk.run(
      engine.desk.launchAction(task.id, "guide"),
    );
    if (started.type !== "started") {
      throw new Error(`not started: ${JSON.stringify(started)}`);
    }
    await asked;
    expect(store.getTask(task.id)!.worktree).toBe(checkout);
    expect(
      store
        .turnsForTask(task.id)
        .some((t) => t.role === TurnRole.action && t.status === "running"),
    ).toBe(true);
    expect(engine.desk.actionsRunning(task.id)).toEqual(["guide"]);

    expect(engine.desk.cancelAction(task.id).ok).toBe(true);
    const result = await started.done;

    expect(result).toMatchObject({ ok: false, cancelled: true });
    expect(result.terminal).toBeUndefined();
    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(mux.removed).toEqual([{ repoPath: "/src/api", branch: "pr:40" }]);
    const after = store.getTask(task.id)!;
    expect(after.worktree).toBeNull();
    expect(after.branch).toBe("pr:40");
    expect(turnIds(task.id)).toEqual(before);
    expect(isRunning(task.id, "guide")).toBe(false);
    expect(engine.desk.actionsRunning(task.id)).toEqual([]);
  });

  test("mid-setup: cancelled while its worktree is being made, no model is asked and the worktree goes once made", async () => {
    const { engine, task } = review();
    const before = turnIds(task.id);
    const wt = mux.holdWorktrees();

    const launching = engine.desk.run(
      engine.desk.launchAction(task.id, "guide"),
    );
    await wt.entered;
    expect(isRunning(task.id, "guide")).toBe(true);
    expect(engine.desk.cancelAction(task.id)).toMatchObject({
      ok: true,
      text: expect.stringContaining("cancelling guide"),
    });
    wt.release();
    const result = await launching;

    expect(result).toEqual({
      type: "cancelled",
      text: "Guided review, with review notes: cancelled",
    });
    expect(calls).toHaveLength(0);
    expect(mux.worktrees).toHaveLength(1);
    expect(mux.removed).toHaveLength(1);
    expect(store.getTask(task.id)!.worktree).toBeNull();
    expect(turnIds(task.id)).toEqual(before);
    expect(isRunning(task.id, "guide")).toBe(false);
  });

  test("a worktree the task had before is kept", async () => {
    const { engine, task } = review();
    await engine.desk.run(engine.desk.prepareAction(task.id, "guide"));
    const before = turnIds(task.id);

    const started = await engine.desk.run(
      engine.desk.launchAction(task.id, "guide"),
    );
    if (started.type !== "started") {
      throw new Error("not started");
    }
    await asked;
    engine.desk.cancelAction(task.id);
    expect((await started.done).cancelled).toBe(true);

    expect(mux.removed).toHaveLength(0);
    expect(store.getTask(task.id)!.worktree).toBe(checkout);
    expect(turnIds(task.id)).toEqual(before);
  });

  test("a worktree wt will not remove is kept, and the task says why", async () => {
    const { engine, task } = review();
    mux.removeFails = "worktree is dirty";
    const started = await engine.desk.run(
      engine.desk.launchAction(task.id, "guide"),
    );
    if (started.type !== "started") {
      throw new Error("not started");
    }
    await asked;
    engine.desk.cancelAction(task.id);
    expect((await started.done).cancelled).toBe(true);

    expect(store.getTask(task.id)!.worktree).toBe(checkout);
    const said = store.turnsForTask(task.id).at(-1)!;
    expect(said.body).toContain("worktree");
    expect(said.body).toContain("worktree is dirty");
  });

  test("it can run again after a cancel", async () => {
    const { engine, task } = review();
    const first = await engine.desk.run(
      engine.desk.launchAction(task.id, "guide"),
    );
    if (first.type !== "started") {
      throw new Error("not started");
    }
    await asked;
    engine.desk.cancelAction(task.id);
    await first.done;

    waitingBrain();
    const again = await engine.desk.run(
      engine.desk.launchAction(task.id, "guide"),
    );
    expect(again.type).toBe("started");
    await asked;
    engine.desk.cancelAction(task.id);
    if (again.type === "started") {
      await again.done;
    }
  });

  test("a second launch while one sets up is refused", async () => {
    const { engine, task } = review();
    const first = await engine.desk.run(
      engine.desk.launchAction(task.id, "guide"),
    );
    expect(
      await engine.desk.run(engine.desk.launchAction(task.id, "guide")),
    ).toEqual({
      type: "failed",
      error: "guide is already running here",
    });
    engine.desk.cancelAction(task.id);
    if (first.type === "started") {
      await first.done;
    }
  });

  test("with nothing running there is nothing to cancel", () => {
    const { engine, task } = review();
    expect(engine.desk.cancelAction(task.id)).toEqual({
      ok: false,
      text: `${taskRef(task.id)}: no action is setting up`,
    });
  });

  test("an action started by a move is cancelled the same way", async () => {
    const { engine, task } = review();
    const said = await runMove(store, engine.desk, "action", {
      task: taskRef(task.id),
      name: "guide",
    });
    expect(said.result).toContain("started guide");
    await asked;
    expect(engine.desk.cancelAction(task.id).ok).toBe(true);
    await engine.idle();
    expect(isRunning(task.id, "guide")).toBe(false);
    expect(store.getTask(task.id)!.worktree).toBeNull();
    expect(
      store.turnsForTask(task.id).some((t) => t.role === TurnRole.action),
    ).toBe(false);
  });
});
