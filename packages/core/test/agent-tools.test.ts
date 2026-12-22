import { beforeEach, describe, expect, test } from "bun:test";
import {
  MAX_ANSWER_CHARS,
  serveTools,
  servedMovesHelp,
  type AgentTool,
} from "../src/agent-tools";
import { Engine } from "../src/engine";
import { AGENT_MOVES, OWN_TASK_MOVES } from "../src/moves";
import { pluginOf } from "../src/plugins";
import { type Store, taskRef } from "../src/store";
import { Kind, type TaskRow } from "../src/types";
import { freshHome, testConfig } from "./support/helpers";
import { testSeams } from "./support/seams";

let store: Store;
let engine: Engine;
let mine: TaskRow;
let other: TaskRow;

beforeEach(() => {
  store = freshHome();
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
  mine = engine.desk.newTask("Count the seats", Kind.general);
  other = engine.desk.newTask("Order chairs", Kind.general);
});

const call = (name: string, args: unknown, caller = mine) =>
  serveTools(engine.tools, caller)
    .find((t) => t.name === name)!
    .call(args);
const look = (args: unknown) => call("riker_lookup", args);
const move = (verb: string, args: Record<string, unknown>) =>
  call("riker_move", { verb, args });
const moves = () =>
  store.db.query("SELECT verb, asked_by, status FROM moves").all();

describe("riker_lookup", () => {
  test("a task by its ref, or the caller's own", async () => {
    expect((await look({ what: "task" })).text).toContain("Count the seats");
    expect(
      (await look({ what: "task", query: taskRef(other.id) })).text,
    ).toContain("Order chairs");
    expect(await look({ what: "task", query: "RIKER-0999" })).toEqual({
      ok: false,
      text: "no task RIKER-0999",
    });
  });

  test("tasks by words, and projects", async () => {
    const found = await look({ what: "tasks", query: "chairs" });
    expect(found.text).toContain("Order chairs");
    expect(found.text).not.toContain("Count the seats");
    store.createProject({ name: "web", tmuxSession: "web" });
    expect((await look({ what: "projects" })).text).toStartWith("web [");
    expect((await look({ what: "project", query: "web" })).ok).toBe(true);
    expect((await look({ what: "project", query: "nope" })).ok).toBe(false);
  });

  test("notes left for the caller are read once, as its agent", async () => {
    store.addNote("agent RIKER-0009", "note", "the board", null);
    engine.desk.leaveNote(mine.id, "for you", "you", null);
    const first = await look({ what: "notes" });
    expect(first.text).toContain("the board");
    expect(first.text).toContain("Notes left for this task");
    expect((await look({ what: "notes" })).text).not.toContain(
      "Notes left for this task",
    );
  });

  test("knowledge by words, with no local model", async () => {
    const e = store.addKnowledge("tmux", "Paste limit", "16KB", "you", null);
    expect((await look({ what: "knowledge", query: "paste" })).text).toBe(
      `#${e.id} [tmux] Paste limit\n  16KB`,
    );
    expect(
      (await look({ what: "knowledge_related", query: `#${e.id}` })).ok,
    ).toBe(true);
  });

  test("an unknown lookup names the ones there are", async () => {
    const said = await look({ what: "everything" });
    expect(said.ok).toBe(false);
    expect(said.text).toContain("tasks, task, subjects");
  });
});

describe("riker_move", () => {
  test("is kept as the calling task's own move, made at once", async () => {
    expect(
      await move("retitle", { task: taskRef(mine.id), title: "Seats counted" }),
    ).toMatchObject({ ok: true });
    expect(store.getTask(mine.id)!.title).toBe("Seats counted");
    expect(moves()).toEqual([
      {
        verb: "retitle",
        asked_by: `agent ${taskRef(mine.id)}`,
        status: "done",
      },
    ]);
    expect(await engine.drainMoves()).toBe(0);
  });

  test("runMove's checks hold: another task, the owner's moves", async () => {
    const said = await move("retitle", {
      task: taskRef(other.id),
      title: "Mine now",
    });
    expect(said.ok).toBe(false);
    expect(said.text).toContain("an agent changes only its own task");
    expect(store.getTask(other.id)!.title).toBe("Order chairs");
    expect(moves()).toMatchObject([{ status: "failed" }]);
    expect((await move("done", { task: taskRef(mine.id) })).ok).toBe(false);
    expect(store.getTask(mine.id)!.status).toBe("open");
  });

  test("a task it makes comes from the caller", async () => {
    await move("new", { title: "Follow up" });
    const made = store.listTasks().find((t) => t.title === "Follow up")!;
    expect(made.from_task_id).toBe(mine.id);
  });

  test("an arg the move does not take, a file among them, is refused", async () => {
    const said = await move("note", {
      task: taskRef(other.id),
      file: "/etc/passwd",
    });
    expect(said.ok).toBe(false);
    expect(said.text).toStartWith("note has no arg file: it takes task");
    expect(moves()).toEqual([]);
  });

  test("a number is taken as text, a false flag as not given", async () => {
    expect((await move("remind", { task: taskRef(mine.id), days: 3 })).ok).toBe(
      true,
    );
    expect(
      (await move("wait_on", { task: taskRef(mine.id), who: false })).ok,
    ).toBe(true);
    expect(store.getTask(mine.id)!.waiting_on).toBeNull();
  });

  test("its help lists every move an agent may make, and no file arg", () => {
    const verbs = servedMovesHelp()
      .split("\n")
      .map((l) => /^- (\w+) \{/.exec(l)?.[1]);
    expect(new Set(verbs)).toEqual(
      new Set([...AGENT_MOVES, ...OWN_TASK_MOVES]),
    );
    expect(servedMovesHelp()).not.toContain("file?:");
  });
});

describe("the registry", () => {
  const tool = (run: AgentTool["run"]): AgentTool => ({
    name: "theirs",
    description: "",
    inputSchema: {},
    run,
  });

  test("takes a plugin's tools, and hands each the calling task", async () => {
    engine = new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      plugins: [
        pluginOf("p", {
          tools: [tool((caller) => ({ ok: true, text: caller.title }))],
        }),
      ],
    });
    expect(await call("theirs", {})).toEqual({
      ok: true,
      text: "Count the seats",
    });
  });

  test("a throw, a non-object and a long answer are all answers", async () => {
    const [boom, long] = serveTools(
      [
        tool(() => {
          throw new Error("broke");
        }),
        tool(() => ({ ok: true, text: "x".repeat(MAX_ANSWER_CHARS * 2) })),
      ],
      mine,
    );
    expect(await boom!.call({})).toEqual({ ok: false, text: "broke" });
    expect((await boom!.call("nope")).ok).toBe(false);
    expect((await long!.call({})).text.length).toBeLessThan(
      MAX_ANSWER_CHARS + 100,
    );
  });
});
