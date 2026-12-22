import { beforeEach, expect, test } from "bun:test";
import { BrainStopped, type Thought } from "@riker/core/brain";
import { GENERAL_ALLOW, TURN_SCHEMA } from "@riker/core/agents";
import type { Store } from "@riker/core/store";
import { freshHome } from "@riker/core/test/support/helpers";
import {
  APPROVALS_NOTE,
  codexRuntime,
  FORMAT_ASK,
} from "@riker/harness-codex/runtime";
import { FakeAppServer, type FakeContext } from "./support/fake-server";

const THREAD = "01a2541c-0a76-7882-98a1-f030c0772bce";
const TURN = "01a2541c-0cd4-7631-8097-41f63764fe9e";

const usage = (input: number, cached: number, output: number) => ({
  totalTokens: input + output,
  inputTokens: input,
  cachedInputTokens: cached,
  cacheWriteInputTokens: 0,
  outputTokens: output,
  reasoningOutputTokens: 0,
});

function message(text: string, phase = "final_answer") {
  return { type: "agentMessage", id: `m-${text.length}`, text, phase };
}

// A thread/start, thread/resume and turn/start that play `turn` and then
// complete the turn with what it returns. The first turn is TURN, the next
// ones TURN-2 and on.
function server(
  turn: (
    ctx: FakeContext,
    n: number,
  ) => Promise<{
    status?: string;
    items?: unknown[];
    error?: unknown;
  } | void>,
): FakeAppServer {
  const thread = () => ({ thread: { id: THREAD }, model: "gpt-test" });
  let turns = 0;
  return new FakeAppServer()
    .on("thread/start", thread)
    .on("thread/resume", (_p, ctx) => {
      ctx.notify("thread/tokenUsage/updated", {
        threadId: THREAD,
        turnId: "earlier",
        tokenUsage: { total: usage(1000, 400, 50), last: usage(500, 400, 10) },
      });
      return thread();
    })
    .on("turn/start", (_p, ctx) => {
      const n = ++turns;
      const id = n === 1 ? TURN : `${TURN}-${n}`;
      ctx.notify("turn/started", {
        threadId: THREAD,
        turn: { id, status: "inProgress", items: [], error: null },
      });
      void (async () => {
        const end = (await turn(ctx, n)) ?? {};
        ctx.notify("turn/completed", {
          threadId: THREAD,
          turn: {
            id,
            status: end.status ?? "completed",
            durationMs: 100,
            error: end.error ?? null,
            items: end.items ?? [],
          },
        });
      })();
      return {
        turn: { id, status: "inProgress", items: [], error: null },
      };
    });
}

function thought(fake: FakeAppServer, over: Partial<Thought> = {}) {
  const steps: string[] = [];
  const run = codexRuntime({ transport: () => fake });
  return {
    steps,
    run: () =>
      run(
        {
          prompt: "What is 2+2?",
          system: "Answer as three short sections.",
          schema: TURN_SCHEMA,
          cwd: "/home/w",
          allow: [...GENERAL_ALLOW],
          model: "gpt-test",
          onStep: (s) => steps.push(s),
          ...over,
        },
        store,
      ),
  };
}

let store: Store;

beforeEach(() => {
  store = freshHome();
});

test("a new thread gets the instructions; the work turn the prompt, the answer turn the strict schema", async () => {
  const answer = {
    about: "sum",
    did: "4",
    next: "nothing",
    state: "done",
    action: null,
  };
  const fake = server(async (_ctx, n) => ({
    items: [message(n === 1 ? "It is 4." : JSON.stringify(answer))],
  }));
  const result = await thought(fake).run();
  expect(fake.methods()).toEqual([
    "initialize",
    "initialized",
    "thread/start",
    "turn/start",
    "turn/start",
  ]);
  expect(fake.paramsOf("thread/start")[0]).toMatchObject({
    cwd: "/home/w",
    approvalPolicy: "untrusted",
    developerInstructions: `Answer as three short sections.\n\n${APPROVALS_NOTE}`,
  });
  const [work, ask] = fake.paramsOf("turn/start") as {
    input: { type: string; text: string; text_elements: unknown[] }[];
    outputSchema?: { additionalProperties: boolean };
    sandboxPolicy: unknown;
  }[];
  expect(work!.input).toEqual([
    { type: "text", text: "What is 2+2?", text_elements: [] },
  ]);
  expect(work!.outputSchema).toBeUndefined();
  expect(work!.sandboxPolicy).toMatchObject({
    type: "workspaceWrite",
    excludeSlashTmp: true,
    excludeTmpdirEnvVar: true,
  });
  expect(ask!.input[0]!.text).toBe(FORMAT_ASK);
  expect(ask!.outputSchema!.additionalProperties).toBe(false);
  expect(result).toMatchObject({
    structured: { about: "sum", did: "4", next: "nothing", state: "done" },
    sessionId: THREAD,
    isError: false,
    denied: [],
  });
  expect(result.structured).not.toHaveProperty("action");
  expect(result.durationMs).toBe(200);
});

test("a thought with no tools answers in the schema in one turn", async () => {
  const fake = server(async () => ({ items: [message('{"about":"x"}')] }));
  const result = await thought(fake, { allow: [] }).run();
  expect(fake.methods().filter((m) => m === "turn/start")).toHaveLength(1);
  expect(
    (fake.paramsOf("turn/start")[0] as { outputSchema?: unknown }).outputSchema,
  ).toBeDefined();
  expect(result.structured).toEqual({ about: "x" });
});

test("an answer turn that does not parse leaves the work turn's words", async () => {
  const fake = server(async (_ctx, n) => ({
    items: [message(n === 1 ? "Four, from the file." : "not json")],
  }));
  expect(await thought(fake).run()).toMatchObject({
    text: "Four, from the file.",
    structured: null,
  });
});

test("a resume names the thread and sends no instructions", async () => {
  const fake = server(async () => ({ items: [message("{}")] }));
  await thought(fake, { resume: THREAD }).run();
  expect(fake.paramsOf("thread/resume")[0]).toMatchObject({
    threadId: THREAD,
    excludeTurns: true,
  });
  expect(fake.paramsOf("thread/resume")[0]).not.toHaveProperty(
    "developerInstructions",
  );
});

test("an answer that does not parse is the plain text", async () => {
  const fake = server(async () => ({ items: [message("Four.")] }));
  const result = await thought(fake, { allow: [] }).run();
  expect(result).toMatchObject({ text: "Four.", structured: null });
});

test("the final answer wins over commentary", async () => {
  const fake = server(async () => ({
    items: [message("Let me look.", "commentary"), message("Four.")],
  }));
  expect((await thought(fake, { allow: [] }).run()).text).toBe("Four.");
});

test("items become steps as they start", async () => {
  const fake = server(async (ctx, n) => {
    if (n > 1) {
      return { items: [message("{}")] };
    }
    ctx.notify("item/started", {
      threadId: THREAD,
      turnId: TURN,
      item: {
        type: "commandExecution",
        id: "c1",
        command: "/bin/zsh -lc 'gh pr view 12'",
        status: "inProgress",
        exitCode: null,
        commandActions: [],
      },
    });
    ctx.notify("item/started", {
      threadId: THREAD,
      turnId: TURN,
      item: { type: "webSearch", id: "w1", query: "codex app-server" },
    });
    ctx.notify("item/started", {
      threadId: THREAD,
      turnId: TURN,
      item: { type: "reasoning", id: "r1" },
    });
    return { items: [message("{}")] };
  });
  const t = thought(fake);
  await t.run();
  expect(t.steps).toEqual(["Bash gh pr view 12", "WebSearch codex app-server"]);
});

test("approvals follow the allow rules, and declines come back as denials", async () => {
  const answers: unknown[] = [];
  const fake = server(async (ctx, n) => {
    if (n > 1) {
      return { items: [message("{}")] };
    }
    for (const command of ["/bin/zsh -lc ls", "/bin/zsh -lc 'rm -rf x'"]) {
      const reply = await ctx.ask("item/commandExecution/requestApproval", {
        threadId: THREAD,
        turnId: TURN,
        itemId: command,
        command,
        commandActions: [],
      });
      answers.push(reply.result);
    }
    ctx.notify("item/started", {
      threadId: THREAD,
      turnId: TURN,
      item: {
        type: "fileChange",
        id: "f1",
        status: "inProgress",
        changes: [{ path: "/etc/hosts", kind: { type: "update" } }],
      },
    });
    const file = await ctx.ask("item/fileChange/requestApproval", {
      threadId: THREAD,
      turnId: TURN,
      itemId: "f1",
    });
    answers.push(file.result);
    return { items: [message("{}")] };
  });
  const result = await thought(fake).run();
  expect(answers).toEqual([
    { decision: "accept" },
    { decision: "decline" },
    { decision: "decline" },
  ]);
  expect(result.denied).toEqual(["Bash rm -rf x", "Write /etc/hosts"]);
});

test("nothing asks the owner: questions and elicitations are declined", async () => {
  const answers: unknown[] = [];
  const fake = server(async (ctx, n) => {
    if (n > 1) {
      return { items: [message("{}")] };
    }
    answers.push(
      (await ctx.ask("item/tool/requestUserInput", { questions: [] })).result,
      (await ctx.ask("mcpServer/elicitation/request", {})).result,
      (await ctx.ask("item/tool/call", { tool: "x" })).result,
    );
    return { items: [message("{}")] };
  });
  await thought(fake).run();
  expect(answers).toEqual([
    { answers: {} },
    { action: "decline", content: null, _meta: null },
    {
      contentItems: [
        { type: "inputText", text: "Not run: this turn is over." },
      ],
      success: false,
    },
  ]);
});

test("served tools go on a new thread, and its calls are answered from them", async () => {
  const calls: unknown[] = [];
  const answers: unknown[] = [];
  const served = [
    {
      name: "riker_move",
      description: "Make a move.",
      inputSchema: { type: "object" },
      call: async (args: unknown) => {
        calls.push(args);
        return { ok: calls.length === 1, text: `call ${calls.length}` };
      },
    },
  ];
  const fake = server(async (ctx, n) => {
    if (n > 1) {
      return { items: [message("{}")] };
    }
    const args = { verb: "retitle", args: { title: "Seats" } };
    ctx.notify("item/started", {
      threadId: THREAD,
      turnId: TURN,
      item: {
        type: "dynamicToolCall",
        id: "d1",
        tool: "riker_move",
        arguments: args,
      },
    });
    for (const over of [
      {},
      {},
      { tool: "rm" },
      { threadId: "someone-else's" },
    ]) {
      const reply = await ctx.ask("item/tool/call", {
        threadId: THREAD,
        turnId: TURN,
        callId: "c",
        tool: "riker_move",
        arguments: args,
        ...over,
      });
      answers.push(reply.result);
    }
    return { items: [message("{}")] };
  });
  const t = thought(fake, { served });
  await t.run();
  expect(fake.paramsOf("thread/start")[0]).toMatchObject({
    dynamicTools: [
      {
        type: "function",
        name: "riker_move",
        description: "Make a move.",
        inputSchema: { type: "object" },
      },
    ],
  });
  expect(t.steps).toEqual(["riker_move retitle Seats"]);
  expect(calls).toHaveLength(2);
  const answer = (text: string, success: boolean) => ({
    contentItems: [{ type: "inputText", text }],
    success,
  });
  expect(answers).toEqual([
    answer("call 1", true),
    answer("call 2", false),
    answer("No such tool here: riker_move.", false),
    answer("Not run: this turn is over.", false),
  ]);
});

test("a resumed thread is offered no tools again but its calls are answered", async () => {
  let reply: unknown;
  const fake = server(async (ctx, n) => {
    if (n === 1) {
      const asked = await ctx.ask("item/tool/call", {
        threadId: THREAD,
        turnId: TURN,
        callId: "c",
        tool: "look",
        arguments: {},
      });
      reply = asked.result;
    }
    return { items: [message("{}")] };
  });
  const look = {
    name: "look",
    description: "",
    inputSchema: {},
    call: async () => ({ ok: true, text: "seen" }),
  };
  await thought(fake, { resume: THREAD, served: [look] }).run();
  expect(fake.paramsOf("thread/resume")[0]).not.toHaveProperty("dynamicTools");
  expect(reply).toMatchObject({ success: true });
});

test("usage is what the thread's total grew by during this turn", async () => {
  const fake = server(async (ctx) => {
    for (const [total, last] of [
      [usage(1500, 800, 70), usage(500, 400, 20)],
      [usage(2100, 1300, 90), usage(600, 500, 20)],
    ]) {
      ctx.notify("thread/tokenUsage/updated", {
        threadId: THREAD,
        turnId: TURN,
        tokenUsage: { total, last },
      });
    }
    return { items: [message("{}")] };
  });
  const result = await thought(fake, { resume: THREAD }).run();
  expect(result.usage).toEqual({
    input: 200,
    output: 40,
    cacheRead: 900,
    cacheWrite: 0,
  });
  expect(result.context).toBe(600);
  expect(result.costUsd).toBeUndefined();
});

test("a failed turn is an error with Codex's words", async () => {
  const fake = server(async () => ({
    status: "failed",
    error: { message: "Invalid schema", codexErrorInfo: "other" },
  }));
  expect(await thought(fake).run()).toMatchObject({
    isError: true,
    text: "Invalid schema",
    structured: null,
  });
});

test("Stop interrupts the turn and reads as stopped", async () => {
  const abort = new AbortController();
  let interrupted: unknown;
  const fake = server(
    (ctx) =>
      new Promise((resolve) => {
        fake.on("turn/interrupt", (params) => {
          interrupted = params;
          resolve({ status: "interrupted" });
          return {};
        });
        ctx.notify("item/started", {
          threadId: THREAD,
          turnId: TURN,
          item: { type: "webSearch", id: "w1", query: "slow" },
        });
      }),
  );
  await expect(
    thought(fake, { signal: abort.signal, onStep: () => abort.abort() }).run(),
  ).rejects.toThrow(new BrainStopped());
  expect(interrupted).toEqual({ threadId: THREAD, turnId: TURN });
});

test("Stop before the turn has an id closes the server instead", async () => {
  const abort = new AbortController();
  abort.abort();
  const fake = server(() => new Promise(() => {}));
  await expect(thought(fake, { signal: abort.signal }).run()).rejects.toThrow(
    new BrainStopped(),
  );
  expect(fake.methods()).not.toContain("turn/start");
});

test("the server dying mid-turn fails the call with why", async () => {
  const fake = server(() => {
    queueMicrotask(() => fake.die(137, "killed"));
    return new Promise(() => {});
  });
  await expect(thought(fake).run()).rejects.toThrow("codex exited 137: killed");
});

test("a fork is refused: the runtime does not fork a session", async () => {
  const fake = server(async () => ({}));
  await expect(
    thought(fake, { resume: THREAD, fork: true }).run(),
  ).rejects.toThrow("codex could not start: it does not fork a session");
});
