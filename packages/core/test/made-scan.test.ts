import { beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { handleHook, linkFoundDocuments } from "../src/hooks";
import { foundDocuments, MAX_FOUND } from "../src/made";
import { paths } from "../src/paths";
import type { Store } from "../src/store";
import { Kind, SessionKind } from "../src/types";
import { TEST_NOW } from "./support/clock";
import { freshHome } from "./support/helpers";

// Fixtures sit in the OS temp folder, which counts as scratch: the tests
// name no temp roots, so only what they set up decides.
const NO_TEMP = { tempRoots: [] };

function dir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "riker-found-")));
}

function put(path: string, text = "x"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

// A file's birth (else last write) time, the clock the scan reads.
function bornAt(path: string): number {
  const st = statSync(path);
  return st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
}

// Files born after `path`: a millisecond past its birth, once the file
// system's own clock, which no test can step, stamps new files later still.
function after(path: string): number {
  const since = bornAt(path) + 1;
  const probe = join(dir(), "probe");
  do {
    rmSync(probe, { force: true });
    writeFileSync(probe, "x");
  } while (bornAt(probe) <= since);
  return since;
}

const git = (cwd: string, ...args: string[]) => {
  const res = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.toString());
  }
};

const titles = (links: { title: string }[]) => links.map((l) => l.title);

describe("files found in a work dir", () => {
  test("media, logs and documents born since the last scan", () => {
    const root = dir();
    const old = put(join(root, "old.png"));
    const since = after(old);
    put(join(root, "screens", "home.png"));
    put(join(root, "run.log"));
    put(join(root, "notes.md"));
    put(join(root, "CAP 2026-12-15 at 22.50.45@2x.png"));
    put(join(root, "tool.ts"));
    put(join(root, "node_modules", "pkg", "logo.png"));
    put(join(root, ".cache", "shot.png"));
    put(join(root, "scratchpad", "draft.md"));
    expect(titles(foundDocuments([root], since, NO_TEMP)).sort()).toEqual([
      "CAP 2026-12-15 at 22.50.45@2x.png",
      "home.png",
      "notes.md",
      "run.log",
    ]);
  });

  test("in a checkout: what git tracks, assets and test output are not", () => {
    const root = dir();
    git(root, "init", "-q");
    const before = put(join(root, "docs", "before.png"));
    const since = after(before);
    put(join(root, "docs", "staged.png"));
    git(root, "add", "docs");
    put(join(root, "docs", "after-fix.png"));
    put(join(root, "report.pdf"));
    put(join(root, "e2e.log"));
    put(join(root, "src", "icon.png"));
    put(join(root, "public", "hero.jpg"));
    put(join(root, "test", "out.log"));
    put(join(root, "page.html"));
    put(join(root, "docs", "design.md"));
    put(join(root, "README.md"));
    expect(titles(foundDocuments([root], since, NO_TEMP)).sort()).toEqual([
      "after-fix.png",
      "design.md",
      "e2e.log",
      "report.pdf",
    ]);
  });

  test("a checkout git cannot answer for links nothing in it", () => {
    const root = dir();
    mkdirSync(join(root, ".git"));
    const marker = put(join(root, "marker.txt"));
    const since = after(marker);
    put(join(root, "shot.png"));
    expect(
      foundDocuments([root], since, { ...NO_TEMP, tracked: () => null }),
    ).toEqual([]);
  });

  test(`a burst links the first ${MAX_FOUND}`, () => {
    const root = dir();
    const marker = put(join(root, "marker.txt"));
    const since = after(marker);
    for (let i = 0; i < MAX_FOUND + 5; i++) {
      put(join(root, `shot-${String(i).padStart(2, "0")}.png`));
    }
    expect(foundDocuments([root], since, NO_TEMP)).toHaveLength(MAX_FOUND);
  });
});

describe("the Stop scan links found files to the task", () => {
  let store: Store;
  beforeEach(() => {
    store = freshHome();
  });

  function started(worktree: string, at: number) {
    const task = store.createTask({
      title: "Fix the header",
      kind: Kind.coding,
      channel: "owner",
    });
    store.updateTask(task.id, { worktree });
    store.createSession({
      id: "s1",
      taskId: task.id,
      kind: SessionKind.tmux,
      cwd: worktree,
      startedBy: "riker",
    });
    store.updateSession("s1", {
      started_at: new Date(at).toISOString(),
    });
    return { taskId: task.id, sessionId: "s1" };
  }

  const linked = (taskId: number) =>
    store
      .linksForTask(taskId)
      .map((l) => l.title ?? "")
      .sort((a, b) => a.localeCompare(b));

  test("each found file once, from the worktree and the work folder", () => {
    const worktree = dir();
    const elsewhere = dir();
    const marker = put(join(worktree, "marker.txt"));
    const env = started(worktree, after(marker));
    put(join(worktree, "header-fixed.png"));
    put(join(paths.work(env.taskId), "e2e.log"));
    const last = put(join(elsewhere, "not-mine.png"));
    const scanned = new Date(bornAt(last) + 1);

    expect(linkFoundDocuments(store, env, NO_TEMP, scanned)).toBe(2);
    expect(store.getSession("s1")?.made_scanned_at).toBe(scanned.toISOString());
    // The file again, as a rewrite or an overlapping scan finds it.
    store.updateSession("s1", { made_scanned_at: null });
    expect(linkFoundDocuments(store, env, NO_TEMP, scanned)).toBe(0);
    expect(linked(env.taskId)).toEqual(["e2e.log", "header-fixed.png"]);
  });

  test("a link the owner took off is not put back", () => {
    const worktree = dir();
    const marker = put(join(worktree, "marker.txt"));
    const env = started(worktree, after(marker));
    const shot = put(join(worktree, "shot.png"));
    linkFoundDocuments(store, env, NO_TEMP, new Date(bornAt(shot) + 1));
    store.unlinkSubject(env.taskId, shot);
    linkFoundDocuments(store, env, NO_TEMP, TEST_NOW);
    expect(linked(env.taskId)).toEqual([]);
  });

  test("a session's end scans too", () => {
    const task = store.createTask({
      title: "Write it up",
      kind: Kind.coding,
      channel: "owner",
    });
    const folder = paths.work(task.id);
    const marker = put(join(folder, "marker.txt"));
    store.createSession({
      id: "s2",
      taskId: task.id,
      kind: SessionKind.tmux,
      cwd: folder,
      startedBy: "riker",
    });
    store.updateSession("s2", {
      started_at: new Date(after(marker)).toISOString(),
    });
    put(join(folder, "summary.pdf"));
    handleHook(
      store,
      "end",
      { reason: "prompt_input_exit" },
      { taskId: task.id, sessionId: "s2" },
    );
    expect(linked(task.id)).toEqual(["summary.pdf"]);
  });
});
