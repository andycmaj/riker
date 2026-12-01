import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  db,
  NewerSchema,
  openDb,
  SCHEMA_KEY,
  SCHEMA_VERSION,
  schemaVersion,
  useDb,
} from "../src/db";
import { databaseReport } from "../src/db-report";
import { EDGES_BACKFILLED } from "../src/edges";
import * as store from "../src/store";
import { Kind } from "../src/types";
import { freshHome } from "./support/helpers";

beforeEach(() => freshHome());

// A riker.db as a Riker before Subjects left it: pr_status keyed by task,
// no edges, no schema version.
function oldHome(): string {
  const file = join(process.env.RIKER_HOME!, "riker.db");
  const old = openDb(file);
  old.exec("DROP TABLE edges; DROP TABLE subjects; DROP TABLE pr_status");
  old
    .query("DELETE FROM kv WHERE key IN (?, ?)")
    .run(EDGES_BACKFILLED, SCHEMA_KEY);
  old.exec(`CREATE TABLE pr_status (
    task_id INTEGER PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL,
    url TEXT NOT NULL, state TEXT NOT NULL, checks TEXT NOT NULL,
    review TEXT NOT NULL, mergeable TEXT NOT NULL, fetched_at TEXT NOT NULL,
    error TEXT, queue TEXT NOT NULL DEFAULT 'none', queue_position INTEGER,
    queue_reason TEXT, base TEXT)`);
  old
    .query(
      "INSERT INTO tasks (title, kind, channel, url, created_at, updated_at) VALUES ('t', 'coding', 'owner', 'https://github.com/acme/api/pull/3', '2026-01-01', '2026-01-01')",
    )
    .run();
  old
    .query(
      `INSERT INTO pr_status (task_id, repo, number, url, state, checks, review, mergeable, fetched_at)
       VALUES (1, 'acme/api', 3, 'https://github.com/acme/api/pull/3', 'open', 'pass', 'none', 'clean', '2026-01-01')`,
    )
    .run();
  old.close();
  return file;
}

describe("upgrading a home", () => {
  test("--check says what the next start does, and changes nothing", () => {
    const file = oldHome();
    expect(databaseReport(file)).toEqual([
      `db: schema 0; the next start moves it to ${SCHEMA_VERSION}`,
      "db: pr_status is keyed by task; the next start copies riker.db, then keys it by PR (an older Riker cannot write it after)",
      "db: no edges yet; the next start makes them from the link tables",
    ]);
    const raw = new Database(file, { readonly: true });
    expect(
      raw.query("SELECT 1 FROM sqlite_master WHERE name = 'edges'").get(),
    ).toBeNull();
    raw.close();
  });

  test("the first open copies riker.db before keying pr_status by PR", () => {
    const file = oldHome();
    const opened = openDb(file);
    useDb(opened);
    const backup = `${file}.before-pr-status-by-subject`;
    expect(existsSync(backup)).toBe(true);
    // The copy is the database as it was: an older Riker can go back to it.
    const copy = new Database(backup, { readonly: true });
    expect(copy.query("SELECT task_id, state FROM pr_status").all()).toEqual([
      { task_id: 1, state: "open" },
    ]);
    copy.close();
    expect(store.prStatus("github:acme/api#3")?.state).toBe("open");
    expect(schemaVersion(opened)).toBe(SCHEMA_VERSION);
    expect(databaseReport(file)).toEqual([
      `db: schema ${SCHEMA_VERSION}`,
      "db: pr_status is keyed by PR",
      "db: 1 edges, in step with the link tables",
      `db: backup ${backup}`,
    ]);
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

describe("a start repairs what an older riker-tools wrote", () => {
  test("a link table row with no edge gets its edge, and the start says so", () => {
    const t = store.createTask({
      title: "t",
      kind: Kind.coding,
      channel: "owner",
    });
    // What an agent's riker-tools from before the upgrade does for `pr`.
    db()
      .query(
        "INSERT INTO task_threads (task_id, thread_key, linked_at) VALUES (?, ?, ?)",
      )
      .run(t.id, "github:acme/api#9", new Date().toISOString());
    expect(store.openTaskForThread("github:acme/api#9")).toBeNull();

    const drift = store.healEdges();
    expect(drift.missing).toEqual([`task:${t.id} works_on github:acme/api#9`]);
    expect(store.openTaskForThread("github:acme/api#9")?.id).toBe(t.id);
    expect(store.healEdges()).toEqual({ extra: [], missing: [] });
    expect(JSON.parse(store.kvGet("edges.drift")!)).toMatchObject({
      extra: 0,
      missing: 0,
    });
  });
});
