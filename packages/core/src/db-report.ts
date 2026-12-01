// What a home's riker.db holds of Riker's migrations, read without changing
// it: its schema version, whether pr_status is keyed by PR yet, whether the
// edges are made and in step with the link tables, and the backups taken.
// `riker migrate --check` prints it; docs/subjects-design.md (Rolling out to
// other Riker homes) is what each line means for an upgrade.

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { BACKUP_KEY, SCHEMA_VERSION, schemaVersion } from "./db";
import { EDGES_DRIFT_KEY, edgeDrift } from "./edges";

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
    if (cols.includes("task_id")) {
      lines.push(
        "db: pr_status is keyed by task; the next start copies riker.db, then keys it by PR (an older Riker cannot write it after)",
      );
    } else {
      lines.push("db: pr_status is keyed by PR");
    }
    if (!hasTable(db, "edges")) {
      lines.push(
        "db: no edges yet; the next start makes them from the link tables",
      );
    } else {
      const drift = edgeDrift(db);
      const n = (
        db.query("SELECT COUNT(*) AS n FROM edges").get() as { n: number }
      ).n;
      lines.push(
        drift.extra.length + drift.missing.length === 0
          ? `db: ${n} edges, in step with the link tables`
          : `db: ${n} edges; ${drift.missing.length} missing and ${drift.extra.length} extra against the link tables (the next start repairs them)`,
      );
      const last = kv(db, EDGES_DRIFT_KEY);
      if (last) {
        const seen = JSON.parse(last) as {
          at: string;
          extra: number;
          missing: number;
        };
        lines.push(
          `db: last repair (${seen.at}, at a start or riker migrate) found ${seen.missing} missing and ${seen.extra} extra`,
        );
      }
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
