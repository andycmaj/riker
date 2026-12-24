import { beforeEach, describe, expect, test } from "bun:test";
import { itemInfo } from "../src/info";
import { Lane } from "../src/lanes";
import type { RailItem } from "../src/rail";
import { EdgeKind } from "../src/edges";
import type { Store } from "../src/store";
import { Kind, SessionKind } from "../src/types";
import { editStory } from "../src/story";
import { projectSummary } from "../src/lookup";
import { config, freshHome } from "./support/helpers";
import { frozenClock } from "./support/clock";

let store: Store;

const NOW = frozenClock();

function taskItem(task: ReturnType<typeof store.createTask>): RailItem {
  return {
    type: "task",
    key: `t${task.id}`,
    task,
    lane: Lane.asked,
    priority: task.priority,
    slipped: false,
    at: task.created_at,
    group: null,
    copy: false,
    tags: [],
  };
}

const value = (item: RailItem, label: string) =>
  itemInfo(store, item)
    .flatMap((s) => s.rows)
    .find((r) => r.label === label)?.value;

describe("task info", () => {
  beforeEach(() => {
    store = freshHome();
  });

  test("a fresh to-do leaves out what it does not have", () => {
    const t = store.createTask({
      title: "buy milk",
      kind: Kind.task,
      channel: "owner",
    });
    const sections = itemInfo(store, taskItem(t));
    expect(sections.map((s) => s.title)).toEqual(["Task", "Source"]);
    expect(value(taskItem(t), "ref")).toBe("RIKER-0001");
    expect(value(taskItem(t), "url")).toBeUndefined();
  });

  test("source and the latest agent session show up", () => {
    const t = store.createTask({
      title: "fix login",
      kind: Kind.coding,
      channel: "github",
      repo: "acme/api",
      url: "https://github.com/acme/api/issues/12",
      threadKey: "github:acme/api#12",
    });
    store.createSession({
      id: "old",
      taskId: t.id,
      kind: SessionKind.tmux,
      cwd: "/a",
      startedBy: "owner",
    });
    store.updateSession("old", { started_at: "2020-01-01T00:00:00.000Z" });
    store.createSession({
      id: "s-new",
      taskId: t.id,
      kind: SessionKind.tmux,
      cwd: "/repo",
      startedBy: "owner",
    });
    const item = taskItem(store.getTask(t.id)!);
    expect(value(item, "repo")).toBe("acme/api");
    expect(value(item, "thread")).toBe("github:acme/api#12");
    expect(value(item, "sessions")).toBe("2");
    expect(value(item, "session")).toBe("s-new");
    expect(value(item, "cwd")).toBe("/repo");
    expect(value(item, "lane")).toBe("asked you");
  });

  test("fields only: links and the story are left to V", () => {
    const t = store.createTask({
      title: "fix login",
      kind: Kind.coding,
      channel: "github",
      url: "https://github.com/acme/api/issues/12",
    });
    store.addEdge(
      t.id,
      EdgeKind.refs,
      "https://claude.ai/code/artifact/abc",
      "you",
      "Design",
    );
    editStory(store, t.id, "## Next steps\n- story-next-0331");
    const item = taskItem(store.getTask(t.id)!);
    const sections = itemInfo(store, item, NOW, config());
    expect(sections.map((s) => s.title)).toEqual(["Task", "Source"]);
    const rows = sections.flatMap((s) => s.rows);
    // The thread it came from is a field; the attached link is not.
    expect(rows.filter((r) => r.open).map((r) => r.label)).toEqual(["url"]);
    expect(rows.some((r) => r.value.includes("claude.ai"))).toBe(false);
    expect(rows.some((r) => r.value.includes("story-next-0331"))).toBe(false);
    // Whether it keeps a story is a field.
    expect(rows.find((r) => r.label === "story")?.value).toMatch(
      /^(on|off) \(.+\); move story flips it, o,s reads it$/,
    );
  });
});

describe("project info", () => {
  beforeEach(() => {
    store = freshHome();
  });

  test("its docs are left to V", () => {
    const p = store.createProject({ name: "infra", tmuxSession: "infra" });
    store.addProjectEdge(p.id, "https://x.test/runbook", "you", "Runbook");
    const item: RailItem = {
      type: "project",
      key: `p${p.id}`,
      at: p.created_at,
      ...projectSummary(store, p),
    };
    const rows = itemInfo(store, item, NOW, config()).flatMap((s) => s.rows);
    expect(rows.some((r) => r.value.includes("x.test"))).toBe(false);
  });
});
