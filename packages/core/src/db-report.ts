// What a home's riker.db holds of Riker's migrations, read without changing
// it: its schema version, whether the link tables the edges replaced are
// still there, and the backups taken.
// `riker migrate --check` prints it; docs/subjects-design.md (Rolling out to
// other Riker homes) is what each line means for an upgrade.

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { BACKUP_KEY, SCHEMA_VERSION, schemaVersion } from "./db";

function hasTable(db: Database, name: string): boolean {
  return Boolean(
    db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name),
  );
}

function kv(db: Database, key: string): string | null {
  const row = db.query("SELECT value FROM kv WHERE key = ?").get(key) as {
    value: string;
  } | null;
  return row?.value ?? null;
}

export function databaseReport(file: string): string[] {
  if (!existsSync(file)) {
    return [`db: no ${file} yet`];
  }
  // Opened for reading only by what it asks: a read-only open of a WAL
  // database fails when no -shm file sits beside it (Riker not running).
  const db = new Database(file, { create: false, readwrite: true });
  try {
    if (!hasTable(db, "kv") || !hasTable(db, "tasks")) {
      return [`db: ${file} holds no Riker tables yet`];
    }
    const lines: string[] = [];
    const version = schemaVersion(db);
    lines.push(
      version > SCHEMA_VERSION
        ? `db: schema ${version}, newer than this Riker's ${SCHEMA_VERSION}: upgrade Riker before starting it`
        : version < SCHEMA_VERSION
          ? `db: schema ${version}; the next start moves it to ${SCHEMA_VERSION}`
          : `db: schema ${version}`,
    );
    const cols = (
      db.query("PRAGMA table_info(pr_status)").all() as { name: string }[]
    ).map((c) => c.name);
    const links = ["task_threads", "task_links", "project_links"].filter((t) =>
      hasTable(db, t),
    );
    if (
      cols.includes("task_id") ||
      (links.length > 0 && !kv(db, "edges.backfilled"))
    ) {
      lines.push(
        "db: from before Subjects and edges: open it once with Riker 0.0.3 first; this one refuses it",
      );
    } else if (links.length > 0) {
      lines.push(
        `db: ${links.join(", ")} still there; the next start copies riker.db, then drops them (edges say what they said)`,
      );
    }
    if (hasTable(db, "edges")) {
      const n = (
        db.query("SELECT COUNT(*) AS n FROM edges").get() as { n: number }
      ).n;
      lines.push(`db: ${n} edges`);
    }
    const backups = kv(db, BACKUP_KEY);
    for (const path of backups ? (JSON.parse(backups) as string[]) : []) {
      lines.push(`db: backup ${path}${existsSync(path) ? "" : " (gone)"}`);
    }
    return lines;
  } finally {
    db.close();
  }
}
