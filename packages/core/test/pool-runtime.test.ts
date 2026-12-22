import { Effect } from "effect";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  AgentPool,
  instructionsHash,
  runtimeFor,
  turnInstructions,
} from "../src/agents";
import {
  routeRuntimes,
  type AgentRuntime,
  type Thought,
  type ThoughtResult,
} from "../src/brain";
import type { RikerConfig } from "../src/config";
import { Engine } from "../src/engine";
import { runMove } from "../src/moves";
import { type Store, taskRef } from "../src/store";
import { Kind, TurnRole } from "../src/types";
import { freshHome, testConfig } from "./support/helpers";
import { testSeams, useBrain } from "./support/seams";

let store: Store;
let claude: Thought[];
let codex: Thought[];
let threads: number;

const answer = (call: Thought, sessionId: string): ThoughtResult => ({
  text: "",
  structured: {
    about: "the ask",
    did: `answered on ${call.runtime ?? "claude"}`,
    next: "Nothing left to do here",
    state: "done",
  },
  sessionId,
  durationMs: 1,
  isError: false,
});

// Claude keeps the session id it was handed; Codex names its own thread.
const fakeClaude: AgentRuntime = async (call) => {
  claude.push(call);
  return answer(call, call.resume ?? call.sessionId ?? "");
};
const fakeCodex: AgentRuntime = async (call) => {
  codex.push(call);
  return answer(call, call.resume ?? `thread-${++threads}`);
};

function setup(config: Partial<RikerConfig> = {}) {
  store = freshHome(config);
  claude = [];
  codex = [];
  threads = 0;
  useBrain(routeRuntimes(fakeClaude, { codex: fakeCodex }));
}

function pool(): AgentPool {
  return new AgentPool({ store, seams: testSeams(), config: testConfig() });
}

function generalTask(runtime: string | null = null): number {
  const t = store.createTask({
    title: "Seat count",
    kind: Kind.general,
    channel: "manual",
  });
  store.updateTask(t.id, { runtime });
  store.addTurn({
    taskId: t.id,
    role: TurnRole.you,
    author: "you",
    body: "How many seats?",
  });
  return t.id;
}

const turn = (taskId: number, reason = "test") =>
  Effect.runPromise(pool().request(taskId, reason, "owner"));

beforeEach(() => setup());

describe("which runtime a task's turns run on", () => {
  test("its own, else its role's default; Home and managers stay on claude", () => {
    setup({ runtime: { general: "codex", models: {} } });
    const task = store.getTask(generalTask())!;
    expect(runtimeFor(task, testConfig().get())).toBe("codex");
    expect(runtimeFor({ ...task, runtime: "claude" }, testConfig().get())).toBe(
      "claude",
    );
    expect(runtimeFor({ ...task, kind: Kind.home }, testConfig().get())).toBe(
      "claude",
    );
    expect(
      runtimeFor({ ...task, kind: Kind.manager }, testConfig().get()),
    ).toBe("claude");
  });

  test("a task left alone runs on claude", async () => {
    await turn(generalTask());
    expect(claude).toHaveLength(1);
    expect(codex).toHaveLength(0);
  });
});

describe("a general task on codex", () => {
  test("thinks there, with codex's model from config and no claude model", async () => {
    setup({ runtime: { general: "claude", models: { codex: "gpt-test" } } });
    const id = generalTask("codex");
    await turn(id);
    expect(codex).toHaveLength(1);
    expect(codex[0]).toMatchObject({ runtime: "codex", model: "gpt-test" });
    const last = store.turnsForTask(id).at(-1)!;
    expect(last.did).toBe("answered on codex");
  });

  test("with no model in config, codex picks its own", async () => {
    const id = generalTask("codex");
    await turn(id);
    expect(codex[0]!.model).toBeUndefined();
  });

  test("its session keeps the runtime, the thread id and the instructions' hash", async () => {
    const id = generalTask("codex");
    await turn(id);
    const session = store.latestSession(id)!;
    expect(session).toMatchObject({
      runtime: "codex",
      runtime_id: "thread-1",
      instructions_hash: instructionsHash(turnInstructions(testConfig().get())),
    });
  });

  test("the next turn resumes by the thread's id, in the same Riker session", async () => {
    const id = generalTask("codex");
    await turn(id, "first");
    const first = store.latestSession(id)!.id;
    await turn(id, "second");
    expect(codex[1]!.resume).toBe("thread-1");
    expect(store.latestSession(id)!.id).toBe(first);
  });

  test("changed instructions start a new session", async () => {
    const id = generalTask("codex");
    await turn(id, "first");
    store.updateSession(store.latestSession(id)!.id, {
      instructions_hash: "older",
    });
    await turn(id, "second");
    expect(codex[1]!.resume).toBeUndefined();
    expect(store.latestSession(id)!.runtime_id).toBe("thread-2");
  });

  test("moving back to claude starts a claude session, not the thread", async () => {
    const id = generalTask("codex");
    await turn(id, "first");
    store.updateTask(id, { runtime: "claude" });
    await turn(id, "second");
    expect(claude).toHaveLength(1);
    expect(claude[0]!.resume).toBeUndefined();
    expect(store.latestSession(id)!.runtime).toBeNull();
  });

  test("a connector granted to the role keeps the turn on claude, and says why", async () => {
    setup({
      capabilities: {
        ...testConfig().get().capabilities,
        grants: { general: ["slack.read"] },
      },
    });
    const id = generalTask("codex");
    await turn(id);
    expect(codex).toHaveLength(0);
    expect(claude).toHaveLength(1);
    const steps = JSON.parse(store.turnsForTask(id).at(-1)!.steps ?? "[]");
    expect(steps[0]).toBe(
      "runs on claude: the general role is granted a connector, which codex cannot load",
    );
  });
});

describe("the runtime move", () => {
  function engine(): Engine {
    return new Engine({ store, seams: testSeams(), config: testConfig() });
  }

  test("sets a runtime the brain has, and default clears it", async () => {
    const e = engine();
    const id = generalTask();
    const said = await runMove(store, e.desk, "runtime", {
      task: taskRef(id),
      to: "codex",
    });
    expect(said).toEqual({
      ok: true,
      result: `${taskRef(id)} runs on codex from its next turn`,
    });
    expect(store.getTask(id)!.runtime).toBe("codex");
    await runMove(store, e.desk, "runtime", {
      task: taskRef(id),
      to: "default",
    });
    expect(store.getTask(id)!.runtime).toBeNull();
  });

  test("refuses a runtime the brain does not have", async () => {
    const said = await runMove(store, engine().desk, "runtime", {
      task: taskRef(generalTask()),
      to: "opencode",
    });
    expect(said).toMatchObject({
      ok: false,
      result: "no opencode runtime here: claude | codex | default",
    });
  });

  test("refuses a coding task: its agent is claude in tmux", async () => {
    const t = store.createTask({
      title: "Fix it",
      kind: Kind.coding,
      channel: "manual",
    });
    const said = await runMove(store, engine().desk, "runtime", {
      task: taskRef(t.id),
      to: "codex",
    });
    expect(said.ok).toBe(false);
    expect(said.result).toContain("runs as interactive claude in tmux");
  });
});
