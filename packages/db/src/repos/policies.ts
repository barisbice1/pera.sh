import type { DbOrTx, Row } from "../client";
import { advisoryXactLock, inTransaction } from "../lock";
import { first, iso, jsonParam, num, str, timeParam, type JsonObject } from "../rows";

/** One version of the owner's policy. `rules` is stored as given; parse it with @pera/policy's PolicySchema. */
export interface PolicyRecord<T = JsonObject> {
  userId: string;
  version: number;
  rules: T;
  createdAt: string;
}

function toPolicy<T>(r: Row): PolicyRecord<T> {
  return { userId: str(r.user_id), version: num(r.version), rules: r.rules as T, createdAt: iso(r.created_at) };
}

/** Stores `rules` as the next version (1, 2, …). Versions are allocated under a per-user lock. */
export async function insertPolicy<T extends object>(db: DbOrTx, p: { userId: string; rules: T; now?: Date }): Promise<PolicyRecord<T>> {
  return inTransaction(db, async (tx) => {
    await advisoryXactLock(tx, `policy:${p.userId}`);
    const row = await first(
      tx,
      `insert into policies (user_id, version, rules, created_at)
       select $1::text, coalesce(max(version), 0) + 1, $2::jsonb, $3::timestamptz from policies where user_id = $1::text
       returning *`,
      [p.userId, jsonParam(p.rules), timeParam(p.now ?? new Date())],
      (r) => toPolicy<T>(r),
    );
    return row!;
  });
}

/** The policy in force (highest version), or null when the user never saved one. */
export const getLatestPolicy = async <T = JsonObject>(db: DbOrTx, userId: string): Promise<PolicyRecord<T> | null> =>
  first(db, "select * from policies where user_id = $1 order by version desc limit 1", [userId], (r) => toPolicy<T>(r));

export const getPolicyVersion = async <T = JsonObject>(db: DbOrTx, userId: string, version: number): Promise<PolicyRecord<T> | null> =>
  first(db, "select * from policies where user_id = $1 and version = $2", [userId, version], (r) => toPolicy<T>(r));
