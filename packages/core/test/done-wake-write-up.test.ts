import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { handleDone, handleHook } from "../src/hooks";
import { Engine } from "../src/engine";
import { sessionStarted } from "../src/lifecycle";
import { planFile, STEPS_CLOSE, STEPS_OPEN } from "../src/plan";
import { type Store, taskRef } from "../src/store";
import {
  DigestBy,
  DigestOutcome,
  Kind,
  SessionKind,
  TurnRole,
} from "../src/types";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Engine as EngineService } from "../src/engine-layer";
import { engineTest, runEngine } from "./support/effect";
import { FakeMux } from "./support/fake-mux";
import { fakeBrain, freshHome, testConfig } from "./support/helpers";
import { frozenClock, TEST_NOW } from "./support/clock";
import { testSeams, useMux } from "./support/seams";

let store: Store;

frozenClock();

const T0 = TEST_NOW.getTime();

let engine: Engine;

beforeEach(() => {
  store = freshHome({ repos: { "acme/api": "/src/api" } });
  fakeBrain(() => null);
  useMux(new FakeMux());
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

const triggers = (managerId: number) =>
  store
    .turnsForTask(managerId)
    .filter((t) => t.role === TurnRole.trigger)
    .map((t) => t.body);

function jsonl(...entries: unknown[]): string {
  return entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

const said = (text: string) => ({
  type: "assistant",
  message: { content: [{ type: "text", text }] },
});
const bash = (command: string) => ({
  type: "assistant",
  message: {
    content: [{ type: "tool_use", name: "Bash", input: { command } }],
  },
});
const read = (file: string) => ({
  type: "assistant",
  message: {
    content: [{ type: "tool_use", name: "Read", input: { file_path: file } }],
  },
});

// A plan-driven project with a manager, its one coding step linked by
// task:N from the plan (no step file), and the journal and story off, as
// they are by default.
function planned() {
  const p = store.createProject({
    name: "Billing",
    tmuxSession: "billing",
    repos: ["acme/api"],
  });
  const task = engine.desk.newTask("Retry failed charges", Kind.coding, "", {
    projectId: p.id,
  });
  const file = planFile(store, store.getProject(p.id)!);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `# Billing\n\n${STEPS_OPEN}\n## Charges\n- [ ] Retry [work](task:${task.id})\n${STEPS_CLOSE}\n`,
  );
  store.setPlanEdges(p.id, [`task:${task.id}`], "you");
  const manager = store.ensureManager(p.id);
  return { p, task, manager };
}

// The task's agent ran in tmux and left a transcript.
function ran(taskId: number, ...entries: unknown[]) {
  const id = `sess-${taskId}`;
  sessionStarted(store, {
    id,
    taskId,
    kind: SessionKind.tmux,
    cwd: "/w",
    startedBy: "owner",
  });
  const path = join(process.env.RIKER_HOME!, `${id}.jsonl`);
  writeFileSync(path, jsonl(...entries));
  store.updateSession(id, { transcript_path: path });
  return { taskId, sessionId: id };
}

const WATCHER = {
  outcome: "ready",
  did: ["Charges retry three times"],
  next: ["Email the customer after the last retry"],
};

describe("a planned task marked done by the owner, its agent never having called done", () => {
  test("the manager's wake waits for the watcher and carries its write-up, Next items included", async () => {
    const { task, manager } = planned();
    engine.wakeManagers(T0);
    await engine.writeJournals();
    ran(task.id, said("retrying"), bash("git commit -m 'retry charges'"));
    const calls = fakeBrain(() => WATCHER);

    await engine.desk.run(engine.desk.close(task.id));
    expect(engine.wakeManagers(T0)).toEqual([]);
    expect(triggers(manager.id)).toEqual([]);

    await engine.writeJournals();
    expect(calls.filter((c) => c.model === "haiku")).toHaveLength(1);
    expect(engine.wakeManagers(T0 + 4000)).toEqual([manager.id]);
    const reason = triggers(manager.id)[0];
    expect(reason).toStartWith(`${taskRef(task.id)} done: revise the plan`);
    expect(reason).not.toContain("behind another turn");
    expect(reason).toContain(
      `${taskRef(task.id)}'s write-up:\nDid:\n- Charges retry three times\nNext:\n- Email the customer after the last retry`,
    );
    expect(reason).toContain("make its Next items steps");
  });

  test("a running engine wakes the manager with the write-up once the watcher is back", () => {
    // Before the layer, which takes the brain as it is built.
    fakeBrain(() => WATCHER);
    return runEngine(
      engineTest(store, new FakeMux()),
      Effect.gen(function* () {
        const { engine, idle, run } = yield* EngineService;
        const { task, manager } = planned();
        // The journal's first look, and the wake's, start at the newest event.
        yield* TestClock.adjust("2 seconds");
        yield* idle;
        ran(task.id, said("retrying"), bash("git commit -m 'retry charges'"));
        yield* run(engine.desk.close(task.id));
        // The watch sees the close; the write-up waits for the journal's look.
        yield* TestClock.adjust("1999 millis");
        yield* idle;
        expect(triggers(manager.id)).toEqual([]);
        yield* TestClock.adjust("1 millis");
        yield* idle;
        yield* TestClock.adjust("250 millis");
        yield* idle;
        expect(triggers(manager.id)).toHaveLength(1);
        expect(triggers(manager.id)[0]).toContain(
          "Next:\n- Email the customer after the last retry",
        );
      }),
    );
  });

  test("the watcher writes nothing: the wake goes, saying why", async () => {
    const { task, manager } = planned();
    engine.wakeManagers(T0);
    await engine.writeJournals();
    ran(task.id, said("looked around"), read("/w/a.ts"));
    const calls = fakeBrain(() => WATCHER);

    await engine.desk.run(engine.desk.close(task.id));
    expect(engine.wakeManagers(T0)).toEqual([]);
    await engine.writeJournals();
    expect(calls).toHaveLength(0);
    expect(engine.wakeManagers(T0 + 1000)).toEqual([manager.id]);
    expect(triggers(manager.id)[0]).toBe(
      `${taskRef(task.id)} done: revise the plan\n\n${taskRef(task.id)} has no write-up: nothing changed.`,
    );
  });

  test("a watcher that never answers holds the wake only so long", async () => {
    const { task, manager } = planned();
    engine.wakeManagers(T0);
    ran(task.id, said("retrying"), bash("git commit -m x"));
    fakeBrain(() => WATCHER);

    await engine.desk.run(engine.desk.close(task.id));
    expect(engine.wakeManagers(T0)).toEqual([]);
    expect(engine.wakeManagers(T0 + 60_000)).toEqual([]);
    expect(engine.wakeManagers(T0 + 121_000)).toEqual([manager.id]);
    expect(triggers(manager.id)[0]).toContain(
      `${taskRef(task.id)} has no write-up: none came from the watcher in 2m.`,
    );
  });

  test("an agent that called done is not waited on", async () => {
    const { task, manager } = planned();
    engine.wakeManagers(T0);
    const ref = ran(task.id, bash("git commit -m x"));
    handleDone(
      store,
      ref,
      { summary: "retry", digest: { did: ["Retries"], next: ["Emails"] } },
      undefined,
      testConfig().get(),
    );
    await engine.desk.run(engine.desk.close(task.id));
    expect(engine.wakeManagers(T0)).toEqual([manager.id]);
    expect(triggers(manager.id)[0]).toContain("Next:\n- Emails");
  });

  test("a session still live is not waited on", () => {
    const { task, manager } = planned();
    engine.wakeManagers(T0);
    ran(task.id, bash("git commit -m x"));
    store.updateTask(task.id, { status: "done" });
    expect(engine.wakeManagers(T0)).toEqual([manager.id]);
    expect(triggers(manager.id)[0]).toContain(
      `${taskRef(task.id)} has no write-up: its session is still running.`,
    );
  });
});

describe("commits since the last write-up", () => {
  const commits = (sessionId: string) =>
    store.getSession(sessionId)!.unwritten_commits;

  function session(taskId: number) {
    const id = `sess-c${taskId}`;
    sessionStarted(store, {
      id,
      taskId,
      kind: SessionKind.tmux,
      cwd: "/w",
      startedBy: "owner",
    });
    const path = join(process.env.RIKER_HOME!, `${id}.jsonl`);
    writeFileSync(path, "");
    const add = (...entries: unknown[]) =>
      writeFileSync(path, readFileSync(path, "utf8") + jsonl(...entries));
    const stop = () =>
      handleHook(
        store,
        "stop",
        { transcript_path: path },
        { taskId, sessionId: id },
      );
    return { ref: { taskId, sessionId: id }, add, stop, path };
  }

  test("each Stop counts the commits since the last, and done starts again", () => {
    const { task } = planned();
    const s = session(task.id);
    s.add(said("work"), bash("git commit -m one"), read("/w/a.ts"));
    s.stop();
    expect(commits(s.ref.sessionId)).toBe(1);
    s.add(bash("git -C /w commit -m two"), bash("git status"));
    s.stop();
    expect(commits(s.ref.sessionId)).toBe(2);

    handleDone(
      store,
      s.ref,
      { summary: "done" },
      undefined,
      testConfig().get(),
    );
    expect(commits(s.ref.sessionId)).toBe(0);
    s.stop();
    expect(commits(s.ref.sessionId)).toBe(0);
    s.add(bash("git commit -m three"));
    s.stop();
    expect(commits(s.ref.sessionId)).toBe(1);
  });

  test("done before any Stop counts from the transcript's end", () => {
    const { task } = planned();
    const s = session(task.id);
    s.add(bash("git commit -m one"));
    handleDone(
      store,
      s.ref,
      { summary: "done" },
      undefined,
      testConfig().get(),
    );
    s.stop();
    expect(commits(s.ref.sessionId)).toBe(0);
    s.add(bash("git commit -m two"));
    s.stop();
    expect(commits(s.ref.sessionId)).toBe(1);
  });

  test("a write-up past what was counted starts the count again", () => {
    const { task } = planned();
    const s = session(task.id);
    s.add(bash("git commit -m one"));
    s.stop();
    expect(commits(s.ref.sessionId)).toBe(1);
    s.add(bash("git commit -m two"));
    store.addDigest({
      task_id: task.id,
      session_id: s.ref.sessionId,
      by: DigestBy.watcher,
      outcome: DigestOutcome.stopped,
      goals: "",
      did: "two commits",
      decisions: "",
      learned: "",
      next: "",
      blocked: "",
      questions: "",
      links: "{}",
      knowledge: "[]",
      covers_to: readFileSync(s.path).length,
    });
    s.add(bash("git commit -m three"));
    s.stop();
    expect(commits(s.ref.sessionId)).toBe(1);
  });
});
