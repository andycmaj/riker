// A home Riker makes for one run of its own (the demo, the sim, a bench): a
// folder under the temp dir, marked as scratch with the pid that made it, and
// removed when that process exits. A run killed before its exit handlers ran
// leaves one behind; the next scratch home made under the same prefix removes
// it once neither its maker nor a Riker holding it (LOCK_FILE) is alive. A
// home the owner names is never scratch: `keepHome` takes the mark off.

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCK_FILE } from "./paths";

export const SCRATCH_MARK = ".scratch-home";

type Alive = (pid: number) => boolean;

export function scratchHome(
  prefix: string,
  opts: { dir?: string; pid?: number; alive?: Alive } = {},
): string {
  const dir = opts.dir ?? tmpdir();
  sweepScratchHomes(prefix, { dir, alive: opts.alive });
  const home = mkdtempSync(join(dir, prefix));
  writeFileSync(join(home, SCRATCH_MARK), `${opts.pid ?? process.pid}\n`);
  return home;
}

export function isScratchHome(home: string): boolean {
  return existsSync(join(home, SCRATCH_MARK));
}

export function keepHome(home: string): void {
  rmSync(join(home, SCRATCH_MARK), { force: true });
}

// Exit handlers run on process.exit and a normal end; the TUI turns SIGHUP
// and SIGTERM into process.exit (index.tsx's onDestroy).
export function removeAtExit(home: string): void {
  process.on("exit", () => {
    if (isScratchHome(home)) {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

// Scratch homes under `prefix` whose run is gone: removed, and returned.
export function sweepScratchHomes(
  prefix: string,
  opts: { dir?: string; alive?: Alive } = {},
): string[] {
  const dir = opts.dir ?? tmpdir();
  const alive = opts.alive ?? pidAlive;
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) {
      continue;
    }
    const home = join(dir, name);
    const maker = pidIn(join(home, SCRATCH_MARK));
    if (maker === null || alive(maker)) {
      continue;
    }
    const holder = pidIn(join(home, LOCK_FILE));
    if (holder !== null && alive(holder)) {
      continue;
    }
    rmSync(home, { recursive: true, force: true });
    removed.push(home);
  }
  return removed;
}

export function pidIn(file: string): number | null {
  try {
    const pid = Number(readFileSync(file, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

// EPERM is a process that is there but not ours to signal.
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
