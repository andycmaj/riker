import { describe, expect, test } from "bun:test";
import {
  brainEnv,
  claudeArgs,
  deniedCalls,
  parseStreamLine,
  type StreamAcc,
} from "@riker/harness-claude/runtime";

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
