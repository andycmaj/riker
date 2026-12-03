import { expect, test } from "bun:test";
import type { RailItem } from "@riker/core/rail";
import type { TaskRow } from "@riker/core/types";
import { Commands } from "../src/commands";
import {
  CHILD_ACTIONS,
  ChildKind,
  childActions,
  childHint,
  childKind,
  keyLabel,
  nestedLinks,
} from "../src/rail-child";

const task = { id: 7, kind: "coding" } as TaskRow;
const row = (extra: Partial<Extract<RailItem, { type: "task" }>>): RailItem =>
  ({
    type: "task",
    key: "t7",
    task,
    lane: "working",
    priority: "normal",
    slipped: false,
    at: "",
    group: null,
    copy: false,
    tags: [],
    ...extra,
  }) as RailItem;

const pr = row({
  key: "t7/github:acme/api#1",
  copy: true,
  pr: {
    key: "github:acme/api#1",
    repo: "acme/api",
    number: 1,
    url: "u",
    status: null,
  },
});
const thread = row({
  key: "t7/slack:C1:1",
  copy: true,
  thread: {
    key: "slack:C1:1",
    url: "u",
    title: "deploy",
    where: null,
    lastAuthor: null,
    lastAt: null,
    reply: false,
  },
});
const more = row({ key: "t7/+", copy: true, more: 3, hidden: [] });

test("each nested row is its kind; the task's own row is none", () => {
  expect(childKind(pr)).toBe(ChildKind.pr);
  expect(childKind(thread)).toBe(ChildKind.thread);
  expect(childKind(more)).toBe(ChildKind.more);
  expect(childKind(row({}))).toBeNull();
  expect(childKind(null)).toBeNull();
  expect(childActions(row({}))).toEqual([]);
});

test("a PR row offers ghdash and open; a thread open; a +N row show all", () => {
  const cmds = (item: RailItem) => childActions(item).map((a) => a.cmd);
  expect(cmds(pr)).toEqual([Commands.PR_DASH, Commands.OPEN_URL]);
  expect(cmds(thread)).toEqual([Commands.OPEN_URL]);
  expect(cmds(more)).toEqual([Commands.EXPAND]);
  expect(childHint(pr)).toBe("P ghdash · o open");
  expect(childHint(thread)).toBe("o open");
  expect(childHint(more)).toBe("space show all");
  expect(childHint(row({ ...more, expanded: true } as never))).toBe(
    "space hide",
  );
});

test("no kind binds one key twice", () => {
  for (const actions of Object.values(CHILD_ACTIONS)) {
    const keys = actions.map((a) => a.key);
    expect(new Set(keys).size).toBe(keys.length);
  }
  expect(keyLabel("shift+p")).toBe("P");
  expect(keyLabel("o")).toBe("o");
});

test("o on a task's row offers every nested PR and thread, hidden ones too", () => {
  const hiddenPr = row({
    key: "t7/github:acme/api#2",
    copy: true,
    pr: {
      key: "github:acme/api#2",
      repo: "acme/api",
      number: 2,
      url: "u2",
      status: null,
    },
  });
  const other = row({
    key: "t8/github:acme/api#9",
    task: { ...task, id: 8 },
    copy: true,
    pr: {
      key: "github:acme/api#9",
      repo: "acme/api",
      number: 9,
      url: "u9",
      status: null,
    },
  });
  const items = [
    row({}),
    pr,
    thread,
    row({ key: "t7/+", copy: true, more: 1, hidden: [hiddenPr] }),
    other,
  ];
  expect(nestedLinks(items, 7).map((n) => [n.kind, n.label])).toEqual([
    ["pr", "acme/api#1"],
    ["thread", "deploy"],
    ["pr", "acme/api#2"],
  ]);
  // Expanded, the hidden row is listed as well as held: still once.
  expect(nestedLinks([...items, hiddenPr], 7)).toHaveLength(3);
  expect(nestedLinks(items, 99)).toEqual([]);
});
