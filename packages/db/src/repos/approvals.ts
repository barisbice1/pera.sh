import { randomUUID } from "node:crypto";
import { PeraError } from "@pera/core";
import type { DbOrTx, Row } from "../client";
import { advisoryXactLock, inTransaction } from "../lock";
import {
  all,
  checkStatuses,
  first,
  iso,
  isoOrNull,
  jsonParam,
  num,
  pageSize,
  str,
  timeParam,
  timeParamOrNull,
  type JsonObject,
} from "../rows";

export const APPROVAL_STATUSES = [
  "pending",
  "preparing",
  "awaiting_signature",
  "submitting",
  "succeeded",
  "failed",
  "unknown",
  "denied",
  "rejected",
  "expired",
] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/** Approvals still waiting on the owner or in flight; they count towards MAX_PENDING_APPROVALS. */
export const OPEN_APPROVAL_STATUSES = ["pending", "preparing", "awaiting_signature", "submitting"] as const satisfies readonly ApprovalStatus[];
export const TERMINAL_APPROVAL_STATUSES = ["succeeded", "failed", "unknown", "denied", "rejected", "expired"] as const satisfies readonly ApprovalStatus[];

/**
 * Allowed transitions (plan 5.5): pending → preparing → awaiting_signature → submitting → succeeded | failed;
 * preparing → pending (card refreshed) | denied (policy no longer allows); submitting → awaiting_signature
 * (next step); awaiting_signature → preparing (signing window passed) | failed (earlier step on chain, next
 * cannot be built); preparing | awaiting_signature → pending (startup reconciliation, tx_bad_seq);
 * pending | awaiting_signature → rejected | expired. Two additions to the plan's list: submitting → pending
 * (tx_bad_seq reported at submit) and preparing → failed (an earlier step is on chain and the next step
 * cannot be rebuilt). submitting → unknown: the network did not confirm in time; the spend stays counted
 * and the outcome is looked up on chain later (plan 5.2). Terminal statuses have no exits.
 */
export const APPROVAL_TRANSITIONS: Readonly<Record<ApprovalStatus, readonly ApprovalStatus[]>> = {
  pending: ["preparing", "rejected", "expired"],
  preparing: ["awaiting_signature", "pending", "denied", "failed"],
  awaiting_signature: ["submitting", "preparing", "pending", "failed", "rejected", "expired"],
  submitting: ["succeeded", "failed", "unknown", "awaiting_signature", "pending"],
  succeeded: [],
  failed: [],
  unknown: [],
  denied: [],
  rejected: [],
  expired: [],
};

export const canTransitionApproval = (from: ApprovalStatus, to: ApprovalStatus): boolean => APPROVAL_TRANSITIONS[from].includes(to);

/** A card lives 30 minutes; at most 10 open approvals per user (plan 5.5). */
export const APPROVAL_TTL_MS = 30 * 60 * 1000;
export const MAX_PENDING_APPROVALS = 10;
/** Per-step signing window: min(10 min, artefact expiry − 60 s). */
export const SIGNING_WINDOW_MS = 10 * 60 * 1000;
export const SIGNING_MARGIN_MS = 60 * 1000;

/** Deadline for the owner's signature on one step: min(now + 10 min, artefactExpiresAt − 60 s). */
export function signatureDeadline(now: Date, artefactExpiresAt?: Date | string | null): Date {
  const windowEnd = now.getTime() + SIGNING_WINDOW_MS;
  if (artefactExpiresAt === undefined || artefactExpiresAt === null) return new Date(windowEnd);
  const artefactEnd = new Date(artefactExpiresAt).getTime() - SIGNING_MARGIN_MS;
  return new Date(Math.min(windowEnd, artefactEnd));
}

export interface Approval<C = JsonObject> {
  /** Random handle given to the assistant (approval_status). */
  id: string;
  userId: string;
  operationId: string;
  status: ApprovalStatus;
  /** Index of the step being prepared, signed or submitted (multi-step tools: bridge, swap with trustline). */
  step: number;
  card: C;
  /** Current signing requests [{kind, xdr|preimage|message, hash}], null when none are outstanding. */
  signing: unknown;
  signatureDeadline: string | null;
  expiresAt: string;
  /** When the approval reached a terminal status. */
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

function toApproval<C>(r: Row): Approval<C> {
  return {
    id: str(r.id),
    userId: str(r.user_id),
    operationId: str(r.operation_id),
    status: str(r.status) as ApprovalStatus,
    step: num(r.step),
    card: r.card as C,
    signing: r.signing ?? null,
    signatureDeadline: isoOrNull(r.signature_deadline),
    expiresAt: iso(r.expires_at),
    decidedAt: isoOrNull(r.decided_at),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

/**
 * Opens a card for an ask operation. Counts the user's open approvals under a per-user lock and throws
 * PeraError("too_many_pending") at the limit (plan 5.5: the call is denied and no SSE event goes out).
 * Pass maxPending: null to skip the limit.
 */
export async function createApproval<C extends object = JsonObject>(
  db: DbOrTx,
  p: {
    userId: string;
    operationId: string;
    card: C;
    expiresAt?: Date | string;
    maxPending?: number | null;
    now?: Date;
  },
): Promise<Approval<C>> {
  const now = p.now ?? new Date();
  const maxPending = p.maxPending === undefined ? MAX_PENDING_APPROVALS : p.maxPending;
  return inTransaction(db, async (tx) => {
    await advisoryXactLock(tx, `approvals:${p.userId}`);
    if (maxPending !== null) {
      const open = await countPendingApprovals(tx, p.userId, now);
      if (open >= maxPending) {
        throw new PeraError("too_many_pending", "Too many approvals are already waiting for the owner.", {
          details: { open, max: maxPending },
        });
      }
    }
    const row = await first(
      tx,
      `insert into approvals (id, user_id, operation_id, status, step, card, expires_at, created_at, updated_at)
       values ($1, $2, $3, 'pending', 0, $4::jsonb, $5, $6, $6) returning *`,
      [randomUUID(), p.userId, p.operationId, jsonParam(p.card), timeParam(p.expiresAt ?? now.getTime() + APPROVAL_TTL_MS), timeParam(now)],
      (r) => toApproval<C>(r),
    );
    return row!;
  });
}

export interface ApprovalPatch<C = JsonObject> {
  step?: number;
  card?: C;
  /** null clears the signing requests. */
  signing?: unknown;
  signatureDeadline?: Date | string | null;
  expiresAt?: Date | string;
  /** Defaults to now when `to` is terminal and the approval has no decided_at yet. */
  decidedAt?: Date | string | null;
}

/**
 * Compare-and-set transition: moves the approval to `to` only if its current status is in `from`, applying
 * `patch` in the same UPDATE. Returns the updated row, or null when the approval is not this user's or its
 * status is no longer in `from` (someone else moved it first). With `signingHash`, also only while the
 * parked signing request (signing[0]) has that hash. Throws invalid_approval_transition when a
 * from → to pair is not in APPROVAL_TRANSITIONS (a programming error, not a race).
 */
export async function transitionApproval<C = JsonObject>(
  db: DbOrTx,
  p: { id: string; userId: string; from: readonly ApprovalStatus[]; to: ApprovalStatus; patch?: ApprovalPatch<C>; signingHash?: string; now?: Date },
): Promise<Approval<C> | null> {
  const from = checkStatuses("approval_status", p.from, APPROVAL_STATUSES);
  const [to] = checkStatuses("approval_status", [p.to], APPROVAL_STATUSES);
  if (from.length === 0) throw new PeraError("invalid_approval_transition", "transitionApproval needs at least one from status");
  for (const f of from) {
    if (!canTransitionApproval(f, to!)) {
      throw new PeraError("invalid_approval_transition", `approval cannot move from ${f} to ${to}`, { details: { from: f, to } });
    }
  }
  const now = timeParam(p.now ?? new Date());
  const params: unknown[] = [p.id, p.userId, to, from, now];
  const sets = ["status = $3", "updated_at = $5"];
  const set = (column: string, value: unknown, cast = "") => {
    params.push(value);
    sets.push(`${column} = $${params.length}${cast}`);
  };
  const patch = p.patch ?? {};
  if (patch.step !== undefined) set("step", patch.step);
  if (patch.card !== undefined) set("card", jsonParam(patch.card), "::jsonb");
  if (patch.signing !== undefined) set("signing", jsonParam(patch.signing), "::jsonb");
  if (patch.signatureDeadline !== undefined) set("signature_deadline", timeParamOrNull(patch.signatureDeadline), "::timestamptz");
  if (patch.expiresAt !== undefined) set("expires_at", timeParam(patch.expiresAt), "::timestamptz");
  if (patch.decidedAt !== undefined) set("decided_at", timeParamOrNull(patch.decidedAt), "::timestamptz");
  else if ((TERMINAL_APPROVAL_STATUSES as readonly string[]).includes(to!)) sets.push("decided_at = coalesce(decided_at, $5::timestamptz)");
  let guard = "";
  if (p.signingHash !== undefined) {
    params.push(p.signingHash.toLowerCase());
    guard = ` and lower(signing->0->>'hashHex') = $${params.length}`;
  }
  return first(
    db,
    `update approvals set ${sets.join(", ")} where id = $1 and user_id = $2 and status = any($4::text[])${guard} returning *`,
    params,
    (r) => toApproval<C>(r),
  );
}

export const getApproval = async <C = JsonObject>(db: DbOrTx, userId: string, id: string): Promise<Approval<C> | null> =>
  first(db, "select * from approvals where id = $1 and user_id = $2", [id, userId], (r) => toApproval<C>(r));

export const getApprovalByOperation = async <C = JsonObject>(db: DbOrTx, userId: string, operationId: string): Promise<Approval<C> | null> =>
  first(db, "select * from approvals where operation_id = $1 and user_id = $2", [operationId, userId], (r) => toApproval<C>(r));

/** GET /v1/approvals?status=: newest first, optionally filtered by one or more statuses. */
export async function listApprovals<C = JsonObject>(
  db: DbOrTx,
  p: { userId: string; status?: ApprovalStatus | readonly ApprovalStatus[] | null; limit?: number },
): Promise<Approval<C>[]> {
  const statuses = p.status ? checkStatuses("approval_status", typeof p.status === "string" ? [p.status] : p.status, APPROVAL_STATUSES) : null;
  return all(
    db,
    `select * from approvals where user_id = $1 and ($2::text[] is null or status = any($2::text[]))
     order by created_at desc, id desc limit $3`,
    [p.userId, statuses, pageSize(p.limit, 50, 200)],
    (r) => toApproval<C>(r),
  );
}

/** Open approvals whose card has not expired yet (the too_many_pending count). */
export async function countPendingApprovals(db: DbOrTx, userId: string, now: Date = new Date()): Promise<number> {
  const rows = await db.query<{ n: unknown }>(
    "select count(*)::int as n from approvals where user_id = $1 and status = any($2::text[]) and expires_at > $3",
    [userId, [...OPEN_APPROVAL_STATUSES], timeParam(now)],
  );
  return num(rows[0]?.n ?? 0);
}

/** Expiry job (all users): pending or awaiting_signature cards at or past expires_at → expired. */
export const listExpiredApprovals = async <C = JsonObject>(db: DbOrTx, now: Date = new Date()): Promise<Approval<C>[]> =>
  all(
    db,
    "select * from approvals where status in ('pending', 'awaiting_signature') and expires_at <= $1 order by expires_at, id",
    [timeParam(now)],
    (r) => toApproval<C>(r),
  );

/** Expiry job (all users): steps whose signing window passed → back to preparing. */
export const listApprovalsPastSignatureDeadline = async <C = JsonObject>(db: DbOrTx, now: Date = new Date()): Promise<Approval<C>[]> =>
  all(
    db,
    "select * from approvals where status = 'awaiting_signature' and signature_deadline <= $1 order by signature_deadline, id",
    [timeParam(now)],
    (r) => toApproval<C>(r),
  );

/** Recovery pass (all users): approvals in `status` last updated before `updatedBefore`, oldest first (at most 1000). */
export const listIdleApprovals = async <C = JsonObject>(db: DbOrTx, p: { status: ApprovalStatus; updatedBefore: Date; limit?: number }): Promise<Approval<C>[]> =>
  all(
    db,
    "select * from approvals where status = $1 and updated_at < $2 order by updated_at, id limit $3",
    [checkStatuses("approval_status", [p.status], APPROVAL_STATUSES)[0], timeParam(p.updatedBefore), pageSize(p.limit, 1000, 1000)],
    (r) => toApproval<C>(r),
  );

/** Startup reconciliation (all users): approvals a previous process left preparing, awaiting a signature or submitting. */
export const listInFlightApprovals = async <C = JsonObject>(db: DbOrTx): Promise<Approval<C>[]> =>
  all(
    db,
    "select * from approvals where status in ('preparing', 'awaiting_signature', 'submitting') order by created_at, id",
    [],
    (r) => toApproval<C>(r),
  );
