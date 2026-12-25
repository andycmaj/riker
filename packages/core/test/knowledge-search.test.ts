import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasKnowledgeFts, openDb } from "../src/db";
import { filedThisSession } from "../src/digests";
import { normalize, type Embedder } from "../src/embed";
import { handleDone } from "../src/hooks";
import { knowledgeHints, knowledgeSection } from "../src/knowledge";
import {
  closePairs,
  ftsQuery,
  liveVectors,
  relatedKnowledge,
  searchKnowledge,
  similarKnowledge,
} from "../src/knowledge-search";
import { sessionStarted } from "../src/lifecycle";
import { type Store, taskRef } from "../src/store";
import { Kind, SessionKind } from "../src/types";
import { advanceClock, frozenClock } from "./support/clock";
import { config, freshHome } from "./support/helpers";
import { testSeams, useEmbedder } from "./support/seams";

let store: Store;

frozenClock();

// A stand-in model: words in buckets, so texts sharing words are close and
// a few words count as one (what a real model does for meaning).
const SAME: Record<string, string> = {
  downtime: "outage",
  outages: "outage",
  pushes: "push",
  rejected: "403",
};
let embeds = 0;
const fake: Embedder = {
  name: "fake-1",
  dim: 64,
  queryPrefix: "",
  async embed(text) {
    embeds++;
    const v = new Float32Array(64);
    for (const raw of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
      const w = SAME[raw] ?? raw;
      let h = 0;
      for (const c of w) {
        h = (h * 31 + c.charCodeAt(0)) >>> 0;
      }
      v[h % 64] += 1;
    }
    return normalize(v);
  },
};

const byNumber = (a: number, b: number) => a - b;

const add = (topic: string, title: string, body: string, author = "agent") =>
  store.addKnowledge(topic, title, body, author);

describe("keyword search", () => {
  beforeEach(() => {
    store = freshHome();
  });

  test("any word may match; retired entries stay out", async () => {
    const both = add(
      "ci",
      "merge queue reset",
      "the queue resets on a red run",
    );
    const one = add("ci", "runner pools", "pools scale from zero");
    const gone = add("ci", "merge queue old", "queue facts no longer true");
    store.retireKnowledge(gone.id, "wrong");
    const { hits, semantic } = await searchKnowledge(
      store,
      testSeams(),
      "merge queue pools",
    );
    expect(semantic).toBe(false);
    expect(hits.map((h) => h.entry.id).sort(byNumber)).toEqual([
      both.id,
      one.id,
    ]);
    expect(hits.every((h) => h.keyword && h.similarity === null)).toBe(true);
  });

  test("a word nothing has does not hide the words something has", async () => {
    const e = add("ci", "windows runner image", "built nightly");
    const { hits } = await searchKnowledge(
      store,
      testSeams(),
      "windows runner image build pnpm",
    );
    expect(hits.map((h) => h.entry.id)).toEqual([e.id]);
  });

  test("hyphens, colons and quotes are words, not query syntax", async () => {
    const e = add("kafka", "dev-int ACLs", 'limit is 1500 "per env"');
    expect(ftsQuery('dev-int: "acl" OR')).toBe('"dev-int" OR "acl" OR "or"');
    expect(
      (await searchKnowledge(store, testSeams(), "dev-int")).hits[0].entry.id,
    ).toBe(e.id);
    expect(
      (await searchKnowledge(store, testSeams(), '"per env" NOT')).hits[0].entry
        .id,
    ).toBe(e.id);
    expect(
      (await searchKnowledge(store, testSeams(), "mock-main")).hits,
    ).toEqual([]);
    expect((await searchKnowledge(store, testSeams(), "- : *")).hits).toEqual(
      [],
    );
  });

  test("the index follows merges: the merged entry is found, the old ones are not", async () => {
    const a = add("nx", "task-stats overcounts", "about 23% more");
    const b = add("nx", "task-stats overcounts too", "DTE counted twice");
    const merged = add("nx", "task-stats counts DTE twice", "the reason");
    store.retireKnowledge(a.id, `merged into #${merged.id}`, merged.id);
    store.retireKnowledge(b.id, `merged into #${merged.id}`, merged.id);
    const { hits } = await searchKnowledge(store, testSeams(), "task-stats");
    expect(hits.map((h) => h.entry.id)).toEqual([merged.id]);
  });
});

describe("an existing database gets the keyword index", () => {
  test("entries written before the index are in it", () => {
    const file = join(mkdtempSync(join(tmpdir(), "riker-fts-")), "riker.db");
    const first = openDb(file);
    first.exec(
      "DROP TRIGGER hub_fts_insert; DROP TRIGGER hub_fts_delete; DROP TRIGGER hub_fts_update; DROP TABLE hub_fts",
    );
    first
      .query(
        "INSERT INTO hub (topic, title, body, author, created_at) VALUES ('t', 'gateway 403', 'a proxy', 'a', '2026-01-01')",
      )
      .run();
    first.close();
    const again = openDb(file);
    expect(hasKnowledgeFts(again)).toBe(true);
    const row = again
      .query("SELECT rowid FROM hub_fts WHERE hub_fts MATCH 'gateway'")
      .get();
    expect(row).not.toBeNull();
    again.close();
  });
});

describe("search by meaning", () => {
  beforeEach(() => {
    store = freshHome();
    useEmbedder(fake);
    embeds = 0;
  });

  test("finds an entry in other words, and says nothing for an unrelated query", async () => {
    const outage = add("ci", "Actions outage", "outage");
    add("tauri", "signing certificates", "leaf certs last three days");
    const { hits, semantic } = await searchKnowledge(
      store,
      testSeams(),
      "downtime",
    );
    expect(semantic).toBe(true);
    expect(hits).toHaveLength(1);
    expect(hits[0].entry.id).toBe(outage.id);
    expect(hits[0].keyword).toBe(false);
    expect(hits[0].similarity).toBeGreaterThan(0.55);
    expect(
      (await searchKnowledge(store, testSeams(), "kubernetes helm chart")).hits,
    ).toEqual([]);
  });

  test("vectors are made once, again only for an entry whose text changed", async () => {
    add("a", "one", "x");
    add("b", "two", "y");
    await liveVectors(store, fake);
    expect(embeds).toBe(2);
    await liveVectors(store, fake);
    expect(embeds).toBe(2);
    const other = { ...fake, name: "fake-2" };
    await liveVectors(store, other);
    expect(embeds).toBe(4);
  });

  test("a search makes at most maxNew vectors, newest first", async () => {
    for (let i = 0; i < 4; i++) {
      add("t", `entry ${i}`, "body");
    }
    const vectors = await liveVectors(store, fake, 2);
    expect(vectors.size).toBe(2);
    const newest = store
      .listKnowledge()
      .slice(-2)
      .map((e) => e.id);
    expect([...vectors.keys()].sort(byNumber)).toEqual(newest.sort(byNumber));
  });

  test("close entries match, related ones are found, pairs are listed", async () => {
    const a = add(
      "riker",
      "git push 403 was the proxy",
      "pushes rejected by gateway",
    );
    const b = add("riker", "git push rejected: proxy", "gateway 403 on push");
    const c = add("tilt", "slot labels", "tilt slots by namespace");
    const close = await similarKnowledge(
      store,
      testSeams(),
      "git push 403 gateway proxy",
      {
        min: 0.7,
      },
    );
    expect(close.map((m) => m.entry.id).sort(byNumber)).toEqual(
      [a.id, b.id].sort(byNumber),
    );
    const related = await relatedKnowledge(store, testSeams(), a.id);
    expect(related[0].entry.id).toBe(b.id);
    expect(related.map((m) => m.entry.id)).not.toContain(c.id);
    const pairs = await closePairs(store, testSeams(), { min: 0.7 });
    expect(pairs).toHaveLength(1);
    expect([pairs[0].a, pairs[0].b].sort(byNumber)).toEqual(
      [a.id, b.id].sort(byNumber),
    );
  });
});

describe("done does not file again what the session already added", () => {
  let n = 0;
  function session(taskId: number) {
    const id = `sess-${++n}`;
    sessionStarted(store, {
      id,
      taskId,
      kind: SessionKind.tmux,
      cwd: "/w",
      startedBy: "owner",
    });
    return { taskId, sessionId: id };
  }

  function codingTask() {
    store = freshHome({ journal: { enabled: true }, story: { enabled: true } });
    const project = store.createProject({ name: "P", tmuxSession: "p" });
    return store.createTask({
      title: "Look into runner queues",
      kind: Kind.coding,
      channel: "github",
      projectId: project.id,
    });
  }

  async function done(
    env: { taskId: number; sessionId: string },
    learned: string[],
  ) {
    const task = store.getTask(env.taskId)!;
    const filed = await filedThisSession(
      store,
      testSeams(),
      task,
      store.getSession(env.sessionId),
      learned,
    );
    handleDone(
      store,
      env,
      { summary: "s", digest: { learned, filed } },
      undefined,
      config(),
    );
    return store.latestDigest(task.id)!;
  }

  test("the same words: the line points at the entry knowledge add made", async () => {
    useEmbedder(null);
    const task = codingTask();
    const env = session(task.id);
    const ref = taskRef(task.id);
    const added = add(
      "app ci",
      "xlarge runner queue is cold start",
      "the xlarge runner queue is cold start, not the pool cap. Measured 2026-12-01.",
      `agent ${ref}`,
    );
    const d = await done(env, [
      "knowledge:app ci: the xlarge runner queue is cold start, not the pool cap.",
    ]);
    expect(JSON.parse(d.knowledge)).toEqual([added.id]);
    expect(d.learned).toBe(
      `(Knowledge #${added.id}) the xlarge runner queue is cold start, not the pool cap.`,
    );
    expect(store.listKnowledge()).toHaveLength(1);
  });

  test("other words, same meaning: the model matches it", async () => {
    useEmbedder(fake);
    const task = codingTask();
    const env = session(task.id);
    const added = add(
      "riker-repo",
      "git push 403 was gateway",
      "pushes rejected with 403 by gateway",
      `agent ${taskRef(task.id)}`,
    );
    const d = await done(env, [
      "knowledge:riker-repo: git push rejected 403 by gateway",
    ]);
    expect(JSON.parse(d.knowledge)).toEqual([added.id]);
    expect(store.listKnowledge()).toHaveLength(1);
  });

  test("a new fact, or one filed in an earlier session, is written", async () => {
    useEmbedder(fake);
    const task = codingTask();
    const ref = taskRef(task.id);
    const earlier = add(
      "ci",
      "runner queue cold start",
      "min 0",
      `agent ${ref}`,
    );
    // The entry above predates this session.
    advanceClock(5);
    const env = session(task.id);
    const d = await done(env, [
      "knowledge:ci: runner queue cold start",
      "knowledge:tilt: slot labels come from the namespace",
    ]);
    const ids = JSON.parse(d.knowledge) as number[];
    expect(ids).toHaveLength(2);
    expect(ids).not.toContain(earlier.id);
    expect(store.listKnowledge()).toHaveLength(3);
  });
});

describe("the doc pass hears what the index knows", () => {
  beforeEach(() => {
    store = freshHome();
    useEmbedder(fake);
  });

  test("replaces and close pairs are facts on both entries", async () => {
    const old = add("nx", "per-run lists miss DTE tasks", "a guess");
    const fix = store.addKnowledge(
      "nx",
      "correction: DTE counted twice",
      "the guess was wrong",
      "agent",
      old.id,
    );
    const a = add(
      "riker",
      "git push 403 was the proxy",
      "gateway rejected pushes",
    );
    const b = add("riker", "git push 403: proxy", "gateway rejected push");
    const hints = await knowledgeHints(store, () =>
      closePairs(store, testSeams(), { min: 0.7 }),
    );
    const { text } = knowledgeSection(store, config(), () => null, hints);
    expect(text).toContain(`Fact: its author says it replaces #${old.id}`);
    expect(text).toContain(`Fact: #${fix.id} says it replaces this one`);
    expect(text).toMatch(
      new RegExp(`Fact: reads close to #${b.id} \\(similarity`),
    );
    expect(text).toMatch(
      new RegExp(`Fact: reads close to #${a.id} \\(similarity`),
    );
  });
});
