import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as proc from "../src/proc";
import { Proc, ProcFailed } from "../src/proc";

const sh = (script: string) => ["sh", "-c", script];

describe("the process door", () => {
  test("run answers a non-zero exit as data, with both streams", async () => {
    const out = await proc.run(sh("echo out; echo err >&2; exit 3"));
    expect(out).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" });
  });

  test("stdin is written and closed; env lays over the process's", async () => {
    const out = await proc.run(sh('cat; printf " $RIKER_PROC_PROBE"'), {
      stdin: "piped",
      env: { RIKER_PROC_PROBE: "seen" },
    });
    expect(out.stdout).toBe("piped seen");
  });

  test("checked fails with ProcFailed: command, code and stderr's tail", async () => {
    const err = await proc
      .checked(sh("seq 1 30 >&2; echo 'fatal: no such ref' >&2; exit 128"))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProcFailed);
    const failed = err as ProcFailed;
    expect(failed._tag).toBe("ProcFailed");
    expect(failed.command).toBe("sh -c");
    expect(failed.code).toBe(128);
    expect(failed.stderr.split("\n")).toHaveLength(20);
    expect(failed.message).toBe("fatal: no such ref");
  });

  test("a command that cannot start is a ProcFailed with no code", async () => {
    const err = await proc
      .run(["riker-no-such-command-anywhere"])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProcFailed);
    expect((err as ProcFailed).code).toBeNull();
    expect(() => proc.runSync(["riker-no-such-command-anywhere"])).toThrow(
      ProcFailed,
    );
  });

  test("runSync answers like run", () => {
    expect(proc.runSync(sh("echo hi; exit 2"))).toEqual({
      code: 2,
      stdout: "hi\n",
      stderr: "",
    });
  });

  test("its Effect form fails with the tag, which catchTag takes", async () => {
    const code = await Effect.runPromise(
      Proc.checked(sh("exit 7")).pipe(
        Effect.as(0),
        Effect.catchTag("ProcFailed", (e) => Effect.succeed(e.code)),
      ),
    );
    expect(code).toBe(7);
  });
});
