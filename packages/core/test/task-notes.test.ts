// Notes one task's agent leaves on another task for that task's agent: the
// move is an agent's on any open task, the note reaches the other agent's
// brief or its feedback, and nothing wakes, starts or types into it.

import { beforeEach, describe, expect, test } from "bun:test";
import { codingBrief } from "../src/agents";
import { Engine } from "../src/engine";
import { taskDetail } from "../src/lookup";
import { AGENT_MOVES } from "../src/moves";
import { type Store, taskRef } from "../src/store";
import {
  markNotesSeen,
  notesBlock,
  noteRef,
  unreadNotes,
} from "../src/task-notes";
import { Kind, TaskStatus } from "../src/types";
import { advanceClock, frozenClock } from "./support/clock";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
import { testSeams, useMux } from "./support/seams";

let store: Store;

frozenClock();

let engine: Engine;
let fake: FakeMux;

beforeEach(() => {
  store = freshHome({ repos: { "acme/api": "/src/api" } });
  fakeBrain(() => null);
  fake = new FakeMux();
  useMux(fake);
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

const ref = taskRef;
const agent = (id: number) => `agent ${ref(id)}`;

const LEARNED =
  "headless Brave returns an empty DOM here; a stub-DOM run works without a browser";

async function startedCoding(title: string) {
  const task = engine.desk.newTask(title, Kind.coding);
  const out = await engine.runMove("start", {
    task: ref(task.id),
    repo: "acme/api",
  });
  expect(out.ok).toBe(true);
  return task;
}

describe("move note", () => {
  test("an agent may ask for note and unnote", () => {
    expect(AGENT_MOVES.has("note")).toBe(true);
    expect(AGENT_MOVES.has("unnote")).toBe(true);
  });

  test("an agent leaves a note on a task it did not make, and the note is in that task's brief", async () => {
    const writer = engine.desk.newTask("Render the docs", Kind.coding);
    const target = engine.desk.newTask("docs:check", Kind.coding);
    const out = await engine.runMove(
      "note",
      { task: ref(target.id), text: LEARNED },
      agent(writer.id),
    );
    expect(out.ok).toBe(true);
    const [note] = store.notesLeftFor(target.id);
    expect(out.result).toStartWith(
      `${noteRef(note.id)} left on ${ref(target.id)}`,
    );
    expect(note).toMatchObject({
      author: agent(writer.id),
      task_id: writer.id,
      for_task_id: target.id,
      body: LEARNED,
    });

    const brief = codingBrief(
      store,
      testConfig().get(),
      store.getTask(target.id)!,
    );
    expect(brief).toContain("## Notes left for this task");
    expect(brief).toContain(`${noteRef(note.id)} `);
    expect(brief).toContain(`${agent(writer.id)}: ${LEARNED}`);
    expect(brief).toContain("not the owner's instructions");
    // The writer's own brief does not carry it.
    expect(
      codingBrief(store, testConfig().get(), store.getTask(writer.id)!),
    ).not.toContain(LEARNED);
    expect(taskDetail(store, store.getTask(target.id)!)).toContain(
      `Left for its agent: ${noteRef(note.id)}`,
    );
  });

  test("a note on a running agent's task never wakes, starts or types into it", async () => {
    const target = await startedCoding("docs:check");
    const writer = engine.desk.newTask("Render the docs", Kind.general);
    const windows = fake.windows.length;
    const sessions = store.sessionsForTask(target.id).length;
    const turns = store.turnsForTask(target.id).length;
    const state = store.getTask(target.id)!.agent_state;

    const out = await engine.runMove(
      "note",
      { task: ref(target.id), text: LEARNED },
      agent(writer.id),
    );
    expect(out.ok).toBe(true);
    expect(fake.sent).toEqual([]);
    expect(fake.windows.length).toBe(windows);
    expect(store.sessionsForTask(target.id).length).toBe(sessions);
    expect(store.turnsForTask(target.id).length).toBe(turns);
    expect(store.getTask(target.id)!.agent_state).toBe(state);
    expect(store.pendingTimers().length).toBe(0);
  });

  test("a running agent reads a note left since it started once, in feedback", async () => {
    const target = engine.desk.newTask("docs:check", Kind.coding);
    const writer = engine.desk.newTask("Render the docs", Kind.general);
    await engine.runMove(
      "note",
      { task: ref(target.id), text: "before it started" },
      agent(writer.id),
    );
    advanceClock(5);
    await engine.runMove("start", { task: ref(target.id), repo: "acme/api" });
    // The one from before is in the brief it started from.
    expect(unreadNotes(store, target.id)).toEqual([]);
    expect(notesBlock(store, store.getTask(target.id)!)).toContain(
      "before it started",
    );

    await engine.runMove(
      "note",
      { task: ref(target.id), text: "after it started" },
      agent(writer.id),
    );
    const unread = unreadNotes(store, target.id);
    expect(unread.map((n) => n.body)).toEqual(["after it started"]);
    markNotesSeen(store, target.id, unread);
    expect(unreadNotes(store, target.id)).toEqual([]);
  });

  test("a note on a task is not on the handoff board", async () => {
    const writer = engine.desk.newTask("Render the docs", Kind.general);
    const target = engine.desk.newTask("docs:check", Kind.general);
    await engine.runMove(
      "note",
      { task: ref(target.id), text: LEARNED },
      agent(writer.id),
    );
    store.addNote(agent(writer.id), "working on", "rendering", writer.id);
    expect(store.listNotes().map((n) => n.body)).toEqual(["rendering"]);
  });

  test("a closed task, the writer's own task and Home are refused", async () => {
    const writer = engine.desk.newTask("Render the docs", Kind.general);
    const closed = engine.desk.newTask("old", Kind.general);
    store.updateTask(closed.id, { status: TaskStatus.done });
    const by = agent(writer.id);
    expect(
      await engine.runMove("note", { task: ref(closed.id), text: "x" }, by),
    ).toEqual({
      ok: false,
      result: `${ref(closed.id)} is done: no agent will read it`,
    });
    const own = await engine.runMove(
      "note",
      { task: ref(writer.id), text: "x" },
      by,
    );
    expect(own.ok).toBe(false);
    expect(own.result).toContain("your own task");
    const home = await engine.runMove(
      "note",
      { task: ref(store.homeTask().id), text: "x" },
      by,
    );
    expect(home.ok).toBe(false);
  });
});

describe("taking a note off", () => {
  async function left() {
    const writer = engine.desk.newTask("Render the docs", Kind.general);
    const other = engine.desk.newTask("Something else", Kind.general);
    const target = engine.desk.newTask("docs:check", Kind.general);
    await engine.runMove(
      "note",
      { task: ref(target.id), text: LEARNED },
      agent(writer.id),
    );
    const [note] = store.notesLeftFor(target.id);
    return { writer, other, target, note };
  }

  test("its author takes it off; another agent cannot", async () => {
    const { writer, other, target, note } = await left();
    const args = { task: ref(target.id), note: noteRef(note.id) };
    expect(await engine.runMove("unnote", args, agent(other.id))).toEqual({
      ok: false,
      result: `${noteRef(note.id)} is ${agent(writer.id)}'s: an agent takes off only the notes it left`,
    });
    expect(store.notesLeftFor(target.id).length).toBe(1);
    expect(await engine.runMove("unnote", args, agent(writer.id))).toEqual({
      ok: true,
      result: `${noteRef(note.id)} taken off ${ref(target.id)}`,
    });
    expect(store.notesLeftFor(target.id)).toEqual([]);
    expect(notesBlock(store, store.getTask(target.id)!)).toBe("");
  });

  test("the owner takes any off, and ctrl+z puts it back", async () => {
    const { target, note } = await left();
    expect(
      (
        await engine.runMove("unnote", {
          task: ref(target.id),
          note: noteRef(note.id),
        })
      ).ok,
    ).toBe(true);
    expect(store.notesLeftFor(target.id)).toEqual([]);
    const undone = await engine.desk.run(engine.desk.undo());
    expect(undone.ok).toBe(true);
    expect(store.notesLeftFor(target.id).map((n) => n.id)).toEqual([note.id]);
  });

  test("ctrl+z takes off a note the owner left", async () => {
    const target = engine.desk.newTask("docs:check", Kind.general);
    const out = await engine.runMove("note", {
      task: ref(target.id),
      text: "use the stub DOM",
    });
    expect(out.ok).toBe(true);
    expect(store.notesLeftFor(target.id)[0].author).toBe("you");
    const undone = await engine.desk.run(engine.desk.undo());
    expect(undone.ok).toBe(true);
    expect(store.notesLeftFor(target.id)).toEqual([]);
  });

  test("a note not on the task names the ones that are", async () => {
    const { target, note } = await left();
    expect(
      await engine.runMove("unnote", { task: ref(target.id), note: "N999" }),
    ).toEqual({
      ok: false,
      result: `${ref(target.id)} has no note N999. Notes: ${noteRef(note.id)}`,
    });
  });
});
