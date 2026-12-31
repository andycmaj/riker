// The one door to a child process that runs to its end: git, gh, wt, ps.
// A process that could not start, ran past its timeout or exited non-zero
// is a ProcFailed, carrying the command, the exit code and stderr's last
// lines; `run` answers the exit code as data for a caller to whom a
// non-zero exit is an answer (git rev-parse --verify), `checked` fails on
// one. Long-lived processes stay with their own door: claude's stream
// (brain.ts), the Slack session (claude-mcp.ts), a terminal (pty-session.ts).

import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

export interface ProcOptions {
  cwd?: string;
  // Laid over this process's environment.
  env?: Record<string, string>;
  // Written to the child's stdin, which is closed after; none gives it no
  // stdin at all.
  stdin?: string;
  timeoutMs?: number;
}

export interface ProcOut {
  code: number;
  stdout: string;
  stderr: string;
}

// stderr's tail: a tool puts its reason last, and a whole stderr can be
// pages of progress.
const STDERR_LINES = 20;

export function stderrTail(stderr: string): string {
  return stderr.trim().split("\n").slice(-STDERR_LINES).join("\n");
}

export class ProcFailed extends Data.TaggedError("ProcFailed")<{
  readonly command: string;
  // null: it never started (not on PATH, a cwd that is gone).
  readonly code: number | null;
  readonly stderr: string;
  readonly cause?: unknown;
}> {
  override get message(): string {
    const said = this.stderr.split("\n").pop()?.trim();
    if (said) {
      return said;
    }
    return this.code === null
      ? `${this.command} could not start`
      : `${this.command} exited ${this.code}`;
  }
}

export type ProcError = ProcFailed;

const commandOf = (argv: readonly string[]) =>
  argv.slice(0, 2).join(" ") || "(none)";

function spawnOptions(o: ProcOptions) {
  return {
    cwd: o.cwd,
    env: o.env ? { ...process.env, ...o.env } : undefined,
    stdin: o.stdin === undefined ? ("ignore" as const) : ("pipe" as const),
    stdout: "pipe" as const,
    stderr: "pipe" as const,
    timeout: o.timeoutMs,
  };
}

function notStarted(argv: readonly string[], cause: unknown): ProcFailed {
  return new ProcFailed({
    command: commandOf(argv),
    code: null,
    stderr: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

// Runs argv to its end. Rejects only with ProcFailed when it never started;
// a non-zero exit is in `code`.
export async function run(
  argv: readonly string[],
  options: ProcOptions = {},
): Promise<ProcOut> {
  let proc: Bun.Subprocess<"ignore" | "pipe", "pipe", "pipe">;
  try {
    proc = Bun.spawn([...argv], spawnOptions(options));
  } catch (err) {
    throw notStarted(argv, err);
  }
  if (options.stdin !== undefined && proc.stdin) {
    await proc.stdin.write(options.stdin);
    await proc.stdin.end();
  }
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

export function runSync(
  argv: readonly string[],
  options: Omit<ProcOptions, "stdin"> = {},
): ProcOut {
  try {
    const r = Bun.spawnSync([...argv], {
      ...spawnOptions(options),
      stdin: "ignore",
    });
    return {
      code: r.exitCode ?? -1,
      stdout: r.stdout.toString(),
      stderr: r.stderr.toString(),
    };
  } catch (err) {
    throw notStarted(argv, err);
  }
}

export function failed(argv: readonly string[], out: ProcOut): ProcFailed {
  return new ProcFailed({
    command: commandOf(argv),
    code: out.code,
    stderr: stderrTail(out.stderr),
  });
}

// Runs argv and answers its stdout; any exit but 0 is a ProcFailed.
export async function checked(
  argv: readonly string[],
  options: ProcOptions = {},
): Promise<string> {
  const out = await run(argv, options);
  if (out.code !== 0) {
    throw failed(argv, out);
  }
  return out.stdout;
}

// The same door for Effect code: the failure is in the type.
export const Proc = {
  run: (
    argv: readonly string[],
    options?: ProcOptions,
  ): Effect.Effect<ProcOut, ProcFailed> =>
    Effect.tryPromise({
      try: () => run(argv, options),
      catch: (cause) =>
        cause instanceof ProcFailed ? cause : notStarted(argv, cause),
    }),
  checked: (
    argv: readonly string[],
    options?: ProcOptions,
  ): Effect.Effect<string, ProcFailed> =>
    Effect.tryPromise({
      try: () => checked(argv, options),
      catch: (cause) =>
        cause instanceof ProcFailed ? cause : notStarted(argv, cause),
    }),
};
