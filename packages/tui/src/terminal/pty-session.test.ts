import { expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KILL_GRACE_MS, PtySession } from "./pty-session";

// Output already in flight arrives after kill; the owner has torn down its
// emulator by then, so feeding it crashes the app.
test("no data is delivered after kill", async () => {
  let killed = false;
  let late = 0;
  let first: () => void = () => {};
  const started = new Promise<void>((resolve) => (first = resolve));
  const session = new PtySession(["sh", "-c", "while :; do echo spam; done"], {
    cols: 80,
    rows: 24,
    onData: () => {
      if (killed) {
        late++;
      }
      first();
    },
    onExit: () => {},
  });
  await started;
  session.kill();
  killed = true;
  await new Promise((r) => setTimeout(r, 200));
  expect(late).toBe(0);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(ok: () => boolean, ms = 3000): Promise<boolean> {
  const end = performance.now() + ms;
  while (!ok() && performance.now() < end) {
    await Bun.sleep(20);
  }
  return ok();
}

// A program (sh) whose own child starts a helper in a session of its own,
// as nvim's TUI runs its `nvim --embed` server: off the terminal, so no
// hangup reaches it. stuck: the helper ignores SIGTERM, as a server wedged
// in its own exit does.
function helperScript(dir: string, stuck: boolean) {
  const pidFile = join(dir, "pid");
  const trap = stuck ? '$SIG{TERM} = "IGNORE"; ' : "";
  const inner = join(dir, "inner.sh");
  writeFileSync(
    inner,
    `perl -MPOSIX -e '${trap}POSIX::setsid(); sleep 300' &\necho $! > ${pidFile}\nwait\n`,
  );
  const written = () =>
    existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : 0;
  return { argv: ["sh", "-c", `sh ${inner}; wait`], written };
}

async function withHelper(
  stuck: boolean,
  run: (helper: number, session: PtySession) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "riker-pty-"));
  const { argv, written } = helperScript(dir, stuck);
  const session = new PtySession(argv, {
    cols: 80,
    rows: 24,
    onData: () => {},
    onExit: () => {},
  });
  let helper = 0;
  try {
    expect(await until(() => written() > 0)).toBe(true);
    helper = written();
    expect(alive(helper)).toBe(true);
    await run(helper, session);
  } finally {
    if (helper && alive(helper)) {
      process.kill(helper, "SIGKILL");
    }
    session.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("kill ends what the program started, in a session of its own", async () => {
  await withHelper(false, async (helper, session) => {
    session.kill();
    expect(await until(() => !alive(helper))).toBe(true);
  });
});

test("kill ends a helper that ignores SIGTERM once the grace is up", async () => {
  await withHelper(true, async (helper, session) => {
    session.kill();
    await Bun.sleep(KILL_GRACE_MS / 2);
    expect(alive(helper)).toBe(true);
    expect(await until(() => !alive(helper), KILL_GRACE_MS + 2000)).toBe(true);
  });
}, 15_000);

// The app exiting (a test run ending) gives no time to wait out a grace.
test("exiting the app ends a helper that ignores SIGTERM", async () => {
  const dir = mkdtempSync(join(tmpdir(), "riker-pty-exit-"));
  const { argv, written } = helperScript(dir, true);
  const app = join(dir, "app.ts");
  writeFileSync(
    app,
    `import { PtySession } from ${JSON.stringify(join(import.meta.dir, "pty-session.ts"))};
new PtySession(${JSON.stringify(argv)}, { cols: 80, rows: 24, onData: () => {}, onExit: () => {} });
const end = performance.now() + 5000;
while (!(await Bun.file(${JSON.stringify(join(dir, "pid"))}).exists()) && performance.now() < end) {
  await Bun.sleep(20);
}
await Bun.sleep(200);
process.exit(0);
`,
  );
  let helper = 0;
  try {
    const proc = Bun.spawn([process.execPath, app], {
      stdout: "ignore",
      stderr: "ignore",
    });
    await proc.exited;
    helper = written();
    expect(helper).toBeGreaterThan(0);
    expect(await until(() => !alive(helper), KILL_GRACE_MS + 3000)).toBe(true);
  } finally {
    if (helper && alive(helper)) {
      process.kill(helper, "SIGKILL");
    }
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
