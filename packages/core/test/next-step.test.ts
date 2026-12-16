import { beforeEach, describe, expect, test } from "bun:test";
import { NextStepAsker, nextSteps, YOURS_TO_CLOSE } from "../src/next-step";
import { type Store, taskRef } from "../src/store";
import {
  AgentState,
  DigestBy,
  DigestOutcome,
  Kind,
  NoteLabel,
  SpendRole,
  TurnRole,
  type TaskRow,
} from "../src/types";
import { config, fakeBrain, freshHome } from "./support/helpers";
import { testSeams } from "./support/seams";

let store: Store;

let task: TaskRow;
beforeEach(() => {
  store = freshHome();
  task = store.createTask({
    title: "Retry failed sends",
    kind: Kind.coding,
    channel: "owner",
  });
  store.updateTask(task.id, { agent_state: AgentState.ready });
});

const EARLIER = "2020-01-01T00:00:00.000Z";

function writeUp(next: string, at?: string): void {
  store.addDigest({
    task_id: task.id,
    session_id: null,
    at,
    by: DigestBy.agent,
    outcome: DigestOutcome.ready,
    goals: "",
    did: "Added retries",
    decisions: "",
    learned: "",
    next,
    blocked: "",
    questions: "",
    links: "{}",
    knowledge: "[]",
    covers_to: null,
  });
}

function agentTurn(did: string, next: string): void {
  const turn = store.addTurn({
    taskId: task.id,
    role: TurnRole.agent,
    body: did,
  });
  store.updateTurn(turn.id, { did, next });
}

const note = (body: string) =>
  store.addNote("agent", NoteLabel.note, body, task.id);
const step = () => nextSteps(store).get(task.id) ?? null;

describe("what is written down", () => {
  test("the write-up's first Next item, as plain text", () => {
    writeUp("Merge [PR 7](https://x.test/7) after `main` is green.\nThen tag");
    expect(step()).toBe("next: Merge PR 7 after main is green");
  });

  test("the write-up outranks an older note; a newer note's Next outranks it", () => {
    note("Pushed. Next: ask Ruth");
    writeUp("Merge PR 7", "2999-01-01T00:00:00.000Z");
    expect(step()).toBe("next: Merge PR 7");

    writeUp("Merge PR 7", EARLIER);
    expect(step()).toBe("next: ask Ruth");
    note("PR 7 is green");
    expect(step()).toBe("next: Merge PR 7");
  });

  test("the agent's last turn, but not done's own words for an open task", () => {
    agentTurn("Looked it up", "Pick a licence tier");
    expect(step()).toBe("next: Pick a licence tier");
    agentTurn("Looked it up", "For you to do: pick a tier.");
    expect(step()).toBe("next: pick a tier");
    agentTurn("Looked it up", "Which tier?");
    expect(step()).toBe("Which tier?");
    agentTurn("Pushed", `${YOURS_TO_CLOSE} (a reply may be owed).`);
    expect(step()).toBeNull();
    agentTurn("Answered", "Nothing left to do here.");
    expect(step()).toBe("nothing left: yours to close");
  });

  test("a closed task has none", () => {
    writeUp("Merge PR 7");
    store.updateTask(task.id, { status: "done" });
    expect(step()).toBeNull();
  });
});

describe("asking a model", () => {
  test("once per write-up, note or turn, and the answer is kept", async () => {
    const calls = fakeBrain(() => ({ next: "Review PR 7." }));
    const asker = new NextStepAsker();
    note("PR 7 is up");
    const before = store.getTask(task.id)!.updated_at;
    expect(await asker.tick(store, testSeams(), config())).toBe(1);
    expect(step()).toBe("next: Review PR 7");
    expect(store.getTask(task.id)!.updated_at).toBe(before);
    expect(calls[0].spend).toEqual({
      role: SpendRole.nextStep,
      taskId: task.id,
    });

    // Other writes to the task, and a restart, ask nothing.
    store.updateTask(task.id, { title: "Retry sends" });
    expect(await asker.tick(store, testSeams(), config())).toBe(0);
    expect(await new NextStepAsker().tick(store, testSeams(), config())).toBe(
      0,
    );

    // Something new makes the answer stale until it is asked again.
    note("PR 7 has conflicts");
    expect(step()).toBeNull();
    expect(await asker.tick(store, testSeams(), config())).toBe(1);
    expect(calls).toHaveLength(2);
  });

  test("not when something written says it, nothing is, or its agent works", async () => {
    const calls = fakeBrain(() => ({ next: "x" }));
    const asker = new NextStepAsker();
    expect(await asker.tick(store, testSeams(), config())).toBe(0);
    writeUp("Merge PR 7");
    expect(await asker.tick(store, testSeams(), config())).toBe(0);
    writeUp("");
    store.updateTask(task.id, { agent_state: AgentState.working });
    expect(await asker.tick(store, testSeams(), config())).toBe(0);
    expect(calls).toHaveLength(0);
  });

  test("an empty answer is kept; a failed one is not asked again each tick", async () => {
    let calls = fakeBrain(() => ({ next: "" }));
    const asker = new NextStepAsker();
    note("PR 7 is up");
    await asker.tick(store, testSeams(), config());
    store.updateTask(task.id, { title: "a" });
    await asker.tick(store, testSeams(), config());
    expect(calls).toHaveLength(1);
    expect(step()).toBeNull();

    calls = fakeBrain(() => null);
    note("PR 7 moved");
    await asker.tick(store, testSeams(), config());
    store.updateTask(task.id, { title: "b" });
    await asker.tick(store, testSeams(), config());
    expect(calls).toHaveLength(1);
    expect(step()).toBeNull();
  });
});
