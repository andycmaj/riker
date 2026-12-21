// Dismissing a draft drops it unsent: nothing goes out, the task no longer
// has one waiting, the agent reads that the owner dismissed it, and the
// dismissal is kept as a correction to learn from.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Engine } from "../src/engine";
import { runMove } from "../src/moves";
import { type DraftKind, pluginOf } from "../src/plugins";
import { type Store, taskRef } from "../src/store";
import { transcript } from "../src/transcript";
import { ActionState, Kind, TurnRole } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { testSeams, useMux } from "./support/seams";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";

let store: Store;

let engine: Engine | null = null;
let sent: string[] = [];

const comment: DraftKind = {
  type: "github_comment",
  build: () => null,
  describe: (a) => `comment on ${String(a.repo)}`,
  text: (a) => String(a.body),
  withText: (a, body) => ({ ...a, body }),
  send: async (a) => (sent.push(String(a.body)), "commented"),
};

beforeEach(() => {
  store = freshHome();
  useMux(new FakeMux());
  // The correction's learning call: nothing to learn here.
  fakeBrain(() => ({ line: null }));
  sent = [];
  engine = new Engine({
    store,
    seams: testSeams(),
    config: testConfig(),
    offline: true,
    plugins: [pluginOf("gh", { drafts: [comment] })],
  });
});

afterEach(() => {
  engine?.stop();
  engine = null;
});

function draft(): { taskId: number; turnId: number } {
  const t = store.createTask({
    title: "reply",
    kind: Kind.general,
    channel: "github",
  });
  const turn = store.addTurn({
    taskId: t.id,
    role: TurnRole.agent,
    body: "drafted",
  });
  store.setTurnAction(turn.id, {
    type: "github_comment",
    repo: "a/b",
    number: 1,
    body: "thanks",
  });
  return { taskId: t.id, turnId: turn.id };
}

test("dismiss drops the waiting draft unsent", () => {
  const { taskId, turnId } = draft();
  expect(engine!.desk.dismissDraft(taskId)).toBe(true);
  expect(store.pendingAction(taskId)).toBeNull();
  expect(store.getTurn(turnId)!.action_state).toBe(ActionState.dismissed);
  expect(sent).toEqual([]);
});

test("with no draft waiting, dismiss does nothing and says so", () => {
  const t = store.createTask({
    title: "none",
    kind: Kind.general,
    channel: "github",
  });
  expect(engine!.desk.dismissDraft(t.id)).toBe(false);
});

test("the agent reads that the owner dismissed its draft", () => {
  const { taskId } = draft();
  engine!.desk.dismissDraft(taskId);
  expect(transcript(store.turnsForTask(taskId))).toContain(
    "(the owner dismissed its draft)",
  );
});

test("a dismissal is kept as a correction, with the words dropped", () => {
  const { taskId } = draft();
  engine!.desk.dismissDraft(taskId);
  const row = store.recentCorrections(1)[0];
  expect(row.task_id).toBe(taskId);
  expect(row.what).toBe("dismissed the draft unsent");
  expect(row.before).toContain("thanks");
});

test("the dismiss move drops it, and refuses when none waits", async () => {
  const { taskId } = draft();
  const ref = taskRef(taskId);
  const said = await runMove(store, engine!.desk, "dismiss", { task: ref });
  expect(said.result).toBe(`dismissed the draft on ${ref}`);
  expect(store.pendingAction(taskId)).toBeNull();
  const again = await runMove(store, engine!.desk, "dismiss", { task: ref });
  expect(again.result).toContain(`${ref} has no draft waiting`);
});
