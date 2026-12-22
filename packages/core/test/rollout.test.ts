import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  NewerSchema,
  openDb,
  SCHEMA_KEY,
  SCHEMA_VERSION,
  schemaVersion,
  TooOld,
} from "../src/db";
import { databaseReport } from "../src/db-report";
import { EdgeKind } from "../src/edges";
import { makeStore, type Store } from "../src/store";
import { Kind } from "../src/types";
import { freshHome } from "./support/helpers";

let store: Store;

beforeEach(() => {
  store = freshHome();
});

const LINK_TABLES = `
CREATE TABLE project_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL,
  url TEXT NOT NULL, title TEXT, added_by TEXT NOT NULL,
  created_at TEXT NOT NULL, UNIQUE (project_id, url));
CREATE TABLE task_threads (
  task_id INTEGER NOT NULL, thread_key TEXT NOT NULL,
  linked_at TEXT NOT NULL, PRIMARY KEY (thread_key, task_id));
CREATE TABLE task_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL,
  url TEXT NOT NULL, title TEXT, added_by TEXT NOT NULL,
  created_at TEXT NOT NULL, UNIQUE (task_id, url));`;

// A riker.db as schema 1 left it: the link tables beside the edges that
// say the same, and one thread row an older riker-tools wrote with no edge.
function schemaOne(edgesMade = true): string {
  const file = join(process.env.RIKER_HOME!, "riker.db");
  const old = openDb(file);
  store = makeStore(old);
  const t = store.createTask({
    title: "t",
    kind: Kind.coding,
    channel: "owner",
  });
  store.addEdge(t.id, EdgeKind.refs, "https://example.com/spec", "you", "Spec");
  old.exec(LINK_TABLES);
  old
    .query(
      "INSERT INTO task_links (task_id, url, title, added_by, created_at) VALUES (?, 'https://example.com/spec', 'Spec', 'you', '2026-01-01')",
    )
    .run(t.id);
  old
    .query(
      "INSERT INTO task_threads (task_id, thread_key, linked_at) VALUES (?, 'github:acme/api#9', '2026-01-02')",
    )
    .run(t.id);
  old.query("UPDATE kv SET value = '1' WHERE key = ?").run(SCHEMA_KEY);
  if (edgesMade) {
    old
      .query("INSERT INTO kv (key, value) VALUES ('edges.backfilled', 'x')")
      .run();
  }
  old.close();
  return file;
}

describe("upgrading a home", () => {
  test("--check says the link tables go at the next start, and changes nothing", () => {
    const file = schemaOne();
    expect(databaseReport(file)).toEqual([
      `db: schema 1; the next start moves it to ${SCHEMA_VERSION}`,
      "db: task_threads, task_links, project_links still there; the next start copies riker.db, then drops them (edges say what they said)",
      "db: 1 edges",
    ]);
    const raw = new Database(file, { readonly: true });
    expect(
      raw.query("SELECT 1 FROM sqlite_master WHERE name = 'task_links'").get(),
    ).not.toBeNull();
    raw.close();
  });

  test("the first open copies riker.db, makes a row with no edge one, then drops the link tables", () => {
    const file = schemaOne();
    const opened = openDb(file);
    store = makeStore(opened);
    const backup = `${file}.before-drop-link-tables`;
    expect(existsSync(backup)).toBe(true);
    const copy = new Database(backup, { readonly: true });
    expect(copy.query("SELECT thread_key FROM task_threads").all()).toEqual([
      { thread_key: "github:acme/api#9" },
    ]);
    copy.close();
    expect(store.openTaskForThread("github:acme/api#9")?.id).toBe(1);
    expect(store.linksForTask(1).map((l) => l.title)).toEqual(["Spec"]);
    expect(
      opened
        .query(
          "SELECT name FROM sqlite_master WHERE name IN ('task_threads', 'task_links', 'project_links')",
        )
        .all(),
    ).toEqual([]);
    expect(schemaVersion(opened)).toBe(SCHEMA_VERSION);
    expect(databaseReport(file)).toEqual([
      `db: schema ${SCHEMA_VERSION}`,
      "db: 2 edges",
      `db: backup ${backup}`,
    ]);
  });

  test("a database whose edges were never made from its link tables is refused", () => {
    const file = schemaOne(false);
    expect(databaseReport(file)).toContain(
      "db: from before Subjects and edges: open it once with Riker 0.0.3 first; this one refuses it",
    );
    expect(() => openDb(file)).toThrow(TooOld);
  });

  test("a database with pr_status still keyed by task is refused", () => {
    const file = join(process.env.RIKER_HOME!, "old.db");
    const old = openDb(file);
    old.exec(`DROP TABLE pr_status; CREATE TABLE pr_status (
      task_id INTEGER PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL,
      url TEXT NOT NULL)`);
    old.close();
    expect(() => openDb(file)).toThrow(TooOld);
  });

  test("a database a newer Riker opened is refused before anything writes", () => {
    const file = join(process.env.RIKER_HOME!, "newer.db");
    const newer = openDb(file);
    newer
      .query("UPDATE kv SET value = ? WHERE key = ?")
      .run(String(SCHEMA_VERSION + 1), SCHEMA_KEY);
    newer.close();
    expect(() => openDb(file)).toThrow(NewerSchema);
    expect(databaseReport(file)[0]).toBe(
      `db: schema ${SCHEMA_VERSION + 1}, newer than this Riker's ${SCHEMA_VERSION}: upgrade Riker before starting it`,
    );
  });
});
