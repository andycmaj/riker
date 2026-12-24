import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paths } from "../src/paths";
import {
  openSidePane,
  SIDE_TAG,
  sideArgv,
  SideProgram,
} from "../src/side-pane";
import type { Store } from "../src/store";
import { Kind } from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { freshHome } from "./support/helpers";
import { testSeams, useMux } from "./support/seams";

let store: Store;
let fake: FakeMux;

beforeEach(() => {
  store = freshHome();
  fake = new FakeMux();
  useMux(fake);
});

function codingTask() {
  const worktree = mkdtempSync(join(tmpdir(), "riker-wt-"));
  const t = store.createTask({
    title: "fix the build",
    kind: Kind.coding,
    channel: "owner",
  });
  store.updateTask(t.id, { worktree });
  return { id: t.id, worktree };
}

function agentWindow(taskId: number, id = "@7") {
  fake.windows.push({
    id,
    sessionId: "$1",
    name: "fix-build",
    taskId,
    cwd: "/",
    env: {},
    argv: [],
  } as never);
}

test("a shell splits the agent's window beside it, in the worktree", async () => {
  const t = codingTask();
  agentWindow(t.id);
  const r = await openSidePane(store, testSeams(), t.id, SideProgram.shell);
  expect(r.type).toBe("pane");
  expect(fake.splits).toHaveLength(1);
  expect(fake.splits[0]).toMatchObject({
    paneId: "@7",
    cwd: t.worktree,
    argv: sideArgv(SideProgram.shell),
    zoom: false,
    side: true,
    tag: SIDE_TAG,
  });
});

test("asked again, the open side pane gets the keys and no second opens", async () => {
  const t = codingTask();
  agentWindow(t.id);
  await openSidePane(store, testSeams(), t.id, SideProgram.shell);
  const r = await openSidePane(store, testSeams(), t.id, SideProgram.nvim);
  expect(r).toEqual({
    type: "pane",
    text: expect.stringContaining("already open"),
  });
  expect(fake.splits).toHaveLength(1);
  expect(fake.selected).toEqual([fake.splits[0]!.id]);
});

test("once the side pane closed, the next one opens anew", async () => {
  const t = codingTask();
  agentWindow(t.id);
  await openSidePane(store, testSeams(), t.id, SideProgram.shell);
  fake.livePanes.delete(fake.splits[0]!.id);
  await openSidePane(store, testSeams(), t.id, SideProgram.nvim);
  expect(fake.splits.map((s) => s.argv)).toEqual([
    sideArgv(SideProgram.shell),
    ["nvim"],
  ]);
  expect(fake.selected).toEqual([]);
});

test("with no agent window, the program runs on the Canvas", async () => {
  const t = codingTask();
  const r = await openSidePane(store, testSeams(), t.id, SideProgram.nvim);
  expect(r).toMatchObject({
    type: "terminal",
    argv: ["nvim"],
    cwd: t.worktree,
  });
  expect(fake.splits).toHaveLength(0);
});

test("a task with no checkout opens in its work folder", async () => {
  const t = store.createTask({
    title: "read up",
    kind: Kind.task,
    channel: "owner",
  });
  const r = await openSidePane(store, testSeams(), t.id, SideProgram.shell);
  expect(r).toMatchObject({ type: "terminal", cwd: paths.work(t.id) });
});

test("the shell is the owner's login shell, read where it runs", () => {
  expect(sideArgv(SideProgram.shell)).toEqual([
    "/bin/sh",
    "-c",
    'exec "${SHELL:-/bin/sh}" -l',
  ]);
});
