import { beforeEach, expect, test } from "bun:test";
import {
  routeRuntimes,
  think,
  type AgentRuntime,
  type Thought,
  type ThoughtResult,
} from "../src/brain";
import { spentToday } from "../src/spend";
import type { Store } from "../src/store";
import { SpendRole } from "../src/types";
import { freshHome } from "./support/helpers";

const answer = (over: Partial<ThoughtResult> = {}): ThoughtResult => ({
  text: "ok",
  structured: null,
  sessionId: "thread-1",
  durationMs: 1,
  isError: false,
  ...over,
});

let store: Store;
const seen: { runtime: string; call: Thought }[] = [];
const runtime =
  (name: string, over: Partial<ThoughtResult> = {}): AgentRuntime =>
  async (call) => {
    seen.push({ runtime: name, call });
    return answer({ text: name, ...over });
  };

beforeEach(() => {
  store = freshHome();
  seen.length = 0;
});

test("a thought with no runtime, or claude, runs on claude's", async () => {
  const brain = routeRuntimes(runtime("claude"), { other: runtime("other") });
  expect((await think(store, { brain }, { prompt: "hi" })).text).toBe("claude");
  expect(
    (await think(store, { brain }, { prompt: "hi", runtime: "claude" })).text,
  ).toBe("claude");
});

test("a named runtime thinks the thoughts that name it", async () => {
  const brain = routeRuntimes(runtime("claude"), { other: runtime("other") });
  expect(
    (await think(store, { brain }, { prompt: "hi", runtime: "other" })).text,
  ).toBe("other");
});

test("a runtime nobody handed in is refused, by its name", async () => {
  const brain = routeRuntimes(runtime("claude"), {});
  await expect(
    think(store, { brain }, { prompt: "hi", runtime: "nowhere" }),
  ).rejects.toThrow("nowhere could not start: no such runtime here");
});

test("a resumed call on another runtime records its own cost, not a difference", async () => {
  const brain = routeRuntimes(runtime("claude"), {
    other: runtime("other", {
      costUsd: 0.25,
      usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 0 },
    }),
  });
  const spend = { role: SpendRole.general, taskId: 1 };
  await think(store, { brain }, { prompt: "a", runtime: "other", spend });
  await think(
    store,
    { brain },
    { prompt: "b", runtime: "other", resume: "thread-1", spend },
  );
  const today = spentToday(store);
  expect(today.cost).toBeCloseTo(0.5);
  expect(today.calls).toBe(2);
});
