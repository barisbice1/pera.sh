// Adapted from pera-wallet@09cf7f73:packages/db/src/repos.ts
// Ported part: settings. Changed: updated_at comes from the caller's clock.
import type { DbOrTx } from "../client";
import { timeParam } from "../rows";

/** Deployment-wide values created at runtime (they survive redeploys, unlike container env). Never store keys here. */
export async function getSetting(db: DbOrTx, key: string): Promise<string | null> {
  const rows = await db.query<{ value: string }>("select value from settings where key = $1", [key]);
  return rows[0] ? String(rows[0].value) : null;
}

export async function setSetting(db: DbOrTx, key: string, value: string, now: Date = new Date()): Promise<void> {
  await db.query(
    "insert into settings (key, value, updated_at) values ($1, $2, $3) on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at",
    [key, value, timeParam(now)],
  );
}
