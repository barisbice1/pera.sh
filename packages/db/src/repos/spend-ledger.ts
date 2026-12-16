import { randomUUID } from "node:crypto";
import type { DbOrTx, Row, Tx } from "../client";
import { advisoryXactLock, inTransaction } from "../lock";
import { all, amountParam, checkStatuses, iso, isoOrNull, str, timeParam, timeParamOrNull } from "../rows";

export const SPEND_STATES = ["reserved", "settled", "released", "unknown"] as const;
export type SpendState = (typeof SPEND_STATES)[number];

/** States that count towards the daily cap (plan 5.2). */
export const COUNTED_SPEND_STATES = ["reserved", "settled", "unknown"] as const satisfies readonly SpendState[];

/** The daily cap is a rolling 24-hour window. */
export const SPEND_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface SpendEntry {
  id: string;
  userId: string;
  operationId: string;
  /** Asset contract id (SAC id for classic assets, native XLM included). */
  asset: string;
  /** Stroops, base-10 string. */
  amount: string;
  state: SpendState;
  /** unknown entries: after this time (the tx's maxTime, an allowance's expiry) the job may release them. */
  validUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

const toEntry = (r: Row): SpendEntry => ({
  id: str(r.id),
  userId: str(r.user_id),
  operationId: str(r.operation_id),
  asset: str(r.asset),
  amount: str(r.amount_stroops),
  state: str(r.state) as SpendState,
  validUntil: isoOrNull(r.valid_until),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

/** The advisory-lock key that serialises a user's usage reads and reservations (one wallet per user). */
export const spendLockKey = (userId: string): string => `spend:${userId}`;

/**
 * Takes the user's spend lock for the rest of the transaction. Pattern (plan 5.2, 5.3 step 8):
 * db.transaction(tx => lockSpend → usageSince → evaluate → reserveSpend); withSpendLock packages it.
 */
export const lockSpend = async (tx: Tx, userId: string): Promise<void> => advisoryXactLock(tx, spendLockKey(userId));

/** Per-asset sum of reserved + settled + unknown since `since`, in stroops (evaluate()'s `usage`). */
export async function usageSince(db: DbOrTx, userId: string, since: Date | string): Promise<Record<string, string>> {
  const rows = await db.query<{ asset: string; total: string }>(
    `select asset, sum(amount_stroops)::text as total from spend_ledger
     where user_id = $1 and created_at >= $2 and state = any($3::text[])
     group by asset order by asset`,
    [userId, timeParam(since), [...COUNTED_SPEND_STATES]],
  );
  return Object.fromEntries(rows.map((r) => [str(r.asset), str(r.total)]));
}

/** Usage over the rolling 24 hours before `now`. */
export const rollingUsage = async (db: DbOrTx, userId: string, now: Date = new Date()): Promise<Record<string, string>> =>
  usageSince(db, userId, new Date(now.getTime() - SPEND_WINDOW_MS));

/**
 * The daily-cap critical section (plan 5.2, 5.3 step 8, 5.5 prepare): takes the user's spend lock, reads the
 * rolling 24 h usage inside it, and runs fn(tx, usage), where the caller evaluates and calls reserveSpend.
 * Concurrent calls for one user run one after another, so they cannot jointly exceed a cap. Uses the
 * caller's transaction when given a Tx; a throw in fn rolls back the reservation.
 */
export async function withSpendLock<T>(
  db: DbOrTx,
  p: { userId: string; now?: Date },
  fn: (tx: Tx, usage: Record<string, string>) => Promise<T>,
): Promise<T> {
  return inTransaction(db, async (tx) => {
    await lockSpend(tx, p.userId);
    return fn(tx, await rollingUsage(tx, p.userId, p.now));
  });
}

export interface SpendRow {
  asset: string;
  amount: bigint | string;
}

/**
 * Reserves every outflow of an operation (all steps) in one go. Requires a transaction and takes the
 * user's spend lock itself (re-entrant), so the caller's usage read and this insert are serialised with
 * every other reservation of the user. Zero amounts are skipped.
 */
export async function reserveSpend(tx: Tx, p: { userId: string; operationId: string; rows: readonly SpendRow[]; now?: Date }): Promise<SpendEntry[]> {
  await lockSpend(tx, p.userId);
  const now = timeParam(p.now ?? new Date());
  const entries: SpendEntry[] = [];
  for (const row of p.rows) {
    const amount = amountParam(row.amount);
    if (amount === "0") continue;
    const inserted = await all(
      tx,
      `insert into spend_ledger (id, user_id, operation_id, asset, amount_stroops, state, created_at, updated_at)
       values ($1, $2, $3, $4, $5, 'reserved', $6, $6) returning *`,
      [randomUUID(), p.userId, p.operationId, row.asset, amount, now],
      toEntry,
    );
    entries.push(...inserted);
  }
  return entries;
}

interface Selector {
  userId: string;
  operationId: string;
  /** Limit to these entries (e.g. one step's outflows); default: every entry of the operation. */
  ids?: readonly string[];
  now?: Date;
}

async function moveSpend(db: DbOrTx, p: Selector, to: SpendState, from: readonly SpendState[], validUntil?: string | null): Promise<SpendEntry[]> {
  const params: unknown[] = [p.operationId, p.userId, to, checkStatuses("spend_state", from, SPEND_STATES), timeParam(p.now ?? new Date())];
  let extra = "";
  if (validUntil !== undefined) {
    params.push(validUntil);
    extra += `, valid_until = $${params.length}::timestamptz`;
  }
  let ids = "";
  if (p.ids) {
    params.push([...p.ids]);
    ids = ` and id = any($${params.length}::text[])`;
  }
  return all(
    db,
    `update spend_ledger set state = $3, updated_at = $5${extra}
     where operation_id = $1 and user_id = $2 and state = any($4::text[])${ids} returning *`,
    params,
    toEntry,
  );
}

/** The outflow happened (tx succeeded, or a signed artefact pera does not submit). Default from: reserved, unknown. */
export const settleSpend = async (db: DbOrTx, p: Selector & { from?: readonly SpendState[] }): Promise<SpendEntry[]> =>
  moveSpend(db, p, "settled", p.from ?? ["reserved", "unknown"]);

/**
 * Frees the reservation (rejected, expired, denied, failed before anything reached the chain). Default
 * from: reserved only; an unknown entry is released through releaseExpiredUnknown, or with
 * from: ["unknown"] once the chain shows the transaction did not land.
 */
export const releaseSpend = async (db: DbOrTx, p: Selector & { from?: readonly SpendState[] }): Promise<SpendEntry[]> =>
  moveSpend(db, p, "released", p.from ?? ["reserved"]);

/** Submitted but the outcome is unknown (waitForTx timeout): still counted until `validUntil`, then checked. */
export const markSpendUnknown = async (db: DbOrTx, p: Selector & { validUntil: Date | string | null }): Promise<SpendEntry[]> =>
  moveSpend(db, p, "unknown", ["reserved"], timeParamOrNull(p.validUntil));

const setSpendState = async (tx: Tx, id: string, state: SpendState, now: string): Promise<SpendEntry[]> =>
  all(tx, "update spend_ledger set state = $2, updated_at = $3 where id = $1 returning *", [id, state, now], toEntry);

/**
 * A transaction applied on chain that failed (plan 5.2, 5.5): its fee left the owner, nothing else did.
 * In one transaction, settles `amount` of the operation's `asset` entries in `from` (default reserved),
 * oldest first, and releases every other entry in `from`. An entry larger than what is left to settle
 * is split: that part settled in place, the remainder a new released entry with the same created_at.
 * Never settles more than the entries hold. Returns the entries it changed or created.
 */
export async function settlePartAndRelease(
  db: DbOrTx,
  p: { userId: string; operationId: string; asset: string; amount: bigint | string; from?: readonly SpendState[]; now?: Date },
): Promise<SpendEntry[]> {
  const from = checkStatuses("spend_state", p.from ?? ["reserved"], SPEND_STATES);
  const now = timeParam(p.now ?? new Date());
  let left = BigInt(amountParam(p.amount));
  return inTransaction(db, async (tx) => {
    const entries = await all(
      tx,
      `select * from spend_ledger where operation_id = $1 and user_id = $2 and state = any($3::text[])
       order by created_at, id for update`,
      [p.operationId, p.userId, from],
      toEntry,
    );
    const out: SpendEntry[] = [];
    for (const e of entries) {
      const held = BigInt(e.amount);
      const take = e.asset !== p.asset ? 0n : left < held ? left : held;
      left -= take;
      if (take === 0n) {
        out.push(...(await setSpendState(tx, e.id, "released", now)));
      } else if (take === held) {
        out.push(...(await setSpendState(tx, e.id, "settled", now)));
      } else {
        out.push(
          ...(await all(tx, "update spend_ledger set amount_stroops = $2, state = 'settled', updated_at = $3 where id = $1 returning *", [e.id, take.toString(), now], toEntry)),
          ...(await all(
            tx,
            `insert into spend_ledger (id, user_id, operation_id, asset, amount_stroops, state, valid_until, created_at, updated_at)
             values ($1, $2, $3, $4, $5, 'released', $6, $7, $8) returning *`,
            [randomUUID(), e.userId, e.operationId, e.asset, (held - take).toString(), e.validUntil, e.createdAt, now],
            toEntry,
          )),
        );
      }
    }
    return out;
  });
}

export const listSpendByOperation = async (db: DbOrTx, userId: string, operationId: string): Promise<SpendEntry[]> =>
  all(db, "select * from spend_ledger where operation_id = $1 and user_id = $2 order by created_at, id", [operationId, userId], toEntry);

/** Job (all users): unknown entries whose validUntil has passed; check the chain, then settle or release each operation. */
export const listExpiredUnknownSpend = async (db: DbOrTx, now: Date = new Date()): Promise<SpendEntry[]> =>
  all(
    db,
    "select * from spend_ledger where state = 'unknown' and valid_until <= $1 order by valid_until, id",
    [timeParam(now)],
    toEntry,
  );

/**
 * Releases the operation's unknown entries whose validUntil has passed, once the caller confirmed the
 * outflow did not happen (the tx is not on chain, an allowance expired unused). Entries still inside their
 * window, or with no validUntil, stay counted.
 */
export async function releaseExpiredUnknown(db: DbOrTx, p: { userId: string; operationId: string; now?: Date }): Promise<SpendEntry[]> {
  return all(
    db,
    `update spend_ledger set state = 'released', updated_at = $3
     where operation_id = $1 and user_id = $2 and state = 'unknown' and valid_until <= $3 returning *`,
    [p.operationId, p.userId, timeParam(p.now ?? new Date())],
    toEntry,
  );
}
