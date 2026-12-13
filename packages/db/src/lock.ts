import type { DbOrTx, Tx } from "./client";

/**
 * Transaction-scoped advisory lock on `key` (pg_advisory_xact_lock over a 64-bit hash of the key).
 * Re-entrant inside the same transaction; released at COMMIT or ROLLBACK. On PGlite transactions are
 * already serialised, so the lock only matters on Postgres, but the SQL is the same.
 */
export async function advisoryXactLock(tx: Tx, key: string): Promise<void> {
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
}

/** Runs fn in the caller's transaction, or in a new one when given a Db. */
export function inTransaction<T>(db: DbOrTx, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.inTransaction ? fn(db) : db.transaction(fn);
}
