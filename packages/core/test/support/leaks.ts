// What a test run would leave on the owner's machine. The run's temp files go
// in one folder of its own, removed at its end: every test's home and scratch
// folder is made under os.tmpdir(), which follows TMPDIR, and so is a demo
// home. A test fails that leaves the settings below changed or a demo home
// behind (installFixture made its own instead of the test's RIKER_HOME), and
// the run fails when a process it started is still going at its end (an
// orphaned editor server spins a core for days) or when a riker-* folder
// appeared in the real temp dir during it (a path resolved before TMPDIR
// moved, or a child spawned without it).

import { afterAll, afterEach } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { CMD, ENV_FLAG, LEGACY, envName } from "../../src/brand";
import { LOCK_FILE } from "../../src/paths";
import { pidAlive, pidIn, SCRATCH_MARK } from "../../src/scratch-home";

// Changes nothing and fails. A test that wants an editor sets its own and
// puts this back.
export const TEST_EDITOR = "false";

const DEMO_PREFIXES = ["riker-demo-", "riker-sim-"];
// A terminal's kill escalates to SIGKILL 1.5s after its SIGTERM
// (tui/src/terminal/pty-session.ts), so a test's last one may still be ending.
const SETTLE_MS = 3000;

export const realTmp = tmpdir();
// Each test home's database is made new, and its schema's commits each fsync:
// about 1.5s a home on a Linux disk, next to nothing on tmpfs. /dev/shm is
// tmpfs on Linux; macOS has none. Tests run scripts they write there, so a
// noexec mount (Docker's default) is passed over. A TMPDIR the caller set is
// kept.
const base = !process.env.TMPDIR && shmRuns(mounts()) ? "/dev/shm" : realTmp;
const runs = join(base, "riker-test-runs");
mkdirSync(runs, { recursive: true });
sweepStale(runs);
const rikerBefore = new Set(rikerNames());
export const runDir = mkdtempSync(join(runs, `${process.pid}-`));
process.env.TMPDIR = runDir;

// The owner's editor, with their config, plugins and language servers, is
// never what a key in a test opens.
delete process.env.VISUAL;
process.env.EDITOR = TEST_EDITOR;
// Run from an agent's window, the agent flag would have installFixture make
// a demo home of its own instead of the RIKER_HOME the test set and removes.
delete process.env[ENV_FLAG];
delete process.env[LEGACY.envFlag];

afterEach(() => {
  const wrong = changedEnv();
  if (wrong.length > 0) {
    throw new Error(`the test left ${wrong.join("; ")}`);
  }
});

afterAll(async () => {
  const end = performance.now() + SETTLE_MS;
  let left = leftovers();
  while (left.length > 0 && performance.now() < end) {
    await Bun.sleep(100);
    left = leftovers();
  }
  for (const proc of left) {
    try {
      process.kill(proc.pid, "SIGKILL");
    } catch {
      // Gone since.
    }
  }
  rmSync(runDir, { recursive: true, force: true });
  const problems: string[] = [];
  if (left.length > 0) {
    problems.push(
      `processes the tests started were still running at the end (now killed):\n${left
        .map((p) => `  ${p.pid} ${p.command.slice(0, 160)}`)
        .join("\n")}`,
    );
  }
  const strays = straysInRealTmp();
  if (strays.length > 0) {
    problems.push(
      `folders appeared in the real temp dir (${realTmp}) during the run, ` +
        `not under its own TMPDIR (another process running at the same time, ` +
        `a test run on a branch without this check or an old demo, makes ` +
        `them too):\n${strays.map((name) => `  ${name}`).join("\n")}`,
    );
  }
  if (problems.length > 0) {
    throw new Error(problems.join("\n"));
  }
});

function rikerNames(): string[] {
  try {
    return readdirSync(realTmp).filter((name) => name.startsWith(`${CMD}-`));
  } catch {
    return [];
  }
}

// New riker-* folders, but a home a live Riker or scratch run holds.
function straysInRealTmp(): string[] {
  return rikerNames().filter((name) => {
    if (rikerBefore.has(name) || name === basename(runs)) {
      return false;
    }
    const path = join(realTmp, name);
    try {
      if (!statSync(path).isDirectory()) {
        return false;
      }
    } catch {
      return false;
    }
    return ![LOCK_FILE, SCRATCH_MARK].some((file) => {
      const pid = pidIn(join(path, file));
      return pid !== null && pidAlive(pid);
    });
  });
}

// What the test changed of the above, each put back as it is reported.
function changedEnv(): string[] {
  const wrong: string[] = [];
  if (process.env.EDITOR !== TEST_EDITOR || process.env.VISUAL !== undefined) {
    wrong.push(
      `EDITOR=${process.env.EDITOR} VISUAL=${process.env.VISUAL} (put them back after)`,
    );
    process.env.EDITOR = TEST_EDITOR;
    delete process.env.VISUAL;
  }
  for (const flag of [ENV_FLAG, LEGACY.envFlag]) {
    if (process.env[flag] !== undefined) {
      wrong.push(`the agent flag ${flag} set`);
      delete process.env[flag];
    }
  }
  const home = process.env[envName("HOME")];
  if (home && isDemoHome(home) && existsSync(home)) {
    wrong.push(
      `a demo home (${home}): installFixture made its own, so the test's RIKER_HOME was not the one it ran in`,
    );
    rmSync(home, { recursive: true, force: true });
  }
  return wrong;
}

function isDemoHome(path: string): boolean {
  const name = basename(path);
  return DEMO_PREFIXES.some((prefix) => name.startsWith(prefix));
}

type Proc = { pid: number; command: string };

// The run's own processes: everything under this one, and any process that
// names a path in the run's folder, whoever its parent is (a helper that left
// its session, like nvim's `--embed` server, is reparented to init, or to a
// subreaper such as systemd's user manager on Linux).
function leftovers(): Proc[] {
  const ps = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,stat=,command="]);
  const rows = ps.stdout
    .toString()
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => ({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      zombie: m[3].startsWith("Z"),
      command: m[4],
    }))
    .filter((row) => !row.zombie && row.pid !== ps.pid);
  const ours = new Set([process.pid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) {
      if (!ours.has(row.pid) && ours.has(row.ppid)) {
        ours.add(row.pid);
        grew = true;
      }
    }
  }
  return rows.filter(
    (row) =>
      row.pid !== process.pid && (ours.has(row.pid) || namesRun(row.command)),
  );
}

// macOS's tmpdir is /var/folders/..., which a program may print resolved.
function namesRun(command: string): boolean {
  return command.includes(runDir) || command.includes(`/private${runDir}`);
}

// Empty on macOS, which has no /proc.
function mounts(): string {
  try {
    return readFileSync("/proc/mounts", "utf8");
  } catch {
    return "";
  }
}

// Whether /dev/shm is a tmpfs that runs scripts, by /proc/mounts' text.
export function shmRuns(mounts: string): boolean {
  return mounts.split("\n").some((line) => {
    const [, mount, type, opts = ""] = line.split(" ");
    return (
      mount === "/dev/shm" &&
      type === "tmpfs" &&
      !opts.split(",").includes("noexec")
    );
  });
}

// A run stopped before its end left its folder: removed once its process is
// gone.
function sweepStale(dir: string) {
  for (const name of readdirSync(dir)) {
    const pid = Number(name.split("-")[0]);
    if (pid > 0 && !pidAlive(pid)) {
      rmSync(join(dir, name), { recursive: true, force: true });
    }
  }
}
