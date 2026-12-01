import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { db, openDb, useDb } from "../src/db";
import {
  EDGES_BACKFILLED,
  edgeDrift,
  EdgeKind,
  MENTIONS_BACKFILLED,
  REVIEW_LINK_BY,
  REVIEW_LINK_TITLE,
  syncEdges,
} from "../src/edges";
import { relatedText, taskLine } from "../src/lookup";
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
    store.addEdge(t.id, EdgeKind.follows, "github:Acme/App#9", "riker");
    expect(edgesOf(`task:${t.id}`)).toEqual([
      "came_from github:acme/app#3",
      "works_on github:acme/app#9",
    ]);
  });

  test("a review asked in Slack reviews the PR, follows the ask, keeps the link", () => {
    const pr = "https://github.com/acme/app/pull/12";
    const t = task({ threadKey: "slack:D1:dm", url: pr });
    store.addEdge(t.id, EdgeKind.refs, pr, REVIEW_LINK_BY, REVIEW_LINK_TITLE);
    store.addEdge(t.id, EdgeKind.follows, "github:acme/app#12", "riker");
    store.addEdge(
      t.id,
      EdgeKind.follows,
      "slack:D1:1700000000.000200",
      "riker",
    );
    expect(edgesOf(`task:${t.id}`)).toEqual([
      "came_from slack:D1:dm",
      "follows slack:D1:1700000000.000200",
      "refs github:acme/app#12",
      "reviews github:acme/app#12",
    ]);
  });

  test("a link is a refs edge with its title, and unlinking takes it off", () => {
    const t = task();
    store.addEdge(
      t.id,
      EdgeKind.refs,
      "https://docs.google.com/d/x/",
      "you",
      "the spec",
    );
    expect(edges()).toEqual([
      {
        from_key: `task:${t.id}`,
        kind: EdgeKind.refs,
        to_key: "url:https://docs.google.com/d/x",
        note: "the spec",
      },
    ]);
    store.removeEdge(t.id, EdgeKind.refs, "https://docs.google.com/d/x/");
    expect(edges()).toEqual([]);
  });

  test("a project link is the project's refs edge", () => {
    const p = store.createProject({ name: "p", tmuxSession: "p" });
    store.addProjectEdge(
      p.id,
      "https://www.notion.so/a-0123456789abcdef0123456789abcdef",
      "you",
      "brief",
    );
    expect(edgesOf(`project:${p.id}`)).toEqual([
      "refs notion:0123456789abcdef0123456789abcdef",
    ]);
    store.removeProjectEdge(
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
    store.addEdge(
      c.id,
      EdgeKind.refs,
      review,
      REVIEW_LINK_BY,
      REVIEW_LINK_TITLE,
    );
    store.addEdge(a.id, EdgeKind.follows, "github:acme/app#2", "riker");
    store.addEdge(a.id, EdgeKind.follows, "github:other/lib#40", "riker");
    store.addEdge(
      b.id,
      EdgeKind.follows,
      "slack:D9:1700000000.000300",
      "riker",
    );
    store.addEdge(
      b.id,
      EdgeKind.refs,
      "https://acme.slack.com/archives/C1/p1700000001000000?thread_ts=1700000000.000100",
      "you",
      "same thread",
    );
    store.addEdge(
      b.id,
      EdgeKind.refs,
      "/tmp/plan.md",
      "agent RIKER-0002",
      null,
    );
    store.addEdge(a.id, EdgeKind.refs, "https://example.com/x", "you", null);
    store.removeEdge(a.id, EdgeKind.refs, "https://example.com/x");
    store.addProjectEdge(p.id, "https://example.com/brief", "you", "brief");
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
    store.addEdge(
      t.id,
      EdgeKind.refs,
      "https://github.com/acme/app/pull/4",
      "you",
      null,
    );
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

describe("mentions", () => {
  const pr = "https://github.com/Acme/App/pull/40";
  let n = 0;

  function message(threadKey: string, body: string, extra = {}) {
    n++;
    return store.insertMessage({
      channel: "slack",
      externalId: `m${n}`,
      threadKey,
      author: "U3",
      authorName: "Priya",
      title: "#payments",
      body,
      receivedAt: `2026-11-0${n}T12:00:00.000Z`,
      ...extra,
    })!;
  }

  function evidence(from: string, to: string): unknown {
    const row = db()
      .query(
        "SELECT evidence FROM edges WHERE from_key = ? AND kind = 'mentions' AND to_key = ?",
      )
      .get(from, to) as { evidence: string } | null;
    return row && JSON.parse(row.evidence);
  }

  beforeEach(() => {
    n = 0;
  });

  test("a message's links are mentions from its thread, read at ingest", () => {
    const m = message(
      "slack:C9:1700000000.000100",
      `look at <${pr}|#40>, the spec https://notion.so/Spec-0123456789abcdef0123456789abcdef and ![shot](https://github.com/user-attachments/assets/abc) https://example.com/a.png`,
    );
    expect(edgesOf("slack:C9:1700000000.000100")).toEqual([
      "mentions github:acme/app#40",
      "mentions notion:0123456789abcdef0123456789abcdef",
    ]);
    expect(store.subject("github:acme/app#40")).toMatchObject({
      type: "pr",
      url: pr,
    });
    expect(store.subject("slack:C9:1700000000.000100")).toMatchObject({
      type: "thread",
    });
    expect(store.mentionedBy([m.id]).map((s) => s.key)).toEqual([
      "github:acme/app#40",
      "notion:0123456789abcdef0123456789abcdef",
    ]);
  });

  test("a PR body naming itself mentions nothing; its title names the Subject", () => {
    message("github:Acme/App#40", `closes #3, see ${pr}/files`, {
      channel: "github",
      subjectTitle: "speed up export",
    });
    expect(edgesOf("github:acme/app#40")).toEqual([]);
    expect(store.subject("github:acme/app#40")?.title).toBe("speed up export");
  });

  test("one edge per pair, keeping every message that said it and the first time", () => {
    const a = message("slack:D1:dm", `can you look at ${pr}?`);
    const b = message("slack:D1:dm", `and https://github.com/acme/app/pull/41`);
    const c = message("slack:D1:dm", `ping on ${pr}`);
    expect(evidence("slack:D1:dm", "github:acme/app#40")).toEqual({
      messages: [a.id, c.id],
    });
    const at = db()
      .query("SELECT at FROM edges WHERE to_key = 'github:acme/app#40'")
      .get();
    expect(at).toEqual({ at: a.received_at });
    // What one message linked, though the DM has mentioned two PRs.
    expect(store.mentionedBy([b.id]).map((s) => s.key)).toEqual([
      "github:acme/app#41",
    ]);
    expect(store.mentionedBy([a.id, b.id]).map((s) => s.key)).toEqual([
      "github:acme/app#40",
      "github:acme/app#41",
    ]);
  });

  test("mentions route nothing, hold nothing, and leave no drift", () => {
    const t = task({ threadKey: "slack:C9:1700000000.000100" });
    message("slack:C9:1700000000.000100", `review ${pr} please`);
    expect(store.openTaskForThread("github:acme/app#40")).toBeNull();
    expect(store.holderOf("github:acme/app#40")).toBeNull();
    const other = task();
    expect(store.addEdge(other.id, EdgeKind.worksOn, pr, "you")).toBeNull();
    expect(edgeDrift(db())).toEqual({ extra: [], missing: [] });
    syncEdges(db());
    expect(edgesOf("slack:C9:1700000000.000100")).toEqual([
      "mentions github:acme/app#40",
    ]);
    expect(edgesOf(`task:${t.id}`)).toEqual([
      "came_from slack:C9:1700000000.000100",
    ]);
  });

  test("a database with messages from before mentions gets them once, at open", () => {
    const file = join(process.env.RIKER_HOME!, "old.db");
    const old = openDb(file);
    old.query("DELETE FROM kv WHERE key = ?").run(MENTIONS_BACKFILLED);
    old
      .query(
        `INSERT INTO messages (channel, external_id, thread_key, author, author_name, title, body, received_at)
         VALUES ('slack', 'x1', 'slack:C9:1.0', 'U3', 'Priya', 't', ?, '2026-01-01')`,
      )
      .run(`see ${pr}`);
    old.close();
    const reopened = openDb(file);
    useDb(reopened);
    expect(edgesOf("slack:C9:1.0")).toEqual(["mentions github:acme/app#40"]);
    reopened.exec("DELETE FROM edges WHERE kind = 'mentions'");
    reopened.close();
    const again = openDb(file);
    useDb(again);
    expect(edgesOf("slack:C9:1.0")).toEqual([]);
  });
});

describe("what a task has, and what a Subject reaches", () => {
  const pr = "https://github.com/acme/app/pull/40";

  test("a task's Subjects, each once with every kind it has", () => {
    const t = task({ threadKey: "github:acme/app#40" });
    store.addEdge(t.id, EdgeKind.worksOn, pr, "you");
    store.addEdge(
      t.id,
      EdgeKind.refs,
      "https://docs.example.com/plan",
      "you",
      "the plan",
    );
    expect(
      store
        .subjectsOfTask(t.id)
        .map((s) => [s.subject.key, s.kinds, s.note, s.subject.type]),
    ).toEqual([
      ["github:acme/app#40", ["came_from", "works_on"], null, "pr"],
      ["url:https://docs.example.com/plan", ["refs"], "the plan", "doc"],
    ]);
  });

  test("related walks two edges either way, nearest first", () => {
    const holder = task({ title: "ship export" });
    store.addEdge(holder.id, EdgeKind.worksOn, pr, "you");
    store.addEdge(
      holder.id,
      EdgeKind.refs,
      "https://docs.example.com/plan",
      "you",
      null,
    );
    task({ title: "the ask", threadKey: "slack:C9:2.0" });
    store.insertMessage({
      channel: "slack",
      externalId: "s1",
      threadKey: "slack:C9:2.0",
      author: "U3",
      authorName: "Priya",
      title: "#payments",
      body: `can someone look at ${pr} and https://github.com/acme/app/issues/3`,
      receivedAt: "2026-11-01T12:00:00.000Z",
    });
    // Three edges out: past the cap.
    const far = task({ title: "far", threadKey: "github:acme/app#3" });
    store.addEdge(
      far.id,
      EdgeKind.refs,
      "https://far.example.com",
      "you",
      null,
    );

    const found = store.related(pr);
    expect(found.start?.key).toBe("github:acme/app#40");
    expect(found.tasks.map((t) => [t.title, t.hops])).toEqual([
      ["ship export", 1],
      ["the ask", 2],
    ]);
    expect(found.subjects.map((s) => [s.key, s.hops])).toEqual([
      ["slack:C9:2.0", 1],
      ["github:acme/app#3", 2],
      ["url:https://docs.example.com/plan", 2],
    ]);
    expect(store.related(pr, 3).tasks.map((t) => t.title)).toContain("far");
  });

  test("a URL nothing has is reached by nothing", () => {
    expect(store.related("https://nowhere.example.com")).toEqual({
      start: null,
      tasks: [],
      subjects: [],
    });
  });
});

test("related reads as lines: the start, its tasks, its Subjects", () => {
  const t = task({ title: "ship export" });
  store.addEdge(
    t.id,
    EdgeKind.worksOn,
    "https://github.com/acme/app/pull/40",
    "you",
  );
  expect(relatedText("https://github.com/acme/app/pull/40/files")).toBe(
    [
      "github:acme/app#40",
      "Tasks:",
      `- 1 hop: ${taskLine(store.getTask(t.id)!)}`,
    ].join("\n"),
  );
  expect(relatedText("github:acme/app#9")).toBe(
    "github:acme/app#9: not a Subject Riker has seen",
  );
});
