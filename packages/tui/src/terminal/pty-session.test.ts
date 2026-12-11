import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PtySession } from "./pty-session";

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

// nvim's TUI runs its server (`nvim --embed`) in a session of its own, off
// the terminal, so no hangup reaches it: kill has to.
test("kill ends what the program started, in a session of its own", async () => {
  const dir = mkdtempSync(join(tmpdir(), "riker-pty-"));
  const pidFile = join(dir, "pid");
  const detached = `perl -MPOSIX -e 'POSIX::setsid(); sleep 300' & echo \\$! > ${pidFile}; wait`;
  const session = new PtySession(["sh", "-c", `sh -c "${detached}"; wait`], {
    cols: 80,
    rows: 24,
    onData: () => {},
    onExit: () => {},
  });
  const written = () =>
    existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : 0;
  let child = 0;
  try {
    expect(await until(() => written() > 0)).toBe(true);
    child = written();
    expect(alive(child)).toBe(true);
    session.kill();
    expect(await until(() => !alive(child))).toBe(true);
  } finally {
    if (child && alive(child)) {
      process.kill(child, "SIGKILL");
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
