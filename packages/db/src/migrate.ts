import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { childLogger, PeraError } from "@pera/core";
import type { Db } from "./client";
import { advisoryXactLock } from "./lock";

const log = childLogger("db.migrate");

/** packages/db/migrations, resolved from this file so it works from any working directory. */
export const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

const FILE_RE = /^(\d{4}_[a-z0-9_]+)\.sql$/;

export interface MigrationFile {
  /** File name without .sql, e.g. "0001_init"; the order is lexicographic. */
  id: string;
  sql: string;
  /** sha256 of the file with LF line endings, so a checkout with CRLF does not look edited. */
  checksum: string;
}

export function readMigrations(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  return readdirSync(dir)
    .map((f) => FILE_RE.exec(f))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => {
      const sql = readFileSync(path.join(dir, m[0]), "utf8").replace(/\r\n/g, "\n");
      return { id: m[1]!, sql, checksum: createHash("sha256").update(sql).digest("hex") };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Applies pending migrations in order, each in its own transaction under an advisory lock (two processes
 * starting together apply each file once), and records them in schema_migrations. Idempotent. Throws
 * migration_changed if an applied file was edited: add a new numbered file instead (locally, delete
 * data/pglite to start over).
 */
export async function migrate(db: Db, opts: { dir?: string } = {}): Promise<{ applied: string[] }> {
  const applied: string[] = [];
  for (const m of readMigrations(opts.dir)) {
    const ran = await db.transaction(async (tx) => {
      await advisoryXactLock(tx, "pera:migrate");
      await tx.exec(
        `create table if not exists schema_migrations (
           id         text primary key,
           checksum   text not null,
           applied_at timestamptz(3) not null default now()
         )`,
      );
      const rows = await tx.query<{ checksum: string }>("select checksum from schema_migrations where id = $1", [m.id]);
      if (rows[0]) {
        if (rows[0].checksum !== m.checksum) {
          throw new PeraError("migration_changed", `migration ${m.id} was edited after it was applied; add a new migration instead`, {
            details: { id: m.id },
          });
        }
        return false;
      }
      await tx.exec(m.sql);
      await tx.query("insert into schema_migrations (id, checksum) values ($1, $2)", [m.id, m.checksum]);
      return true;
    });
    if (ran) applied.push(m.id);
  }
  if (applied.length > 0) log.info({ kind: db.kind, applied }, "migrations applied");
  return { applied };
}
