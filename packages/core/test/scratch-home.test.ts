import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { LOCK_FILE } from "../src/paths";
import {
  isScratchHome,
  keepHome,
  SCRATCH_MARK,
  scratchHome,
  sweepScratchHomes,
} from "../src/scratch-home";

const scratchModule = join(import.meta.dir, "../src/scratch-home.ts");

function dir(): string {
  return mkdtempSync(join(tmpdir(), "riker-scratch-"));
}

function home(at: string, name: string, files: Record<string, string>) {
  const path = join(at, name);
  mkdirSync(path);
  for (const [file, text] of Object.entries(files)) {
    writeFileSync(join(path, file), text);
  }
  return path;
}

describe("scratch homes", () => {
  test("are made under the prefix, marked with the pid that made them", () => {
    const at = dir();
    const made = scratchHome("riker-demo-", { dir: at, pid: 4242 });
    expect(basename(made).startsWith("riker-demo-")).toBe(true);
    expect(isScratchHome(made)).toBe(true);
    expect(readFileSync(join(made, SCRATCH_MARK), "utf8").trim()).toBe("4242");
  });

  test("a named one is kept: its mark comes off", () => {
    const made = scratchHome("riker-demo-", { dir: dir() });
    keepHome(made);
    expect(isScratchHome(made)).toBe(false);
    expect(existsSync(made)).toBe(true);
  });

  test("the sweep removes only a dead run's home, never a held one", () => {
    const at = dir();
    const dead = home(at, "riker-demo-dead", { [SCRATCH_MARK]: "100\n" });
    const running = home(at, "riker-demo-run", { [SCRATCH_MARK]: "200\n" });
    const held = home(at, "riker-demo-held", {
      [SCRATCH_MARK]: "100\n",
      [LOCK_FILE]: "300\n",
    });
    const unmarked = home(at, "riker-demo-mine", {});
    const other = home(at, "riker-sim-dead", { [SCRATCH_MARK]: "100\n" });
    const removed = sweepScratchHomes("riker-demo-", {
      dir: at,
      alive: (pid) => pid === 200 || pid === 300,
    });
    expect(removed).toEqual([dead]);
    for (const kept of [running, held, unmarked, other]) {
      expect(existsSync(kept)).toBe(true);
    }
  });

  test("a new scratch home sweeps its prefix first", () => {
    const at = dir();
    const dead = home(at, "riker-sim-dead", { [SCRATCH_MARK]: "100\n" });
    scratchHome("riker-sim-", { dir: at, alive: () => false });
    expect(existsSync(dead)).toBe(false);
  });

  test("removeAtExit removes it when the process exits", () => {
    const at = dir();
    const script = `
      import { removeAtExit, scratchHome } from ${JSON.stringify(scratchModule)};
      const home = scratchHome("riker-demo-", { dir: ${JSON.stringify(at)} });
      removeAtExit(home);
      console.log(home);
      process.exit(3);
    `;
    const run = Bun.spawnSync(["bun", "-e", script], { stderr: "pipe" });
    const made = run.stdout.toString().trim();
    expect(run.exitCode).toBe(3);
    expect(made.startsWith(at)).toBe(true);
    expect(existsSync(made)).toBe(false);
  });
});
