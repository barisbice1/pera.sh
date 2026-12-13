import { randomUUID } from "node:crypto";
import type { DbOrTx, Row } from "../client";
import { advisoryXactLock, inTransaction } from "../lock";
import { all, checkStatuses, first, iso, isoOrNull, jsonParam, pageSize, str, strOrNull, timeParam, type JsonObject } from "../rows";

export const GRANT_STATUSES = ["draft", "recorded", "active", "ended"] as const;
export type GrantStatus = (typeof GRANT_STATUSES)[number];

export const GRANT_END_REASONS = [
  "expired",
  "removed_by_owner",
  "kill_switch",
  "signer_missing",
  "record_removed",
  "replaced",
  "abandoned",
] as const;
export type GrantEndReason = (typeof GRANT_END_REASONS)[number];

/** A draft nobody recorded is abandoned after 24 h; a recorded grant nobody activated after 1 h (plan 5.6). */
export const GRANT_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const GRANT_RECORDED_TTL_MS = 60 * 60 * 1000;

/**
 * An auto grant. `rules` is the GrantRules object whose sha256(JCS) is the on-chain pera.grant value;
 * evaluate() recomputes the hash itself and never trusts `rulesHash` (plan 5.2).
 */
export interface Grant<T = JsonObject> {
  id: string;
  userId: string;
  rules: T;
  rulesHash: string;
  signerId: string;
  expiresAt: string;
  /** Hash of the owner's manage_data transaction; set when recorded. */
  manageDataTx: string | null;
  status: GrantStatus;
  endReason: GrantEndReason | null;
  createdAt: string;
  recordedAt: string | null;
  activatedAt: string | null;
  endedAt: string | null;
}

function toGrant<T>(r: Row): Grant<T> {
  return {
    id: str(r.id),
    userId: str(r.user_id),
    rules: r.rules as T,
    rulesHash: str(r.rules_hash),
    signerId: str(r.signer_id),
    expiresAt: iso(r.expires_at),
    manageDataTx: strOrNull(r.manage_data_tx),
    status: str(r.status) as GrantStatus,
    endReason: strOrNull(r.end_reason) as GrantEndReason | null,
    createdAt: iso(r.created_at),
    recordedAt: isoOrNull(r.recorded_at),
    activatedAt: isoOrNull(r.activated_at),
    endedAt: isoOrNull(r.ended_at),
  };
}

const grantLock = (userId: string) => `grant:${userId}`;

export async function createGrantDraft<T extends object>(
  db: DbOrTx,
  p: { userId: string; rules: T; rulesHash: string; signerId: string; expiresAt: Date | string; now?: Date },
): Promise<Grant<T>> {
  const row = await first(
    db,
    `insert into grants (id, user_id, rules, rules_hash, signer_id, expires_at, status, created_at)
     values ($1, $2, $3::jsonb, $4, $5, $6, 'draft', $7) returning *`,
    [randomUUID(), p.userId, jsonParam(p.rules), p.rulesHash.toLowerCase(), p.signerId, timeParam(p.expiresAt), timeParam(p.now ?? new Date())],
    (r) => toGrant<T>(r),
  );
  return row!;
}

/**
 * draft → recorded once the owner's manage_data tx is on chain. The chain now holds this grant's hash,
 * so any other recorded or active grant of the user ends as `replaced` in the same transaction (plan 5.6).
 * Null when the grant is not this user's draft.
 */
export async function markGrantRecorded<T = JsonObject>(
  db: DbOrTx,
  p: { id: string; userId: string; manageDataTx: string; now?: Date },
): Promise<{ grant: Grant<T>; replaced: Grant<T>[] } | null> {
  const now = timeParam(p.now ?? new Date());
  return inTransaction(db, async (tx) => {
    await advisoryXactLock(tx, grantLock(p.userId));
    const target = await first(tx, "select status from grants where id = $1 and user_id = $2", [p.id, p.userId], (r) => str(r.status));
    if (target !== "draft") return null;
    const replaced = await all(
      tx,
      `update grants set status = 'ended', end_reason = 'replaced', ended_at = $3
       where user_id = $1 and id <> $2 and status in ('recorded', 'active') returning *`,
      [p.userId, p.id, now],
      (r) => toGrant<T>(r),
    );
    const grant = await first(
      tx,
      `update grants set status = 'recorded', manage_data_tx = $3, recorded_at = $4
       where id = $1 and user_id = $2 and status = 'draft' returning *`,
      [p.id, p.userId, p.manageDataTx.toLowerCase(), now],
      (r) => toGrant<T>(r),
    );
    return grant ? { grant, replaced } : null;
  });
}

/**
 * recorded → active after the API verified the signer in Privy and the hash on chain. Null when the grant
 * is not this user's recorded grant, or it already reached expires_at (an expired grant never becomes active).
 */
export const activateGrant = async <T = JsonObject>(db: DbOrTx, p: { id: string; userId: string; now?: Date }): Promise<Grant<T> | null> =>
  first(
    db,
    `update grants set status = 'active', activated_at = $3
     where id = $1 and user_id = $2 and status = 'recorded' and expires_at > $3 returning *`,
    [p.id, p.userId, timeParam(p.now ?? new Date())],
    (r) => toGrant<T>(r),
  );

/**
 * Ends the grant with `reason` if its status is in `from` (default: any live status). Null when it is
 * not this user's, already ended, or outside `from` (so concurrent enders cannot overwrite the reason).
 */
export async function endGrant<T = JsonObject>(
  db: DbOrTx,
  p: { id: string; userId: string; reason: GrantEndReason; from?: readonly GrantStatus[]; now?: Date },
): Promise<Grant<T> | null> {
  const [reason] = checkStatuses("grant_end_reason", [p.reason], GRANT_END_REASONS);
  const from = checkStatuses("grant_status", p.from ?? ["draft", "recorded", "active"], GRANT_STATUSES).filter((s) => s !== "ended");
  return first(
    db,
    `update grants set status = 'ended', end_reason = $3, ended_at = $4
     where id = $1 and user_id = $2 and status = any($5::text[]) returning *`,
    [p.id, p.userId, reason, timeParam(p.now ?? new Date()), from],
    (r) => toGrant<T>(r),
  );
}

export const getGrant = async <T = JsonObject>(db: DbOrTx, userId: string, id: string): Promise<Grant<T> | null> =>
  first(db, "select * from grants where id = $1 and user_id = $2", [id, userId], (r) => toGrant<T>(r));

/** The user's recorded or active grant (at most one exists), or null. */
export const getCurrentGrant = async <T = JsonObject>(db: DbOrTx, userId: string): Promise<Grant<T> | null> =>
  first(db, "select * from grants where user_id = $1 and status in ('recorded', 'active')", [userId], (r) => toGrant<T>(r));

export const getActiveGrant = async <T = JsonObject>(db: DbOrTx, userId: string): Promise<Grant<T> | null> =>
  first(db, "select * from grants where user_id = $1 and status = 'active'", [userId], (r) => toGrant<T>(r));

/** The newest grant whatever its status, or null if none. For evaluate() use getGrantForEvaluation. */
export const getLatestGrant = async <T = JsonObject>(db: DbOrTx, userId: string): Promise<Grant<T> | null> =>
  first(db, "select * from grants where user_id = $1 order by created_at desc, id desc limit 1", [userId], (r) => toGrant<T>(r));

/**
 * The grant evaluate() should see (its GrantState): the recorded or active grant if there is one, else the
 * newest ended grant (so an expired grant reports grant_expired), else the newest draft. An unsigned draft
 * is not on chain, so it must never hide the grant that is.
 */
export const getGrantForEvaluation = async <T = JsonObject>(db: DbOrTx, userId: string): Promise<Grant<T> | null> =>
  first(
    db,
    `select * from grants where user_id = $1
     order by case status when 'active' then 0 when 'recorded' then 0 when 'ended' then 1 else 2 end, created_at desc, id desc
     limit 1`,
    [userId],
    (r) => toGrant<T>(r),
  );

export const listGrants = async <T = JsonObject>(db: DbOrTx, userId: string, opts: { limit?: number } = {}): Promise<Grant<T>[]> =>
  all(
    db,
    "select * from grants where user_id = $1 order by created_at desc, id desc limit $2",
    [userId, pageSize(opts.limit, 20, 100)],
    (r) => toGrant<T>(r),
  );

/**
 * GET /v1/public/grants/:hash: the rules behind an on-chain hash are public by design, so this lookup is
 * not user-scoped. Drafts are excluded (nothing is on chain yet).
 */
export const getPublicGrantByHash = async <T = JsonObject>(db: DbOrTx, rulesHash: string): Promise<Grant<T> | null> =>
  first(
    db,
    "select * from grants where rules_hash = $1 and status <> 'draft' order by created_at desc, id desc limit 1",
    [rulesHash.toLowerCase()],
    (r) => toGrant<T>(r),
  );

export interface GrantExpiryCandidate<T = JsonObject> {
  grant: Grant<T>;
  reason: Extract<GrantEndReason, "expired" | "abandoned">;
}

/**
 * Grants the expiry job should end (all users): drafts older than 24 h and recorded grants not activated
 * within 1 h → abandoned; any other live grant at or past expires_at → expired (a short draft or recorded
 * grant can no longer become usable, so it does not wait for the 24 h / 1 h limit). End each with
 * endGrant({ from: [grant.status] }) so a concurrent change wins.
 */
export async function listGrantsForExpiry<T = JsonObject>(db: DbOrTx, now: Date = new Date()): Promise<GrantExpiryCandidate<T>[]> {
  return all(
    db,
    `select *, case when (status = 'draft' and created_at <= $1) or (status = 'recorded' and recorded_at <= $2)
                    then 'abandoned' else 'expired' end as expiry_reason
     from grants
     where status in ('draft', 'recorded', 'active')
       and (expires_at <= $3 or (status = 'draft' and created_at <= $1) or (status = 'recorded' and recorded_at <= $2))
     order by created_at, id`,
    [timeParam(now.getTime() - GRANT_DRAFT_TTL_MS), timeParam(now.getTime() - GRANT_RECORDED_TTL_MS), timeParam(now)],
    (r) => ({ grant: toGrant<T>(r), reason: str(r.expiry_reason) as GrantExpiryCandidate["reason"] }),
  );
}
