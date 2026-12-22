// A test run fails on what a test leaves behind (support/leaks.ts). Each case
// in support/leak-cases is a test file run by a `bun test` of its own, with
// a temp folder of its own to look in afterwards.

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shmRuns } from "./support/leaks";

const root = join(import.meta.dir, "../../..");

async function run(name: string, env: Record<string, string> = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "riker-leaks-"));
  const proc = Bun.spawn(
    ["bun", "test", `./packages/core/test/support/leak-cases/${name}.ts`],
    {
      cwd: root,
      env: { ...process.env, ...env, TMPDIR: tmp },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const runs = join(tmp, "riker-test-runs");
  return {
    code,
    text: out + err,
    leftFolders: existsSync(runs) ? readdirSync(runs) : [],
    inTmp: readdirSync(tmp),
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("a run uses /dev/shm only when it is a tmpfs that runs scripts", () => {
  const disk = "/dev/sda1 / ext4 rw,noexec 0 0\n";
  const shm = (opts: string) => `${disk}tmpfs /dev/shm tmpfs ${opts} 0 0\n`;
  expect(shmRuns(shm("rw,nosuid,nodev"))).toBe(true);
  expect(shmRuns(shm("rw,nosuid,nodev,noexec"))).toBe(false);
  expect(shmRuns(disk)).toBe(false);
});

test("a clean run passes and removes its temp folder", async () => {
  const result = await run("clean");
  expect(result.text).toContain("1 pass");
  expect(result.code).toBe(0);
  expect(result.leftFolders).toEqual([]);
}, 20_000);

test("a test that leaves the editor set fails", async () => {
  const result = await run("editor");
  expect(result.code).toBe(1);
  expect(result.text).toContain("EDITOR=nvim");
}, 20_000);

test("a test that leaves a demo home fails, and the home is removed", async () => {
  const result = await run("demo-home");
  expect(result.code).toBe(1);
  expect(result.text).toContain("a demo home");
  expect(result.leftFolders).toEqual([]);
}, 20_000);

test("a riker folder left in the real temp dir fails the run", async () => {
  const result = await run("real-tmp");
  expect(result.code).toBe(1);
  expect(result.text).toContain("folders appeared in the real temp dir");
  expect(result.text).toContain("  riker-stray-1");
  expect(result.text).not.toContain("riker-demo-held");
  expect(result.inTmp.sort()).toEqual([
    "riker-demo-held",
    "riker-stray-1",
    "riker-test-runs",
  ]);
}, 20_000);

test("processes still running at the end fail the run and are killed", async () => {
  const pids = join(mkdtempSync(join(tmpdir(), "riker-leaks-")), "pids");
  const result = await run("processes", { LEAK_PIDS: pids });
  const [child, orphan] = JSON.parse(readFileSync(pids, "utf8")) as number[];
  try {
    expect(result.code).toBe(1);
    expect(result.text).toContain("still running at the end");
    expect(result.text).toContain(`${child} sleep 300`);
    expect(result.text).toContain(`${orphan} perl`);
    expect(alive(child)).toBe(false);
    expect(alive(orphan)).toBe(false);
  } finally {
    for (const pid of [child, orphan]) {
      if (alive(pid)) {
        process.kill(pid, "SIGKILL");
      }
    }
  }
}, 20_000);
