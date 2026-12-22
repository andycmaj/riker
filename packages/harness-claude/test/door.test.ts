import { beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { BrainExited, isBrainError } from "@riker/core/brain";
import { paths } from "@riker/core/paths";
import type { Store } from "@riker/core/store";
import { freshHome } from "@riker/core/test/support/helpers";
import { claudeArgs, claudeRuntime } from "@riker/harness-claude/runtime";

let store: Store;

beforeEach(() => {
  store = freshHome();
});

test("claude that cannot start is BrainExited with no code", async () => {
  const err = await claudeRuntime(
    { prompt: "x", cwd: join(paths.home(), "no-such-dir") },
    store,
  ).then(
    () => {
      throw new Error("did not fail");
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(BrainExited);
  expect((err as BrainExited).code).toBeNull();
  expect(isBrainError(err)).toBe(true);
  expect((err as BrainExited).message).toStartWith("claude could not start");
});

test("a fork resumes a copy of the session and keeps none", () => {
  const args = claudeArgs({ prompt: "x", resume: "sess-1", fork: true });
  expect(args).toContain("--fork-session");
  expect(args).toContain("--no-session-persistence");
  expect(args[args.indexOf("--resume") + 1]).toBe("sess-1");
});
