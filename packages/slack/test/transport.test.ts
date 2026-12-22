import type { Store } from "@riker/core/store";
import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { DEFAULT_CONFIG, mergeConfig } from "@riker/core/config";
import {
  ClaudeMcpTransport,
  discoverSlackTools,
  ownLineWanted,
  PersistentClaude,
  polledToRaw,
  type PolledMessage,
  type ProcLike,
} from "../src/claude-mcp";
import { McpTransport } from "../src/mcp";
import { rawToNewMessage, SlackFailed, SlackUnset } from "../src/shared";
import { slackApi, slackPost, TokenTransport } from "../src/token";
import { slackTransport } from "../src/transport";
import { slackConfig } from "../src/config";
import { fakeBrain, freshHome } from "@riker/core/test/support/helpers";
import { testSeams } from "@riker/core/test/support/seams";

let store: Store;

const TOOLS = [
  "Read",
  "mcp__claude_ai_Claude_Docs__read",
  "mcp__claude_ai_Slack__slack_search_messages",
  "mcp__claude_ai_Slack__slack_read_channel",
  "mcp__claude_ai_Slack__slack_read_thread",
  "mcp__claude_ai_Slack__slack_send_message",
  "mcp__claude_ai_Slack__slack_schedule_message",
  "mcp__claude_ai_Slack__slack_create_canvas",
];

// A fake `claude -p` in stream-json mode: answers each user line with the
// next scripted result, and records what it was asked.
// `rounds` scripts each turn's model steps: the tools each step calls.
function fakeProc(
  answers: unknown[],
  log: { argv: string[][]; asked: string[] },
  rounds: string[][][] = [],
) {
  return (argv: string[]): ProcLike => {
    log.argv.push(argv);
    const pending: string[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    const push = (line: string) => {
      pending.push(line);
      wake?.();
    };
    async function* lines(): AsyncGenerator<string> {
      while (!closed || pending.length) {
        if (!pending.length) {
          await new Promise<void>((r) => (wake = r));
        }
        wake = null;
        while (pending.length) {
          yield pending.shift()!;
        }
      }
    }
    return {
      write(line) {
        const msg = JSON.parse(line) as {
          message: { content: { text: string }[] };
        };
        log.asked.push(msg.message.content[0].text);
        if (log.asked.length === 1 || log.argv.length > 0) {
          push(
            JSON.stringify({ type: "system", subtype: "init", tools: TOOLS }),
          );
        }
        const steps = rounds.shift() ?? [];
        for (const tools of steps) {
          push(
            JSON.stringify({
              type: "assistant",
              message: {
                content: tools.map((name) => ({ type: "tool_use", name })),
              },
            }),
          );
        }
        push(
          JSON.stringify({
            type: "result",
            structured_output: answers.shift() ?? { messages: [] },
            ...(steps.length ? { num_turns: steps.length } : {}),
          }),
        );
      },
      lines: lines(),
      kill() {
        closed = true;
        wake?.();
      },
    };
  };
}

// The claude.ai Slack connector's real tool list.
const CLAUDE_AI_SLACK = [
  "add_list_record",
  "add_reaction",
  "complete_file_upload",
  "create_canvas",
  "create_conversation",
  "create_list",
  "get_file_upload_url",
  "get_reactions",
  "list_channel_members",
  "list_user_channels",
  "read_canvas",
  "read_channel",
  "read_file",
  "read_list",
  "read_thread",
  "read_user_profile",
  "schedule_message",
  "search_channels",
  "search_emojis",
  "search_public",
  "search_public_and_private",
  "search_users",
  "send_message_draft",
  "send_message",
  "update_canvas",
  "update_list",
  "update_list_record",
].map((t) => `mcp__claude_ai_Slack__slack_${t}`);

describe("tool discovery", () => {
  test("the claude.ai connector: plain send, reads stay reads", () => {
    const t = discoverSlackTools(CLAUDE_AI_SLACK)!;
    expect(t.send).toBe("mcp__claude_ai_Slack__slack_send_message");
    const short = (names: string[]) =>
      names.map((n) => n.replace("mcp__claude_ai_Slack__slack_", "")).sort();
    expect(short(t.write)).toEqual([
      "add_list_record",
      "add_reaction",
      "complete_file_upload",
      "create_canvas",
      "create_conversation",
      "create_list",
      "get_file_upload_url",
      "schedule_message",
      "send_message",
      "send_message_draft",
      "update_canvas",
      "update_list",
      "update_list_record",
    ]);
    expect(short(t.read)).toContain("get_reactions");
    expect(short(t.read)).toContain("search_public_and_private");
  });

  test("finds the Slack server and splits read from write tools", () => {
    const t = discoverSlackTools(TOOLS)!;
    expect(t.server).toBe("claude_ai_Slack");
    expect(t.read).toEqual([
      "mcp__claude_ai_Slack__slack_search_messages",
      "mcp__claude_ai_Slack__slack_read_channel",
      "mcp__claude_ai_Slack__slack_read_thread",
    ]);
    expect(t.write).toContain("mcp__claude_ai_Slack__slack_create_canvas");
    expect(t.send).toBe("mcp__claude_ai_Slack__slack_send_message");
  });

  test("a configured server name matches however it is written", () => {
    expect(discoverSlackTools(TOOLS, "claude.ai Slack")?.server).toBe(
      "claude_ai_Slack",
    );
    expect(discoverSlackTools(TOOLS, "nope")).toBeNull();
    expect(discoverSlackTools(["Read", "mcp__github__get_issue"])).toBeNull();
  });
});

describe("PersistentClaude", () => {
  test("one process across turns, a fresh one after maxTurns", async () => {
    const log = { argv: [] as string[][], asked: [] as string[] };
    const session = new PersistentClaude(() => ["claude", "-p"], {
      store,
      maxTurns: 2,
      spawn: fakeProc([{ n: 1 }, { n: 2 }, { n: 3 }], log),
    });
    expect((await session.ask("a")).structured).toEqual({ n: 1 });
    expect((await session.ask("b")).structured).toEqual({ n: 2 });
    expect(session.spawns).toBe(1);
    expect((await session.ask("c")).structured).toEqual({ n: 3 });
    expect(session.spawns).toBe(2);
    expect(log.asked).toEqual(["a", "b", "c"]);
  });
});

describe("claude-mcp transport", () => {
  beforeEach(() => {
    store = freshHome();
  });

  test("the read session may only read; polls map to messages and move the cursor", async () => {
    const log = { argv: [] as string[][], asked: [] as string[] };
    const transport = new ClaudeMcpTransport({
      store,
      seams: testSeams(),
      model: "haiku",
      listTools: async () => TOOLS,
      spawn: fakeProc(
        [
          {
            messages: [
              {
                channel: "D1",
                is_dm: true,
                ts: "1800000001.000100",
                user_id: "U9",
                user_name: "Ruth",
                text: "seats?",
                from_me: false,
              },
              {
                channel: "C1",
                channel_name: "eng",
                is_dm: false,
                ts: "1800000002.000100",
                thread_ts: "1800000000.0",
                user_name: "Sam",
                text: "+1",
                from_me: false,
              },
              {
                channel: "C1",
                is_dm: false,
                ts: "1700000000.0",
                user_name: "Old",
                text: "stale",
                from_me: false,
              },
            ],
            newest_ts: "1800000002.000100",
          },
        ],
        log,
      ),
    });
    const result = await transport.poll({
      cursor: { channels: {}, threads: {}, since: "1799999999" },
      watchChannels: ["C1"],
      trackedThreads: ["C7:1730.2"],
      firstLookSeconds: 86400,
    });
    const argv = log.argv[0];
    const allowed = argv.slice(
      argv.indexOf("--allowedTools") + 1,
      argv.indexOf("--disallowedTools"),
    );
    expect(allowed.every((t) => !/send|create|schedule/.test(t))).toBe(true);
    expect(argv.slice(argv.indexOf("--disallowedTools") + 1)).toContain(
      "mcp__claude_ai_Slack__slack_send_message",
    );
    expect(argv[argv.indexOf("--setting-sources") + 1]).toBe("user");
    expect(log.asked[0]).toContain("C1");
    expect(log.asked[0]).toContain("C7:1730.2");
    // the stale one is older than the cursor and dropped
    expect(result.messages.map((m) => m.threadKey)).toEqual([
      "slack:D1:dm",
      "slack:C1:1800000000.0",
    ]);
    expect(result.messages[0].title).toBe("DM with Ruth");
    expect(result.cursor.since).toBe("1800000002.000100");
    transport.stop();
  });

  test("a poll says how many model rounds and Slack calls it took", async () => {
    const search = "mcp__claude_ai_Slack__slack_search_messages";
    const read = "mcp__claude_ai_Slack__slack_read_channel";
    const transport = new ClaudeMcpTransport({
      store,
      seams: testSeams(),
      model: "haiku",
      listTools: async () => TOOLS,
      spawn: fakeProc([], { argv: [], asked: [] }, [
        // The first turn looks one thing at a time; the next batches.
        [[search], [search], [read], ["StructuredOutput"]],
        [[search, search, read], ["StructuredOutput"]],
      ]),
    });
    const ctx = {
      cursor: { channels: {}, threads: {}, since: "1799999999" },
      watchChannels: ["C1"],
      trackedThreads: [],
      firstLookSeconds: 86400,
    };
    expect((await transport.poll(ctx)).stats).toEqual({ rounds: 4, calls: 3 });
    expect((await transport.poll(ctx)).stats).toEqual({ rounds: 2, calls: 3 });
    transport.stop();
  });

  test("the reader is asked for one round of lookups, my own DM lines among them", () => {
    const argv = new ClaudeMcpTransport({
      store,
      seams: testSeams(),
      model: "haiku",
    }).readArgv({
      server: "claude_ai_Slack",
      read: ["mcp__claude_ai_Slack__slack_read_channel"],
      write: [],
      send: null,
    });
    const system = argv[argv.indexOf("--append-system-prompt") + 1]!;
    expect(system).toContain("in a single step");
    expect(system).toContain("in parallel");
    expect(system).toContain("from:<@MY_ID>");
    expect(system).not.toContain("no search for my own messages");
  });

  test("no Slack server: polling says how to fix it", async () => {
    let looks = 0;
    const transport = new ClaudeMcpTransport({
      store,
      seams: testSeams(),
      model: "haiku",
      retryMs: 1,
      listTools: async () => {
        looks++;
        return ["Read"];
      },
    });
    await expect(
      transport.poll({
        cursor: { channels: {}, threads: {} },
        watchChannels: [],
        trackedThreads: [],
        firstLookSeconds: 60,
      }),
    ).rejects.toThrow(SlackUnset);
    expect(looks).toBe(3);
  });

  test("a connector still connecting on the first look is found on the next", async () => {
    let looks = 0;
    const transport = new ClaudeMcpTransport({
      store,
      seams: testSeams(),
      model: "haiku",
      retryMs: 1,
      listTools: async () => (++looks === 1 ? ["Read"] : TOOLS),
    });
    fakeBrain(() => ({ ok: true }));
    await transport.send({ type: "slack_reply", channel: "C1", text: "x" });
    expect(looks).toBe(2);
  });

  test("a send is its own call, allowed only the send tool, with the approved words", async () => {
    const calls = fakeBrain(() => ({ ok: true, ts: "1.2" }));
    const transport = new ClaudeMcpTransport({
      store,
      seams: testSeams(),
      model: "haiku",
      listTools: async () => TOOLS,
    });
    const receipt = await transport.send({
      type: "slack_reply",
      channel: "C7",
      thread_ts: "1730.2",
      to: "Ruth",
      text: "42 seats.",
    });
    expect(receipt).toContain("for Ruth");
    expect(calls[0].allow).toEqual([
      "mcp__claude_ai_Slack__slack_send_message",
    ]);
    expect(calls[0].disallow).toContain(
      "mcp__claude_ai_Slack__slack_read_channel",
    );
    expect(calls[0].settingSources).toBe("user");
    expect(calls[0].prompt).toContain("42 seats.");
  });

  test("a send Slack did not confirm is an error, not a receipt", async () => {
    fakeBrain(() => ({ ok: false, error: "channel_not_found" }));
    const transport = new ClaudeMcpTransport({
      store,
      seams: testSeams(),
      model: "haiku",
      listTools: async () => TOOLS,
    });
    await expect(
      transport.send({ type: "slack_reply", channel: "C0", text: "x" }),
    ).rejects.toThrow(
      new SlackFailed({ method: "send", detail: "channel_not_found" }),
    );
  });

  test("a send whose model call failed is a SlackFailed with that cause", async () => {
    fakeBrain(() => {
      throw new Error("claude exited 1: overloaded");
    });
    const transport = new ClaudeMcpTransport({
      store,
      seams: testSeams(),
      model: "haiku",
      listTools: async () => TOOLS,
    });
    const err = await transport
      .send({ type: "slack_reply", channel: "C0", text: "x" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SlackFailed);
    expect((err as SlackFailed).method).toBe("send");
    expect((err as SlackFailed).message).toContain("overloaded");
  });
});

describe("slack's section", () => {
  test("its model is read from brain.slackModel in a file written before it moved", () => {
    expect(slackConfig.of(mergeConfig({})).model).toBe("haiku");
    expect(
      slackConfig.of(mergeConfig({ brain: { slackModel: "sonnet" } } as never))
        .model,
    ).toBe("sonnet");
    expect(
      slackConfig.of(
        mergeConfig({
          slack: { model: "opus" },
          brain: { slackModel: "sonnet" },
        } as never),
      ).model,
    ).toBe("opus");
  });
});

describe("transport selection", () => {
  test("from config; claude-mcp polls less often unless told", () => {
    expect(slackTransport(store, { ...DEFAULT_CONFIG }, testSeams()).kind).toBe(
      "token",
    );
    const mcp = mergeConfig({ slack: { transport: "claude-mcp" } });
    expect(slackConfig.of(mcp).pollSeconds).toBe(180);
    expect(slackTransport(store, mcp, testSeams()).kind).toBe("claude-mcp");
    expect(
      slackConfig.of(
        mergeConfig({ slack: { transport: "claude-mcp", pollSeconds: 90 } }),
      ).pollSeconds,
    ).toBe(90);
  });

  test("token without a token is unavailable and says so", () => {
    expect(new TokenTransport(undefined).available()).toEqual({
      ok: false,
      detail: expect.stringContaining("claude-mcp"),
    });
  });

  test("the mcp option is a stub that says it is not built", async () => {
    const t = new McpTransport();
    expect(t.available().ok).toBe(false);
    await expect(t.poll()).rejects.toThrow("not built yet");
    await expect(t.poll()).rejects.toBeInstanceOf(SlackUnset);
  });

  test("token with no token refuses as SlackUnset", async () => {
    const t = new TokenTransport(undefined);
    expect(() =>
      t.send({ type: "slack_reply", channel: "C1", text: "x" }),
    ).toThrow(SlackUnset);
  });
});

describe("one message shape", () => {
  test("a thread root's own thread_ts is not a reply", () => {
    const m = rawToNewMessage(
      polledToRaw({
        channel: "D1",
        is_dm: true,
        ts: "5.0",
        thread_ts: "5.0",
        user_name: "R",
        text: "x",
        from_me: false,
      }),
    );
    expect(m.threadKey).toBe("slack:D1:dm");
  });
});

describe("claude-mcp own lines", () => {
  const ctx = {
    cursor: { channels: {}, threads: {} },
    watchChannels: ["C1"],
    trackedThreads: ["C2:100.0"],
    firstLookSeconds: 86400,
  };
  const line = (m: Partial<PolledMessage>): PolledMessage => ({
    channel: "C9",
    is_dm: false,
    ts: "200.0",
    user_name: "me",
    text: "hi",
    from_me: true,
    ...m,
  });

  test("the owner's DM lines, and lines in watched channels or tracked threads, are kept", () => {
    expect(ownLineWanted(line({ channel: "D1", is_dm: true }), ctx)).toBe(true);
    expect(ownLineWanted(line({ channel: "C1" }), ctx)).toBe(true);
    expect(
      ownLineWanted(line({ channel: "C2", thread_ts: "100.0" }), ctx),
    ).toBe(true);
    expect(ownLineWanted(line({ from_me: false }), ctx)).toBe(true);
  });

  test("the owner's line anywhere else is dropped", () => {
    expect(ownLineWanted(line({}), ctx)).toBe(false);
    expect(
      ownLineWanted(line({ channel: "C2", thread_ts: "999.0" }), ctx),
    ).toBe(false);
  });
});

describe("how a Web API call fails", () => {
  test("ok: false is SlackFailed naming the method and Slack's error", async () => {
    const fetched = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ ok: false, error: "not_authed" }))
      .mockResolvedValueOnce(Response.json({ ok: false, error: "not_authed" }));
    try {
      const err = await slackApi("xoxp-test")("auth.test", {}).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(SlackFailed);
      expect((err as SlackFailed).method).toBe("auth.test");
      expect((err as SlackFailed).message).toBe("slack auth.test: not_authed");
      const posted = await slackPost("xoxp-test", {
        type: "slack_reply",
        channel: "C1",
        text: "x",
      }).catch((e: unknown) => e);
      expect((posted as SlackFailed).message).toBe("Slack refused: not_authed");
    } finally {
      fetched.mockRestore();
    }
  });

  test("Slack out of reach is SlackFailed with the network's error as cause", async () => {
    const down = new TypeError("fetch failed");
    const fetched = spyOn(globalThis, "fetch").mockRejectedValue(down);
    try {
      const err = await slackApi("xoxp-test")(
        "conversations.history",
        {},
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SlackFailed);
      expect((err as SlackFailed).cause).toBe(down);
    } finally {
      fetched.mockRestore();
    }
  });
});
