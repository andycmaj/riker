import type { Store } from "@riker/core/store";
import { beforeEach, describe, expect, test } from "bun:test";
import { assistantCall } from "@riker/core/assistant";
import {
  claudeArgs,
  parseStreamLine,
  type StreamAcc,
} from "@riker/harness-claude/runtime";
import {
  knownMcpTools,
  learnMcpTools,
  unusedMcpTools,
} from "@riker/harness-claude/mcp-tools";
import { freshHome, testConfig } from "@riker/core/test/support/helpers";

let store: Store;

beforeEach(() => {
  store = freshHome();
});

describe("connector tools a call is shown", () => {
  test("nothing known: nothing hidden", () => {
    expect(
      unusedMcpTools(store, ["mcp__claude_ai_Slack__slack_read_thread"]),
    ).toEqual([]);
  });

  test("hides every known connector tool the allow list does not name", () => {
    learnMcpTools(store, [
      "Bash",
      "mcp__claude_ai_Slack__slack_read_thread",
      "mcp__claude_ai_Slack__slack_send_message",
      "mcp__claude_ai_Notion__notion-fetch",
      "mcp__claude_ai_Notion__notion-update-page",
      "mcp__claude_ai_Meetings__get_meeting",
    ]);
    expect(knownMcpTools(store)).not.toContain("Bash");
    expect(
      unusedMcpTools(store, [
        "Bash(riker-tools:*)",
        "mcp__claude_ai_Slack__slack_read_thread",
        "mcp__claude_ai_Notion__notion-fetch",
      ]),
    ).toEqual([
      "mcp__claude_ai_Meetings__get_meeting",
      "mcp__claude_ai_Notion__notion-update-page",
      "mcp__claude_ai_Slack__slack_send_message",
    ]);
  });

  test("a later init that lists fewer tools forgets none", () => {
    learnMcpTools(store, ["mcp__a__one", "mcp__a__two"]);
    learnMcpTools(store, ["mcp__a__one", "mcp__b__three"]);
    expect(knownMcpTools(store)).toEqual([
      "mcp__a__one",
      "mcp__a__two",
      "mcp__b__three",
    ]);
  });
});

describe("a call's stream timings", () => {
  test("keeps the init tools and counts one request per message id", () => {
    const acc: StreamAcc = { text: "", result: null, sessionId: null };
    const line = (e: unknown) =>
      parseStreamLine(JSON.stringify(e), undefined, acc);
    line({ type: "system", subtype: "init", tools: ["Bash", "mcp__a__one"] });
    line({
      type: "assistant",
      message: { id: "m1", content: [{ type: "thinking" }] },
    });
    line({
      type: "assistant",
      message: {
        id: "m1",
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
      },
    });
    line({
      type: "assistant",
      message: { id: "m2", content: [{ type: "text", text: "done" }] },
    });
    expect(acc.tools).toEqual(["Bash", "mcp__a__one"]);
    expect(acc.requests).toBe(2);
    expect(acc.initAt).toBeNumber();
    expect(acc.firstReplyAt).toBeGreaterThanOrEqual(acc.initAt ?? 0);
  });
});

describe("a Home turn's effort", () => {
  test("goes on the command line only when set", () => {
    expect(claudeArgs({ prompt: "hi", effort: "low" })).toContain("--effort");
    expect(claudeArgs({ prompt: "hi" })).not.toContain("--effort");
  });

  test("applies to assistantModel turns, not the simple model's", () => {
    const config = {
      ...testConfig().get(),
      brain: {
        ...testConfig().get().brain,
        assistantModel: "sonnet",
        assistantSimpleModel: "haiku",
        assistantEffort: "low",
      },
    };
    expect(
      assistantCall(store, config, [], "asked", undefined, "", [], "sonnet")
        .effort,
    ).toBe("low");
    expect(
      assistantCall(store, config, [], "asked", undefined, "", [], "haiku")
        .effort,
    ).toBeUndefined();
    const unset = {
      ...config,
      brain: { ...config.brain, assistantEffort: "" },
    };
    expect(
      assistantCall(store, unset, [], "asked", undefined, "", [], "sonnet")
        .effort,
    ).toBeUndefined();
  });
});
