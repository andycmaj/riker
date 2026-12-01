import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { db, openDb, useDb } from "../src/db";
import {
  EDGES_BACKFILLED,
  edgeDrift,
  EdgeKind,
  REVIEW_LINK_BY,
  REVIEW_LINK_TITLE,
  syncEdges,
} from "../src/edges";
import * as store from "../src/store";
import { Kind } from "../src/types";
import { freshHome } from "./support/helpers";

beforeEach(() => freshHome());

type Row = {
  from_key: string;
  kind: string;
  to_key: string;
  note: string | null;
};

function edges(): Row[] {
  return db()
    .query(
      "SELECT from_key, kind, to_key, note FROM edges ORDER BY from_key, kind, to_key",
    )
    .all() as Row[];
}

function edgesOf(node: string): string[] {
  return edges()
    .filter((e) => e.from_key === node)
    .map((e) => `${e.kind} ${e.to_key}`);
}

function task(extra: Partial<store.NewTask> = {}) {
  return store.createTask({
    title: "t",
    kind: Kind.coding,
    channel: "owner",
    ...extra,
  });
}

describe("dual writes", () => {
  test("a task's thread is where it came from", () => {
    const t = task({
      threadKey: "slack:C1:1700000000.000100",
      url: "https://acme.slack.com/archives/C1/p1700000000000100",
    });
    expect(edgesOf(`task:${t.id}`)).toEqual([
      "came_from slack:C1:1700000000.000100",
    ]);
  });

  test("a PR its branch opened is the PR it works on", () => {
    const t = task({ threadKey: "github:Acme/App#3" });
    store.linkThread(t.id, "github:Acme/App#9");
    expect(edgesOf(`task:${t.id}`)).toEqual([
      "came_from github:acme/app#3",
      "works_on github:acme/app#9",
    ]);
  });

  test("a review asked in Slack reviews the PR, follows the ask, keeps the link", () => {
    const pr = "https://github.com/acme/app/pull/12";
    const t = task({ threadKey: "slack:D1:dm", url: pr });
    store.addTaskLink(t.id, pr, REVIEW_LINK_TITLE, REVIEW_LINK_BY);
    store.linkThread(t.id, "github:acme/app#12");
    store.linkThread(t.id, "slack:D1:1700000000.000200");
    expect(edgesOf(`task:${t.id}`)).toEqual([
      "came_from slack:D1:dm",
      "follows slack:D1:1700000000.000200",
      "refs github:acme/app#12",
      "reviews github:acme/app#12",
    ]);
  });

  test("a link is a refs edge with its title, and unlinking takes it off", () => {
    const t = task();
    store.addTaskLink(t.id, "https://docs.google.com/d/x/", "the spec", "you");
    expect(edges()).toEqual([
      {
        from_key: `task:${t.id}`,
        kind: EdgeKind.refs,
        to_key: "url:https://docs.google.com/d/x",
        note: "the spec",
      },
    ]);
    store.removeTaskLink(t.id, "https://docs.google.com/d/x/");
    expect(edges()).toEqual([]);
  });

  test("a project link is the project's refs edge", () => {
    const p = store.createProject({ name: "p", tmuxSession: "p" });
    store.addProjectLink(
      p.id,
      "https://www.notion.so/a-0123456789abcdef0123456789abcdef",
      "brief",
      "you",
    );
    expect(edgesOf(`project:${p.id}`)).toEqual([
      "refs notion:0123456789abcdef0123456789abcdef",
    ]);
    store.removeProjectLink(
      p.id,
      "https://www.notion.so/a-0123456789abcdef0123456789abcdef",
    );
    expect(edgesOf(`project:${p.id}`)).toEqual([]);
  });

  test("a URL changed moves its edge", () => {
    const t = task();
    store.updateTask(t.id, { url: "https://github.com/acme/app/pull/1" });
    expect(edgesOf(`task:${t.id}`)).toEqual(["works_on github:acme/app#1"]);
    store.updateTask(t.id, { url: "https://github.com/acme/app/pull/2" });
    expect(edgesOf(`task:${t.id}`)).toEqual(["works_on github:acme/app#2"]);
  });

  test("a PR Subject learns it is a PR and where it opens", () => {
    const t = task({ threadKey: "github:Acme/App#3" });
    const subject = () =>
      db()
        .query("SELECT type, url FROM subjects WHERE key = ?")
        .get("github:acme/app#3");
    expect(subject()).toEqual({
      type: "issue-or-pr",
      url: "https://github.com/Acme/App/issues/3",
    });
    store.updateTask(t.id, { url: "https://github.com/Acme/App/pull/3" });
    expect(subject()).toEqual({
      type: "pr",
      url: "https://github.com/Acme/App/pull/3",
    });
  });
});

// The edges every store write leaves are exactly what the legacy rows say:
// rebuilt from those rows alone, they come out the same.
describe("parity with the legacy tables", () => {
  function busyDay() {
    const p = store.createProject({ name: "p", tmuxSession: "p" });
    const a = task({
      threadKey: "github:acme/app#1",
      url: "https://github.com/acme/app/issues/1",
    });
    const b = task({
      threadKey: "slack:C1:1700000000.000100",
      projectId: p.id,
    });
    const review = "https://github.com/acme/app/pull/7";
    const c = task({ threadKey: "github:acme/app#7", url: review });
    store.addTaskLink(c.id, review, REVIEW_LINK_TITLE, REVIEW_LINK_BY);
    store.linkThread(a.id, "github:acme/app#2");
    store.linkThread(a.id, "github:other/lib#40");
    store.linkThread(b.id, "slack:D9:1700000000.000300");
    store.addTaskLink(
      b.id,
      "https://acme.slack.com/archives/C1/p1700000001000000?thread_ts=1700000000.000100",
      "same thread",
      "you",
    );
    store.addTaskLink(b.id, "/tmp/plan.md", null, "agent RIKER-0002");
    store.addTaskLink(a.id, "https://example.com/x", null, "you");
    store.removeTaskLink(a.id, "https://example.com/x");
    store.addProjectLink(p.id, "https://example.com/brief", "brief", "you");
    store.updateTask(b.id, {
      url: "https://acme.slack.com/archives/C1/p1700000000000100",
    });
    return { a, b, c, p };
  }

  test("store writes leave no drift", () => {
    busyDay();
    expect(edgeDrift(db())).toEqual({ extra: [], missing: [] });
  });

  test("rebuilt from the legacy rows, the edges are the same", () => {
    busyDay();
    const written = edges();
    db().exec("DELETE FROM edges");
    syncEdges(db());
    expect(edges()).toEqual(written);
  });

  test("a write behind the store's back shows as drift", () => {
    const { a } = busyDay();
    db()
      .query(
        "INSERT INTO task_threads (task_id, thread_key, linked_at) VALUES (?, ?, ?)",
      )
      .run(a.id, "github:acme/app#99", new Date().toISOString());
    db()
      .query("DELETE FROM task_links WHERE task_id = ?")
      .run(a.id + 1);
    const drift = edgeDrift(db());
    expect(drift.missing).toEqual([`task:${a.id} works_on github:acme/app#99`]);
    expect(drift.extra.length).toBeGreaterThan(0);
  });
});

describe("backfill", () => {
  test("a database from before edges gets them once, at open", () => {
    const file = join(process.env.RIKER_HOME!, "old.db");
    const old = openDb(file);
    old.exec("DROP TABLE edges; DROP TABLE subjects");
    old.query("DELETE FROM kv WHERE key = ?").run(EDGES_BACKFILLED);
    old
      .query(
        "INSERT INTO tasks (title, kind, channel, thread_key, url, created_at, updated_at) VALUES ('t', 'coding', 'github', 'github:acme/app#5', 'https://github.com/acme/app/pull/5', '2026-01-01', '2026-01-01')",
      )
      .run();
    old
      .query(
        "INSERT INTO task_links (task_id, url, title, added_by, created_at) VALUES (1, 'https://example.com', 'x', 'you', '2026-01-02')",
      )
      .run();
    old.close();

    const reopened = openDb(file);
    useDb(reopened);
    expect(edgesOf("task:1")).toEqual([
      "came_from github:acme/app#5",
      "refs url:https://example.com",
      "works_on github:acme/app#5",
    ]);
    expect(edgeDrift(reopened)).toEqual({ extra: [], missing: [] });

    // Once: an edge taken away by hand stays away on the next open.
    reopened.exec("DELETE FROM edges");
    reopened.close();
    const again = openDb(file);
    expect(again.query("SELECT COUNT(*) AS n FROM edges").get()).toEqual({
      n: 0,
    });
    again.close();
  });
});

// Every write to a legacy table goes through the store, which keeps the
// edges in step; one anywhere else drifts.
test("only the store writes the legacy tables", () => {
  const root = join(import.meta.dir, "../..");
  const allowed = new Set(["core/src/store.ts", "core/src/migrate-home.ts"]);
  const write =
    /\b(INSERT\s+(OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+(task_threads|task_links|project_links)\b/i;
  const offenders: string[] = [];
  for (const pkg of readdirSync(root)) {
    const src = join(root, pkg, "src");
    let files: string[] = [];
    try {
      files = readdirSync(src, { recursive: true }) as string[];
    } catch {
      continue;
    }
    for (const f of files) {
      if (!/\.tsx?$/.test(f) || allowed.has(`${pkg}/src/${f}`)) {
        continue;
      }
      if (write.test(readFileSync(join(src, f), "utf8"))) {
        offenders.push(`${pkg}/src/${f}`);
      }
    }
  }
  expect(offenders).toEqual([]);
});

describe("routing and holding read edges", () => {
  test("a message on a PR finds the task that holds it, however its repo is cased", () => {
    const t = task({ url: "https://github.com/Acme/App/pull/4" });
    expect(store.openTaskForThread("github:acme/app#4")?.id).toBe(t.id);
    expect(store.openTaskForThread("github:ACME/APP#4")?.id).toBe(t.id);
  });

  test("a link routes nothing", () => {
    const t = task();
    store.addTaskLink(t.id, "https://github.com/acme/app/pull/4", null, "you");
    expect(store.openTaskForThread("github:acme/app#4")).toBeNull();
    expect(store.holderOf("github:acme/app#4")).toBeNull();
  });

  test("reviewing a PR replaces working on it, and back", () => {
    const t = task();
    const pr = "https://github.com/acme/app/pull/4";
    expect(store.addEdge(t.id, EdgeKind.worksOn, pr, "you")).toBeNull();
    expect(store.addEdge(t.id, EdgeKind.reviews, pr, "you")).toBeNull();
    expect(edgesOf(`task:${t.id}`)).toEqual([
      "refs github:acme/app#4",
      "reviews github:acme/app#4",
    ]);
    expect(store.addEdge(t.id, EdgeKind.worksOn, pr, "you")).toBeNull();
    expect(edgesOf(`task:${t.id}`)).toEqual(["works_on github:acme/app#4"]);
    expect(edgeDrift(db())).toEqual({ extra: [], missing: [] });
  });

  test("a held PR is refused to another open task, by either kind", () => {
    const a = task();
    const b = task();
    const pr = "https://github.com/acme/app/pull/4";
    store.addEdge(a.id, EdgeKind.reviews, pr, "triage review");
    expect(store.addEdge(b.id, EdgeKind.worksOn, pr, "you")?.heldBy.id).toBe(
      a.id,
    );
    expect(
      store.addEdge(b.id, EdgeKind.follows, "github:acme/app#4", "you")?.heldBy
        .id,
    ).toBe(a.id);
    // Not a hold: anyone may keep a link to it.
    expect(store.addEdge(b.id, EdgeKind.refs, pr, "you")).toBeNull();
  });
});
