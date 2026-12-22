import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { BrainExited, claudeRuntime, isBrainError } from "../src/brain";
import { MuxFailed, TmuxMux } from "../src/mux";
import { paths } from "../src/paths";
import { ProcFailed } from "../src/proc";
import type { Store } from "../src/store";
import { freshHome } from "./support/helpers";

let store: Store;

beforeEach(() => {
  store = freshHome();
});

const caught = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("did not fail");
    },
    (err: unknown) => err,
  );

describe("the brain's door", () => {
  test("claude that cannot start is BrainExited with no code", async () => {
    const err = await caught(
      claudeRuntime(
        { prompt: "x", cwd: join(paths.home(), "no-such-dir") },
        store,
      ),
    );
    expect(err).toBeInstanceOf(BrainExited);
    expect((err as BrainExited).code).toBeNull();
    expect(isBrainError(err)).toBe(true);
    expect((err as BrainExited).message).toStartWith("claude could not start");
  });

  test("only the brain's tags are brain errors", () => {
    expect(isBrainError(new Error("stopped"))).toBe(false);
    expect(isBrainError(new MuxFailed({ op: "x", detail: "y" }))).toBe(false);
  });
});

describe("the mux's door", () => {
  test("a worktree command that fails is MuxFailed in its words, ProcFailed its cause", async () => {
    const err = await caught(
      new TmuxMux().worktree({
        command: "sh -c {branch}",
        repoPath: paths.home(),
        branch: "echo 'fatal: no such branch' >&2; exit 2",
        create: false,
        env: {},
        hooks: true,
      }),
    );
    expect(err).toBeInstanceOf(MuxFailed);
    const failed = err as MuxFailed;
    expect(failed.op).toBe("worktree");
    expect(failed.message).toBe("fatal: no such branch");
    expect(failed.cause).toBeInstanceOf(ProcFailed);
    expect((failed.cause as ProcFailed).code).toBe(2);
  });

  test("tmux refusing a command is MuxFailed naming it, in tmux's words", async () => {
    const mux = new TmuxMux({ socketName: `riker-none-${process.pid}` });
    const err = await caught(mux.tagWindow("@999", 1));
    expect(err).toBeInstanceOf(MuxFailed);
    expect((err as MuxFailed).op).toBe("set-option");
    expect((err as MuxFailed).message).toMatch(
      /no server running|error connecting/i,
    );
  });

  test("no server is still an empty state, not a failure", async () => {
    const mux = new TmuxMux({ socketName: `riker-none-${process.pid}` });
    expect(await mux.state()).toEqual({ sessions: [], windows: [] });
    expect(await mux.state({ strict: true })).toEqual({
      sessions: [],
      windows: [],
    });
  });
});
