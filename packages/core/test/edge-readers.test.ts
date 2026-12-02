// What reads a task's or project's links and threads reads its edges:
// each test empties task_threads, task_links and project_links behind the
// store's back where it can, so a reader still on them shows nothing.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { codingBrief } from "../src/agents";
import { db, migrate } from "../src/db";
import { sessionLinks } from "../src/digests";
import { edgeDrift, EdgeKind, REVIEW_LINK_BY } from "../src/edges";
import { Engine } from "../src/engine";
import { linkPr, unreadFeedback } from "../src/feedback";
import { projectContext, projectDetail, taskDetail } from "../src/lookup";
import { applyProjectDoc, renderProjectDoc } from "../src/project-doc";
import * as store from "../src/store";
import { Kind, SessionKind } from "../src/types";
import { config, freshHome, testConfig } from "./support/helpers";

let engine: Engine;
beforeEach(() => {
  freshHome();
  engine = new Engine({ config: testConfig() });
});
afterEach(() => engine.stop());

function dropLegacy(): void {
  db().exec(
    "DELETE FROM task_threads; DELETE FROM task_links; DELETE FROM project_links",
  );
}

function codingTask(extra: Partial<store.NewTask> = {}) {
  const t = store.createTask({
    title: "Export drops transfers",
    kind: Kind.coding,
    channel: "owner",
    repo: "acme/ledger",
    ...extra,
  });
  store.createSession({
    id: `s${t.id}`,
    taskId: t.id,
    kind: SessionKind.tmux,
    cwd: "/w",
    startedBy: "owner",
  });
  return t;
}

let seq = 0;
function onThread(threadKey: string, body: string, at?: string) {
  seq++;
  return store.insertMessage({
    channel: "github",
    externalId: `m:${seq}`,
    threadKey,
    author: "erin",
    authorName: "erin",
    title: threadKey,
    body,
    receivedAt: at ?? new Date(Date.now() + seq * 1000).toISOString(),
  })!;
}

describe("feedback", () => {
  test("a PR's messages reach the task that holds it, however GitHub cased its repo", () => {
    const t = codingTask({ threadKey: "slack:C1:1700000000.000100" });
    linkPr(t.id, "https://github.com/acme/ledger/pull/230");
    dropLegacy();
    const m = onThread("github:Acme/Ledger#230", "Please add a test");
    expect(m.subject_key).toBe("github:acme/ledger#230");
    expect(unreadFeedback(t.id).map((x) => x.body)).toEqual([
      "Please add a test",
    ]);
  });

  test("a PR it reviews is heard with no thread of its own; where it came from, only since its agent started", () => {
    const t = codingTask({
      threadKey: "slack:C1:1700000000.000100",
      url: "https://github.com/acme/api/pull/40",
    });
    store.addEdge(
      t.id,
      EdgeKind.reviews,
      "https://github.com/acme/api/pull/40",
      REVIEW_LINK_BY,
    );
    onThread("slack:C1:1700000000.000100", "the ask", "2020-01-01T00:00:00Z");
    onThread("github:acme/api#40", "CI failed");
    onThread("slack:C1:1700000000.000100", "any news?");
    expect(unreadFeedback(t.id).map((x) => x.body)).toEqual([
      "CI failed",
      "any news?",
    ]);
  });

  test("a message stored without its Subject gets it when the database opens", () => {
    const m = onThread("github:Acme/Ledger#7", "old");
    const odd = onThread("custom thread", "unparsed");
    db().exec("UPDATE messages SET subject_key = NULL");
    migrate(db());
    expect(store.getMessage(m.id)!.subject_key).toBe("github:acme/ledger#7");
    expect(store.getMessage(odd.id)!.subject_key).toBe("custom thread");
  });
});

describe("links in briefs and details", () => {
  test("a task's links are its refs edges", () => {
    const t = codingTask();
    store.addEdge(
      t.id,
      EdgeKind.refs,
      "https://example.com/spec",
      "you",
      "spec",
    );
    dropLegacy();
    expect(store.linksForTask(t.id).map((l) => l.url)).toEqual([
      "https://example.com/spec",
    ]);
    const line = '- refs url:https://example.com/spec "spec"';
    expect(taskDetail(t)).toContain(line);
    expect(codingBrief(config(), t)).toContain(line);
  });

  test("a project's docs are its refs edges, in its brief, detail and file", () => {
    const p = store.createProject({ name: "Ledger", tmuxSession: "ledger" });
    store.updateProject(p.id, { brief: "Ship it." });
    store.addProjectEdge(p.id, "https://example.com/plan", "you", "the plan");
    const t = codingTask({ projectId: p.id });
    dropLegacy();
    const line = "the plan https://example.com/plan";
    expect(projectContext(t)).toContain(line);
    expect(projectDetail(store.getProject(p.id)!)).toContain(`- ${line}`);
    expect(renderProjectDoc(store.getProject(p.id)!, config())).toContain(
      `## Docs\n- ${line}`,
    );
  });

  test("a doc line names the same doc as a link spelled another way", () => {
    const p = store.createProject({ name: "Ledger", tmuxSession: "ledger" });
    store.addProjectEdge(p.id, "https://Example.com/plan/", "you", "the plan");
    const text = renderProjectDoc(store.getProject(p.id)!, config()).replace(
      "https://example.com/plan",
      "https://EXAMPLE.com/plan/",
    );
    expect(applyProjectDoc(testConfig(), p.id, text, "you")).toBe("");
    expect(store.linksForProject(p.id)).toHaveLength(1);
  });

  test("a session's docs leave out its PR, however the link spelled it", () => {
    const t = codingTask();
    linkPr(t.id, "https://github.com/acme/ledger/pull/230");
    store.addEdge(
      t.id,
      EdgeKind.refs,
      "https://github.com/acme/ledger/pull/230/files",
      "you",
      "the diff",
    );
    store.addEdge(t.id, EdgeKind.refs, "https://example.com/notes", "you");
    const links = sessionLinks(store.getTask(t.id)!, null);
    expect(links.docs).toEqual([
      { url: "https://example.com/notes", title: null },
    ]);
  });
});

describe("threads a task was given", () => {
  test("are its follows and works_on edges, beside what it came from and its URL", () => {
    const t = codingTask({
      threadKey: "slack:C1:1700000000.000100",
      url: "https://github.com/acme/api/pull/40",
    });
    store.addEdge(t.id, EdgeKind.follows, "slack:D9:1700000000.000300", "you");
    linkPr(t.id, "https://github.com/acme/ledger/pull/230");
    dropLegacy();
    expect(store.linkedThreads(t.id)).toEqual([
      "slack:D9:1700000000.000300",
      "github:acme/ledger#230",
    ]);
  });

  test("unlinking a PR thread ends the work on it, unless the task's own URL is that PR", () => {
    const own = "https://github.com/acme/api/pull/40";
    const t = codingTask({ url: own });
    linkPr(t.id, "https://github.com/acme/ledger/pull/230");
    store.addEdge(t.id, EdgeKind.follows, "github:Acme/API#40", "you");
    expect(store.unlinkSubject(t.id, "github:acme/ledger#230")).toBe(true);
    expect(store.removeEdge(t.id, EdgeKind.follows, own)).toBe(true);
    expect(store.edgesOfTask(t.id).map((e) => `${e.kind} ${e.to_key}`)).toEqual(
      ["works_on github:acme/api#40"],
    );
    expect(store.unlinkSubject(t.id, own)).toBe(false);
  });
});

describe("undo", () => {
  test("unlinking by another spelling, then undo, puts the one link back", async () => {
    const t = engine.desk.newTask("Plan", Kind.general);
    engine.desk.link(t.id, "https://Example.com/doc/", "doc", "you");
    expect(engine.desk.unlink(t.id, "https://example.com/doc")).toBe(true);
    expect(store.linksForTask(t.id)).toEqual([]);
    await engine.desk.undo();
    expect(
      store.linksForTask(t.id).map((l) => [l.url, l.title, l.added_by]),
    ).toEqual([["https://example.com/doc", "doc", "you"]]);
  });
});

describe("writes are edges first, mirrored", () => {
  test("unlinking the review mark ends the review; the task's own PR is worked on again", () => {
    const pr = "https://github.com/acme/api/pull/40";
    const t = codingTask({ url: pr });
    store.addEdge(t.id, EdgeKind.reviews, pr, REVIEW_LINK_BY);
    const kinds = () =>
      store.edgesOfTask(t.id).map((e) => `${e.kind} ${e.to_key}`);
    expect(kinds()).toEqual([
      "reviews github:acme/api#40",
      "refs github:acme/api#40",
    ]);
    expect(store.removeEdge(t.id, EdgeKind.refs, `${pr}/files`)).toBe(true);
    expect(kinds()).toEqual(["works_on github:acme/api#40"]);
    expect(edgeDrift(db())).toEqual({ extra: [], missing: [] });
  });

  test("following a PR the task reviews changes nothing", () => {
    const pr = "https://github.com/acme/api/pull/40";
    const t = codingTask();
    store.addEdge(t.id, EdgeKind.reviews, pr, REVIEW_LINK_BY);
    const before = store.edgesOfTask(t.id);
    store.addEdge(t.id, EdgeKind.follows, "github:Acme/API#40", "triage");
    expect(store.edgesOfTask(t.id)).toEqual(before);
  });

  test("working on a PR the task reviewed takes the review mark off", () => {
    const pr = "https://github.com/acme/api/pull/40";
    const t = codingTask();
    store.addEdge(t.id, EdgeKind.reviews, pr, REVIEW_LINK_BY);
    store.addEdge(t.id, EdgeKind.worksOn, pr, "agent");
    expect(store.edgesOfTask(t.id).map((e) => e.kind)).toEqual(["works_on"]);
    expect(store.linksForTask(t.id)).toEqual([]);
    expect(edgeDrift(db())).toEqual({ extra: [], missing: [] });
  });

  test("a link said again by another spelling is one link, with the new title", () => {
    const t = codingTask();
    store.addEdge(t.id, EdgeKind.refs, "https://example.com/a/", "you", "a");
    store.addEdge(t.id, EdgeKind.refs, "HTTPS://example.com/a", "you", "A");
    expect(store.linksForTask(t.id).map((l) => [l.url, l.title])).toEqual([
      ["https://example.com/a", "A"],
    ]);
    expect(db().query("SELECT COUNT(*) AS n FROM task_links").get()).toEqual({
      n: 1,
    });
  });
});
