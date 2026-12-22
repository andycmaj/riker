import { Effect } from "effect";
import { beforeEach, describe, expect, test } from "bun:test";
import { AgentPool, codingLaunch, hookSettings } from "../src/agents";
import { Drafts } from "../src/outbound";
import type { DraftKind } from "../src/plugins";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ARTIFACT_TOOLS,
  artifactLink,
  endedAsking,
  handleDone,
  handleHook,
  paneSession,
  type HookPayload,
} from "../src/hooks";
import { applyLesson } from "../src/learn";
import {
  brainEnv,
  claudeArgs,
  deniedCalls,
  parseStreamLine,
  type StreamAcc,
} from "../src/brain";
import { EdgeKind } from "../src/edges";
import { type Store, taskRef } from "../src/store";
import {
  AgentState,
  Kind,
  SessionKind,
  TaskStatus,
  TurnRole,
} from "../src/types";
import { fakeBrain, freshHome, withLimit, config } from "./support/helpers";
import { advanceClock, frozenClock } from "./support/clock";
import { testSeams } from "./support/seams";

let store: Store;

const NOW = frozenClock();

// A plugin's kind of draft, as core sees one: built from the last message,
// where it goes read from that message.
const reply: DraftKind = {
  type: "test_reply",
  build: (message, answer) => ({
    type: "test_reply",
    to: message.author_name,
    text: answer.text,
  }),
  describe: (a) => `reply to ${String(a.to)}`,
  text: (a) => String(a.text),
  withText: (a, text) => ({ ...a, text }),
  send: async () => "sent",
};
const drafts = new Drafts([reply]);

let seq = 0;
function slackTask(): number {
  seq++;
  const t = store.createTask({
    title: "Seat count",
    kind: Kind.reply,
    channel: "slack",
    threadKey: "slack:C1:111.1",
  });
  const m = store.insertMessage({
    channel: "slack",
    externalId: `slack:C1:111.${seq}`,
    threadKey: "slack:C1:111.1",
    author: "U9",
    authorName: "Ruth",
    title: "#renewals",
    body: "How many seats do we need?",
    receivedAt: NOW.toISOString(),
    meta: { channel: "C1", ts: "111.1" },
  })!;
  store.fileMessage(m.id, "reply", "question", t.id);
  store.addTurn({
    taskId: t.id,
    role: TurnRole.incoming,
    author: "Ruth",
    body: m.body,
    messageId: m.id,
  });
  return t.id;
}

describe("general agent turns", () => {
  beforeEach(() => {
    store = freshHome();
  });

  test("a turn answers in three sections and sets up the reply on the thread it came from", async () => {
    const taskId = slackTask();
    const calls = fakeBrain(() => ({
      about: "Ruth wants the seat count.",
      did: "**42 seats** per the licence export.",
      next: "The reply to Ruth is below.",
      state: "ready",
      action: { kind: "reply", text: "42 seats." },
    }));
    const pool = new AgentPool({
      store,
      seams: testSeams(),
      config: withLimit(4),
      drafts,
    });
    await Effect.runPromise(pool.request(taskId, "test", "owner"));
    const turn = store.turnsForTask(taskId).at(-1)!;
    expect(turn.role).toBe(TurnRole.agent);
    expect(turn.did).toContain("42 seats");
    const pending = store.pendingAction(taskId)!;
    expect(pending.action).toEqual({
      type: "test_reply",
      to: "Ruth",
      text: "42 seats.",
    });
    expect(store.getTask(taskId)!.agent_state).toBe(AgentState.ready);
    // read-only tools, denied without asking
    expect(calls[0].allow).toContain("Bash(gh pr view:*)");
    expect(calls[0].allow).not.toContain("Bash");
  });

  test("the next turn resumes the same session; a newer draft retires the older one", async () => {
    const taskId = slackTask();
    let n = 0;
    const calls = fakeBrain(() => ({
      about: "a",
      did: "b",
      next: "c",
      state: "ready",
      action: { kind: "reply", text: `draft ${++n}` },
    }));
    const pool = new AgentPool({
      store,
      seams: testSeams(),
      config: withLimit(4),
      drafts,
    });
    await Effect.runPromise(pool.request(taskId, "first", "owner"));
    await Effect.runPromise(pool.request(taskId, "second", "owner"));
    expect(calls[1].resume).toBe(calls[0].sessionId);
    const turns = store
      .turnsForTask(taskId)
      .filter((t) => t.role === TurnRole.agent);
    expect(turns.map((t) => t.action_state)).toEqual(["retired", "pending"]);
  });

  test("an asking agent is waiting on you, with what it asked", async () => {
    const taskId = slackTask();
    fakeBrain(() => ({
      about: "a",
      did: "b",
      next: "Which licence tier?",
      state: "asking",
    }));
    await Effect.runPromise(
      new AgentPool({
        store,
        seams: testSeams(),
        config: withLimit(4),
      }).request(taskId, "x", "owner"),
    );
    const task = store.getTask(taskId)!;
    expect(task.agent_state).toBe(AgentState.waiting);
    expect(task.agent_says).toBe("Which licence tier?");
  });

  test("riker-started turns queue past Agents at once; owner-started ones never wait", async () => {
    const ids = [slackTask(), slackTask(), slackTask()];
    fakeBrain(() => ({ about: "a", did: "b", next: "c", state: "done" }));
    const pool = new AgentPool({
      store,
      seams: testSeams(),
      config: withLimit(1),
    });
    const first = Effect.runPromise(pool.request(ids[0], "x", "riker"));
    expect(await Effect.runPromise(pool.request(ids[1], "x", "riker"))).toBe(
      false,
    );
    expect(store.getTask(ids[1])!.agent_state).toBe(AgentState.queued);
    expect(await Effect.runPromise(pool.request(ids[2], "x", "owner"))).toBe(
      true,
    );
    await first;
  });
});

describe("coding agent", () => {
  beforeEach(() => {
    store = freshHome();
  });

  test("launch carries hooks, the brief and the task's env", () => {
    const t = store.createTask({
      title: "Fix export",
      kind: Kind.coding,
      channel: "owner",
    });
    const launch = codingLaunch(store, config(), t);
    expect(launch.argv[0]).toBe("claude");
    expect(launch.argv).toContain("--settings");
    expect(launch.env.RIKER_TASK_ID).toBe(String(t.id));
    const brief =
      launch.argv[launch.argv.indexOf("--append-system-prompt-file") + 1]!;
    expect(readFileSync(brief, "utf8")).toContain(
      `## The task\n${taskRef(t.id)}: Fix export`,
    );
    const hooks = hookSettings().hooks as Record<string, unknown>;
    expect(Object.keys(hooks)).toEqual([
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "Notification",
      "Stop",
      "SessionStart",
      "SessionEnd",
    ]);
  });

  // tmux takes a command of about 16KB at most (a review's brief is often
  // more), so the brief and a long note go in files.
  test("a brief or note of any size leaves the command line short", () => {
    const t = store.createTask({
      title: "Review #12",
      kind: Kind.coding,
      channel: "github",
      summary: "+ a changed line\n".repeat(10000),
    });
    const note = "look at the parser first ".repeat(400);
    const launch = codingLaunch(store, config(), t, { note });
    expect(launch.argv.join(" ").length).toBeLessThan(4000);
    const brief =
      launch.argv[launch.argv.indexOf("--append-system-prompt-file") + 1]!;
    expect(readFileSync(brief, "utf8")).toContain(
      "+ a changed line\n".repeat(10000),
    );
    // Only the owner reads them: the brief carries the task's private context.
    expect(statSync(brief).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(brief)).mode & 0o777).toBe(0o700);
    const first = launch.argv.at(-1)!;
    const file = /read (\S+) first/.exec(first)?.[1];
    expect(file && readFileSync(file, "utf8")).toBe(note);
    expect(first.startsWith(`Work ${taskRef(t.id)}: Review #12.`)).toBe(true);

    // A short note is typed as it is; a resume says only the note.
    const short = codingLaunch(store, config(), t, { note: "parser first" });
    expect(short.argv.at(-1)).toContain("Note from the owner: parser first");
    const resumed = codingLaunch(store, config(), t, { resume: "s-1", note });
    expect(resumed.argv.at(-1)).toMatch(
      /^The owner left you a note too long to type here: read \S+ first\.$/,
    );
  });

  test("hooks move the agent through its states; done writes it up", () => {
    const t = store.createTask({
      title: "Fix export",
      kind: Kind.coding,
      channel: "owner",
    });
    store.createSession({
      id: "s1",
      taskId: t.id,
      kind: SessionKind.tmux,
      cwd: "/tmp",
      startedBy: "riker",
    });
    const env = { taskId: t.id, sessionId: "s1" };
    handleHook(store, "prompt", {}, env);
    expect(store.getTask(t.id)!.agent_state).toBe(AgentState.working);
    handleHook(
      store,
      "tool",
      { tool_name: "Edit", tool_input: { file_path: "src/export.ts" } },
      env,
    );
    expect(store.getSession("s1")!.last_tool).toBe("Edit src/export.ts");
    handleHook(store, "stop", {}, env);
    expect(store.getTask(t.id)!.agent_state).toBe(AgentState.idle);
    handleHook(store, "prompt", {}, env);
    handleHook(
      store,
      "stop",
      { last_assistant_message: "Tests pass.\n\nShall I merge it into main?" },
      env,
    );
    expect(store.getTask(t.id)!.agent_state).toBe(AgentState.waiting);
    expect(store.getTask(t.id)!.agent_says).toBe("Shall I merge it into main?");
    handleDone(store, env, {
      summary: "Export keeps transfers; 14 tests green",
    });
    const task = store.getTask(t.id)!;
    expect(task.agent_state).toBe(AgentState.ready);
    // nobody asked from outside, Riker started it: done, and unread until read
    expect(task.status).toBe(TaskStatus.done);
    expect(task.unread_result).toBe(1);
    handleHook(store, "end", {}, env);
    expect(store.getTask(t.id)!.agent_state).toBe(AgentState.ready);
  });
});

describe("turn signals", () => {
  beforeEach(() => {
    store = freshHome();
  });

  function live() {
    const t = store.createTask({
      title: "x",
      kind: Kind.coding,
      channel: "owner",
    });
    store.createSession({
      id: "s1",
      taskId: t.id,
      kind: SessionKind.tmux,
      cwd: "/tmp",
      startedBy: "riker",
    });
    return { taskId: t.id, sessionId: "s1" };
  }

  test("claude's idle notice changes nothing; a permission prompt waits on you", () => {
    const env = live();
    handleHook(store, "prompt", {}, env);
    handleHook(store, "stop", {}, env);
    handleHook(
      store,
      "notification",
      {
        message: "Claude is waiting for your input",
        notification_type: "idle_prompt",
      },
      env,
    );
    expect(store.getTask(env.taskId)!.agent_state).toBe(AgentState.idle);
    handleHook(
      store,
      "notification",
      { message: "Claude is waiting for your input" },
      env,
    );
    expect(store.getTask(env.taskId)!.agent_state).toBe(AgentState.idle);
    handleHook(
      store,
      "notification",
      { message: "Claude needs your permission to use Bash" },
      env,
    );
    expect(store.getTask(env.taskId)!.agent_state).toBe(AgentState.waiting);
  });

  test("the question is read from the transcript when the payload has none", () => {
    const env = live();
    const path = join(process.env.RIKER_HOME!, "t.jsonl");
    writeFileSync(
      path,
      [
        JSON.stringify({ type: "user", message: { content: "go" } }),
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "text", text: "Which branch, **main** or dev?**" },
            ],
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "tool_use", name: "x" }] },
        }),
      ].join("\n"),
    );
    handleHook(store, "stop", { transcript_path: path }, env);
    expect(store.getTask(env.taskId)!.agent_state).toBe(AgentState.waiting);
  });

  test("only a last line that asks is a question", () => {
    expect(endedAsking("Done. All green.")).toBeNull();
    expect(endedAsking("Want me to push?\n")).toBe("Want me to push?");
    expect(endedAsking(null)).toBeNull();
  });

  test("a session end says why", () => {
    const env = live();
    handleHook(store, "end", { reason: "prompt_input_exit" }, env);
    expect(store.getTask(env.taskId)!.agent_state).toBe(AgentState.stopped);
    expect(store.getSession("s1")!.end_reason).toBe("claude exited");
  });
});

// The hooks claude 2.1.322 fires in a pane Riker launched as session s1,
// whose env keeps s1: /clear ends s1 with reason "clear" and starts s2;
// /resume ends with reason "resume" and starts the one it picked; /compact
// starts the same session again and ends nothing.
describe("/clear, /resume and /compact in a live pane", () => {
  beforeEach(() => {
    store = freshHome();
  });

  function launched(): number {
    const t = store.createTask({
      title: "x",
      kind: Kind.coding,
      channel: "owner",
    });
    store.createSession({
      id: "s1",
      taskId: t.id,
      kind: SessionKind.tmux,
      cwd: "/src/x",
      startedBy: "owner",
      tmuxWindow: "@3",
    });
    return t.id;
  }

  // As `riker-tools hook` routes one: env names s1, the payload the
  // session claude is on.
  function fire(taskId: number, event: string, payload: HookPayload): void {
    const sessionId = paneSession(store, taskId, "s1", payload.session_id);
    handleHook(store, event, payload, { taskId, sessionId });
  }

  const live = (taskId: number) => {
    const latest = store.latestSession(taskId);
    return latest && !latest.ended_at ? latest.id : null;
  };

  test("/clear keeps the agent live and follows the new conversation", () => {
    const taskId = launched();
    fire(taskId, "prompt", { session_id: "s1" });
    fire(taskId, "stop", { session_id: "s1", last_assistant_message: "ok" });
    fire(taskId, "end", { session_id: "s1", reason: "clear" });
    expect(live(taskId)).toBe("s1");
    expect(store.getTask(taskId)!.agent_state).toBe(AgentState.idle);

    fire(taskId, "start", {
      session_id: "s2",
      source: "clear",
      transcript_path: "/c/s2.jsonl",
    });
    expect(live(taskId)).toBe("s2");
    expect(store.getSession("s2")).toMatchObject({
      tmux_window: "@3",
      cwd: "/src/x",
      started_by: "owner",
      state: AgentState.idle,
      transcript_path: "/c/s2.jsonl",
    });
    expect(store.getSession("s1")!.end_reason).toBe(
      "claude moved to another conversation",
    );
    expect(store.getTask(taskId)!.agent_state).toBe(AgentState.idle);

    fire(taskId, "prompt", { session_id: "s2" });
    expect(store.getSession("s2")!.state).toBe(AgentState.working);
    expect(store.getSession("s1")!.state).toBe(AgentState.stopped);
    expect(store.getTask(taskId)!.agent_state).toBe(AgentState.working);

    // Tools the agent runs (done, feedback) carry no payload: env's s1.
    expect(paneSession(store, taskId, "s1")).toBe("s2");

    fire(taskId, "end", { session_id: "s2", reason: "prompt_input_exit" });
    expect(live(taskId)).toBeNull();
    expect(store.getTask(taskId)!.agent_state).toBe(AgentState.stopped);
  });

  test("/resume back to an earlier conversation picks that one up again", () => {
    const taskId = launched();
    fire(taskId, "end", { session_id: "s1", reason: "clear" });
    fire(taskId, "start", { session_id: "s2", source: "clear" });
    advanceClock(60_000);
    fire(taskId, "end", { session_id: "s2", reason: "resume" });
    expect(live(taskId)).toBe("s2");
    fire(taskId, "start", { session_id: "s1", source: "resume" });
    expect(live(taskId)).toBe("s1");
    expect(store.getSession("s1")!.end_reason).toBeNull();
    expect(store.getSession("s2")!.ended_at).not.toBeNull();
    fire(taskId, "prompt", { session_id: "s1" });
    expect(store.getSession("s1")!.state).toBe(AgentState.working);
  });

  test("/compact starts the same session again and changes nothing", () => {
    const taskId = launched();
    fire(taskId, "prompt", { session_id: "s1" });
    fire(taskId, "start", { session_id: "s1", source: "compact" });
    expect(live(taskId)).toBe("s1");
    expect(store.sessionsForTask(taskId)).toHaveLength(1);
    expect(store.getTask(taskId)!.agent_state).toBe(AgentState.working);
  });

  test("an agent that said done stays ready through /clear", () => {
    const taskId = launched();
    handleDone(store, { taskId, sessionId: "s1" }, { summary: "Fixed" });
    fire(taskId, "end", { session_id: "s1", reason: "clear" });
    fire(taskId, "start", { session_id: "s2", source: "clear" });
    expect(live(taskId)).toBe("s2");
    expect(store.getTask(taskId)!.agent_state).toBe(AgentState.ready);
    expect(store.getSession("s1")!.state).toBe(AgentState.ready);
  });

  test("a session another task holds is never taken over", () => {
    const taskId = launched();
    const other = store.createTask({
      title: "y",
      kind: Kind.coding,
      channel: "owner",
    });
    store.createSession({
      id: "s9",
      taskId: other.id,
      kind: SessionKind.tmux,
      cwd: "/src/y",
      startedBy: "owner",
    });
    fire(taskId, "start", { session_id: "s9", source: "resume" });
    expect(live(taskId)).toBe("s1");
    expect(store.getSession("s9")!.task_id).toBe(other.id);
  });

  test("a late end from a pane killed earlier never ends the live session", () => {
    const taskId = launched();
    fire(taskId, "start", { session_id: "s2", source: "clear" });
    fire(taskId, "end", { session_id: "s1", reason: "other" });
    expect(live(taskId)).toBe("s2");
    expect(store.getSession("s1")!.end_reason).toBe("its window closed");
  });

  test("a pane killed after /clear ends the conversation it was on", () => {
    const taskId = launched();
    fire(taskId, "start", { session_id: "s2", source: "clear" });
    fire(taskId, "end", { session_id: "s2", reason: "other" });
    expect(live(taskId)).toBeNull();
    expect(store.getSession("s2")!.end_reason).toBe("its window closed");
  });
});

describe("artifact links", () => {
  beforeEach(() => {
    store = freshHome();
  });

  const linked = (taskId: number) =>
    store.linksForTask(taskId).map((l) => [l.title, l.url]);

  test("the hook fires only for calls that make an artifact", () => {
    const fires = (tool: string) => new RegExp(ARTIFACT_TOOLS).test(tool);
    expect(fires("Artifact")).toBe(true);
    expect(fires("mcp__claude_ai_Claude_Docs__batch")).toBe(true);
    expect(fires("mcp__claude_ai_Claude_Docs__read")).toBe(false);
    expect(fires("Bash")).toBe(false);
  });

  test("a published artifact or a new doc is linked to the task once", () => {
    const t = store.createTask({
      title: "Write up",
      kind: Kind.coding,
      channel: "owner",
    });
    const env = { taskId: t.id, sessionId: "s1" };
    const publish = {
      tool_name: "Artifact",
      tool_input: { file_path: "/tmp/scratch/release-notes.html", icon: "doc" },
      tool_response:
        "Published https://claude.ai/code/artifact/0b7c-41aa. This session now watches it.",
    };
    handleHook(store, "made", publish, env);
    expect(linked(t.id)).toEqual([
      ["release-notes", "https://claude.ai/code/artifact/0b7c-41aa"],
    ]);

    // A republish leaves a title someone set alone.
    store.addEdge(
      t.id,
      EdgeKind.refs,
      "https://claude.ai/code/artifact/0b7c-41aa",
      "you",
      "Release notes",
    );
    handleHook(store, "made", publish, env);
    expect(linked(t.id)).toEqual([
      ["Release notes", "https://claude.ai/code/artifact/0b7c-41aa"],
    ]);

    handleHook(
      store,
      "made",
      {
        tool_name: "mcp__claude_ai_Claude_Docs__batch",
        tool_input: {
          container: { kind: "project", create: { name: "Q3 plan" } },
          batch: [],
        },
        tool_response: [
          {
            type: "text",
            text: '{"ok":true,"link":"https://claude.ai/artifact/9f3e"}',
          },
        ],
      },
      env,
    );
    expect(linked(t.id).at(-1)).toEqual([
      "Q3 plan",
      "https://claude.ai/artifact/9f3e",
    ]);
  });

  test("reads, listings and asset uploads link nothing", () => {
    const listing =
      "https://claude.ai/code/artifact/aaa https://claude.ai/code/artifact/bbb";
    for (const tool_input of [
      { action: "list" },
      { action: "read", url: "https://claude.ai/code/artifact/aaa" },
      {
        url: "https://claude.ai/code/artifact/aaa",
        file_path: "a.png",
        asset: true,
      },
    ]) {
      expect(
        artifactLink({
          tool_name: "Artifact",
          tool_input,
          tool_response: listing,
        }),
      ).toBeNull();
    }
    expect(
      artifactLink({
        tool_name: "Artifact",
        tool_input: {},
        tool_response: "Publish refused",
      }),
    ).toBeNull();
  });

  test("an update names its artifact in the input", () => {
    expect(
      artifactLink({
        tool_name: "Artifact",
        tool_input: {
          url: "https://claude.ai/code/artifact/ccc",
          file_path: "x.html",
          title: "Dash",
        },
        tool_response: "copied from https://claude.ai/code/artifact/ddd",
      }),
    ).toEqual({ url: "https://claude.ai/code/artifact/ccc", title: "Dash" });
  });
});

describe("brain stream", () => {
  test("tool calls become one-line steps; the result is kept", () => {
    const steps: string[] = [];
    const acc = {
      text: "",
      result: null as never,
      sessionId: null as string | null,
    };
    parseStreamLine(
      JSON.stringify({
        type: "assistant",
        session_id: "s",
        message: {
          content: [
            {
              type: "tool_use",
              name: "WebSearch",
              input: { query: "same-day pay" },
            },
          ],
        },
      }),
      (s) => steps.push(s),
      acc,
    );
    parseStreamLine(
      JSON.stringify({
        type: "result",
        result: "ok",
        structured_output: { a: 1 },
      }),
      undefined,
      acc,
    );
    expect(steps).toEqual(["WebSearch same-day pay"]);
    expect(acc.sessionId).toBe("s");
  });

  test("the context is the last top-level request's tokens, not the turn's sum", () => {
    const acc: StreamAcc = { text: "", result: null, sessionId: null };
    const request = (
      read: number,
      write: number,
      parent: string | null = null,
    ) =>
      parseStreamLine(
        JSON.stringify({
          type: "assistant",
          parent_tool_use_id: parent,
          message: {
            content: [],
            usage: {
              input_tokens: 3,
              cache_read_input_tokens: read,
              cache_creation_input_tokens: write,
              output_tokens: 500,
            },
          },
        }),
        undefined,
        acc,
      );
    request(40_000, 2_000);
    request(42_000, 1_000);
    request(5, 5, "sub");
    expect(acc.context).toBe(43_003);
  });

  test("a tool call is paired with its result for onTool", () => {
    const seen: unknown[] = [];
    const acc = { text: "", result: null, sessionId: null };
    const onTool = (call: unknown) => seen.push(call);
    parseStreamLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "mcp__x__batch",
              input: { a: 1 },
            },
          ],
        },
      }),
      undefined,
      acc,
      onTool,
    );
    parseStreamLine(
      JSON.stringify({ type: "user", message: { content: "plain text" } }),
      undefined,
      acc,
      onTool,
    );
    parseStreamLine(
      JSON.stringify({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "t1", content: "done" },
          ],
        },
      }),
      undefined,
      acc,
      onTool,
    );
    expect(seen).toEqual([
      { name: "mcp__x__batch", input: { a: 1 }, response: "done" },
    ]);
  });

  test("a denied connector call keeps only the start of its input", () => {
    const [call] = deniedCalls({
      type: "result",
      permission_denials: [
        {
          tool_name: "mcp__claude_ai_Claude_Docs__batch",
          tool_input: { body: "x".repeat(5000) },
        },
      ],
    });
    expect(call!.startsWith("mcp__claude_ai_Claude_Docs__batch {")).toBe(true);
    expect(call!.length).toBeLessThan(250);
  });

  test("a denial names the whole command dontAsk turned away", () => {
    expect(
      deniedCalls({
        type: "result",
        permission_denials: [
          {
            tool_name: "Bash",
            tool_input: { command: "cd /r && gh pr view 1", description: "d" },
          },
          { tool_name: "mcp__x__read", tool_input: { id: "1" } },
        ],
      }),
    ).toEqual(["Bash cd /r && gh pr view 1", 'mcp__x__read {"id":"1"}']);
    expect(deniedCalls({ type: "result" })).toEqual([]);
  });

  test("no tools means none; allow rules deny the rest", () => {
    const args = claudeArgs({ prompt: "x", allow: ["Read"] });
    expect(args).toContain("--permission-mode");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).not.toContain("--plugin-dir");
  });

  test("plugins load by folder, with their hooks off", () => {
    const args = claudeArgs({ prompt: "x", pluginDirs: ["/p/a", "/p/b"] });
    expect(args.filter((a, i) => args[i - 1] === "--plugin-dir")).toEqual([
      "/p/a",
      "/p/b",
    ]);
    expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toEqual({
      disableAllHooks: true,
    });
  });
});

describe("learning", () => {
  test("a new lesson waits under Watching; a repeat at strength 4 moves into its section, keeping evidence", () => {
    const base = "# LEARNED\n\n## What you care about\n\n## Watching\n";
    const first = applyLesson(
      base,
      {
        skip: false,
        section: "What you care about",
        text: "Vendor disputes are yours",
        strength: 2,
      },
      "c1",
      "2026-11-05",
    );
    expect(first.text).toContain(
      "## Watching\n- Vendor disputes are yours [s:2 | ev: c1 | seen: 2026-11-05]",
    );
    const second = applyLesson(
      first.text,
      {
        skip: false,
        section: "What you care about",
        text: "Vendor disputes are yours",
        strength: 4,
        replaces: first.line,
      },
      "c7",
      "2026-11-06",
    );
    expect(second.text).toContain(
      "## What you care about\n- Vendor disputes are yours [s:4 | ev: c1,c7 | seen: 2026-11-06]",
    );
    expect(second.text.match(/Vendor disputes/g)).toHaveLength(1);
  });
});

describe("ingest", () => {});

describe("claude.ai connectors", () => {
  test("a call with no MCP rule loads no MCP server", () => {
    expect(claudeArgs({ prompt: "x" })).toContain("--strict-mcp-config");
    expect(claudeArgs({ prompt: "x", allow: ["Read"] })).toContain(
      "--strict-mcp-config",
    );
    expect(
      claudeArgs({
        prompt: "x",
        allow: ["Read", "mcp__claude_ai_Slack__slack_read_thread"],
      }),
    ).not.toContain("--strict-mcp-config");
  });
});

describe("brainEnv", () => {
  test("waits for connectors only when an MCP tool is allowed", () => {
    expect(brainEnv({ prompt: "x", allow: ["Read"] })).toEqual({});
    expect(
      brainEnv({
        prompt: "x",
        allow: ["Read", "mcp__claude_ai_Slack__slack_read_thread"],
      }),
    ).toEqual({ MCP_CONNECTION_NONBLOCKING: "false" });
    expect(
      brainEnv({
        prompt: "x",
        allow: ["mcp__a__b"],
        env: { MCP_CONNECTION_NONBLOCKING: "true" },
      }),
    ).toEqual({ MCP_CONNECTION_NONBLOCKING: "true" });
  });
});
