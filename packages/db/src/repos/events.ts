// Adapted from pera-wallet@09cf7f73:packages/db/src/repos.ts
// Ported part: events. Changed: amount/network/tx columns folded into a jsonb payload; every event belongs to
// a user; listing is chronological with an optional `since` for SSE catch-up.
import { randomUUID } from "node:crypto";
import type { DbOrTx, Row } from "../client";
import { all, first, iso, jsonParam, pageSize, str, timeParam, type JsonObject } from "../rows";

/**
 * An owner-facing event (SSE types in plan 6.1: approval.requested, approval.resolved, operation.succeeded,
 * grant.recorded, grant.activated, grant.ended, bridge.burned, bridge.minted, wallet.funded). Deny decisions
 * are never written here (D1.11).
 */
export interface EventRecord<P = JsonObject> {
  id: string;
  userId: string;
  ts: string;
  type: string;
  payload: P;
}

function toEvent<P>(r: Row): EventRecord<P> {
  return { id: str(r.id), userId: str(r.user_id), ts: iso(r.ts), type: str(r.type), payload: r.payload as P };
}

export async function insertEvent<P extends object = JsonObject>(
  db: DbOrTx,
  p: { userId: string; type: string; payload?: P; ts?: Date },
): Promise<EventRecord<P>> {
  const row = await first(
    db,
    "insert into events (id, user_id, ts, type, payload) values ($1, $2, $3, $4, $5::jsonb) returning *",
    [randomUUID(), p.userId, timeParam(p.ts ?? new Date()), p.type, jsonParam(p.payload ?? {})],
    (r) => toEvent<P>(r),
  );
  return row!;
}

/**
 * The user's events in chronological order: with `since`, the first `limit` events strictly after it
 * (SSE catch-up); without, the latest `limit` events.
 */
export async function listEvents<P = JsonObject>(
  db: DbOrTx,
  p: { userId: string; since?: Date | string | null; limit?: number },
): Promise<EventRecord<P>[]> {
  const limit = pageSize(p.limit, 100, 1000);
  if (p.since !== undefined && p.since !== null) {
    return all(
      db,
      "select * from events where user_id = $1 and ts > $2 order by ts, id limit $3",
      [p.userId, timeParam(p.since), limit],
      (r) => toEvent<P>(r),
    );
  }
  const newest = await all(
    db,
    "select * from events where user_id = $1 order by ts desc, id desc limit $2",
    [p.userId, limit],
    (r) => toEvent<P>(r),
  );
  return newest.reverse();
}
