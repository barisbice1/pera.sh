import { randomUUID } from "node:crypto";
import { PeraError, TOOLS, VERDICTS, type Tool, type Verdict } from "@pera/core";
import type { DbOrTx, Row } from "../client";
import {
  all,
  canonicalIsoMs,
  checkStatuses,
  first,
  iso,
  isDatetimeInputError,
  jsonParam,
  pageSize,
  str,
  strOrNull,
  timeParam,
  timeParamOrNull,
  type JsonObject,
} from "../rows";

/**
 * received: row opened before evaluation (plan 5.3 step 2) · pending_approval: ask, card open ·
 * running: allow path signing/submitting · submitted: auto bridge burned, mint pending ·
 * succeeded · failed: error after allow · unknown: outcome unknown (timeout; spend stays counted) ·
 * denied · rejected / expired: the owner rejected the card or it timed out.
 */
export const OPERATION_STATUSES = [
  "received",
  "pending_approval",
  "running",
  "submitted",
  "succeeded",
  "failed",
  "unknown",
  "denied",
  "rejected",
  "expired",
] as const;
export type OperationStatus = (typeof OPERATION_STATUSES)[number];

/** ask: the owner approves in the dashboard; auto: ran inside an active grant. */
export const OPERATION_MODES = ["ask", "auto"] as const;
export type OperationMode = (typeof OPERATION_MODES)[number];

export interface Operation<R = JsonObject> {
  id: string;
  userId: string;
  tokenId: string | null;
  clientRequestId: string | null;
  tool: Tool;
  /** The parsed tool input. */
  request: R;
  /** The assistant's reason, shown on the card. */
  reason: string;
  verdict: Verdict | null;
  /** Rule code of the decision (e.g. no_grant, cap.per_call). */
  rule: string | null;
  mode: OperationMode | null;
  status: OperationStatus;
  effects: unknown;
  result: unknown;
  createdAt: string;
  updatedAt: string;
}

function toOperation<R>(r: Row): Operation<R> {
  return {
    id: str(r.id),
    userId: str(r.user_id),
    tokenId: strOrNull(r.token_id),
    clientRequestId: strOrNull(r.client_request_id),
    tool: str(r.tool) as Tool,
    request: r.request as R,
    reason: str(r.reason),
    verdict: strOrNull(r.verdict) as Verdict | null,
    rule: strOrNull(r.rule),
    mode: strOrNull(r.mode) as OperationMode | null,
    status: str(r.status) as OperationStatus,
    effects: r.effects ?? null,
    result: r.result ?? null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export interface NewOperation<R extends object = JsonObject> {
  userId: string;
  tokenId?: string | null;
  /** The assistant's idempotency key; unique per token. */
  clientRequestId?: string | null;
  tool: Tool;
  request: R;
  reason: string;
  status?: OperationStatus;
  verdict?: Verdict | null;
  rule?: string | null;
  mode?: OperationMode | null;
  now?: Date;
}

/**
 * Opens the operation row. With a client_request_id that this token already used, nothing is inserted
 * and the existing operation comes back with created: false, so the caller returns its result (plan 5.8).
 */
export async function createOperation<R extends object = JsonObject>(
  db: DbOrTx,
  p: NewOperation<R>,
): Promise<{ operation: Operation<R>; created: boolean }> {
  checkStatuses("tool", [p.tool], TOOLS);
  const now = timeParam(p.now ?? new Date());
  const inserted = await first(
    db,
    `insert into operations (id, user_id, token_id, client_request_id, tool, request, reason, verdict, rule, mode, status, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $12)
     on conflict (token_id, client_request_id) where client_request_id is not null do nothing
     returning *`,
    [
      randomUUID(),
      p.userId,
      p.tokenId ?? null,
      p.clientRequestId ?? null,
      p.tool,
      jsonParam(p.request),
      p.reason,
      p.verdict ?? null,
      p.rule ?? null,
      p.mode ?? null,
      p.status ?? "received",
      now,
    ],
    (r) => toOperation<R>(r),
  );
  if (inserted) return { operation: inserted, created: true };
  const existing = await findOperationByClientRequestId<R>(db, {
    userId: p.userId,
    tokenId: p.tokenId ?? "",
    clientRequestId: p.clientRequestId ?? "",
  });
  if (!existing) throw new PeraError("db_inconsistent", "operation conflict without an existing row");
  return { operation: existing, created: false };
}

export const getOperation = async <R = JsonObject>(db: DbOrTx, userId: string, id: string): Promise<Operation<R> | null> =>
  first(db, "select * from operations where id = $1 and user_id = $2", [id, userId], (r) => toOperation<R>(r));

export const findOperationByClientRequestId = async <R = JsonObject>(
  db: DbOrTx,
  p: { userId: string; tokenId: string; clientRequestId: string },
): Promise<Operation<R> | null> =>
  first(
    db,
    "select * from operations where token_id = $1 and client_request_id = $2 and user_id = $3",
    [p.tokenId, p.clientRequestId, p.userId],
    (r) => toOperation<R>(r),
  );

export interface OperationPatch {
  status?: OperationStatus;
  verdict?: Verdict | null;
  rule?: string | null;
  mode?: OperationMode | null;
  effects?: unknown;
  result?: unknown;
}

/**
 * Updates the given fields (and updated_at). With `from`, only while the status is one of them (compare and
 * set). Null when the operation is not this user's or the guard failed. Passing null clears a field.
 */
export async function updateOperation<R = JsonObject>(
  db: DbOrTx,
  p: { id: string; userId: string; patch: OperationPatch; from?: readonly OperationStatus[]; now?: Date },
): Promise<Operation<R> | null> {
  const params: unknown[] = [p.id, p.userId, timeParam(p.now ?? new Date())];
  const sets = ["updated_at = $3"];
  const set = (column: string, value: unknown, cast = "") => {
    params.push(value);
    sets.push(`${column} = $${params.length}${cast}`);
  };
  const { patch } = p;
  if (patch.status !== undefined) set("status", checkStatuses("operation_status", [patch.status], OPERATION_STATUSES)[0]);
  if (patch.verdict !== undefined) set("verdict", patch.verdict === null ? null : checkStatuses("verdict", [patch.verdict], VERDICTS)[0]);
  if (patch.rule !== undefined) set("rule", patch.rule);
  if (patch.mode !== undefined) set("mode", patch.mode === null ? null : checkStatuses("operation_mode", [patch.mode], OPERATION_MODES)[0]);
  if (patch.effects !== undefined) set("effects", jsonParam(patch.effects), "::jsonb");
  if (patch.result !== undefined) set("result", jsonParam(patch.result), "::jsonb");
  let guard = "";
  if (p.from) {
    params.push(checkStatuses("operation_status", p.from, OPERATION_STATUSES));
    guard = ` and status = any($${params.length}::text[])`;
  }
  return first(
    db,
    `update operations set ${sets.join(", ")} where id = $1 and user_id = $2${guard} returning *`,
    params,
    (r) => toOperation<R>(r),
  );
}

/**
 * Jobs and startup reconciliation (all users): operations whose status is one of `statuses` (e.g. running
 * after a restart), last updated at or before `updatedBefore` when given, oldest first.
 */
export async function listOperationsByStatus<R = JsonObject>(
  db: DbOrTx,
  p: { statuses: readonly OperationStatus[]; updatedBefore?: Date | string | null; limit?: number },
): Promise<Operation<R>[]> {
  return all(
    db,
    `select * from operations
     where status = any($1::text[]) and ($2::timestamptz is null or updated_at <= $2::timestamptz)
     order by updated_at, id limit $3`,
    [checkStatuses("operation_status", p.statuses, OPERATION_STATUSES), timeParamOrNull(p.updatedBefore), pageSize(p.limit, 100, 1000)],
    (r) => toOperation<R>(r),
  );
}

export interface OperationPage<R = JsonObject> {
  items: Operation<R>[];
  /** Pass back as `cursor` for the next (older) page; null on the last page. */
  nextCursor: string | null;
}

const encodeCursor = (o: { createdAt: string; id: string }): string => Buffer.from(JSON.stringify([o.createdAt, o.id])).toString("base64url");

const invalidCursor = (): PeraError => new PeraError("invalid_cursor", "invalid cursor");

/** Operation ids are UUIDs; a cursor id outside this shape (NUL included) never reaches SQL. */
const CURSOR_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

/** [createdAt, id] as encodeCursor writes them: createdAt exactly toISOString's form, in years 0001-9999. */
function decodeCursor(cursor: string): { createdAt: string; id: string } {
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  if (!Array.isArray(v) || v.length !== 2) throw invalidCursor();
  const [createdAt, id] = v as [unknown, unknown];
  if (typeof createdAt !== "string" || canonicalIsoMs(createdAt) === null) throw invalidCursor();
  if (typeof id !== "string" || !CURSOR_ID_RE.test(id)) throw invalidCursor();
  return { createdAt, id };
}

/**
 * The Geçmiş screen (GET /v1/operations?verdict=&cursor=): newest first, deny included, keyset-paginated
 * on (created_at, id). Throws invalid_cursor for a malformed cursor, and for one whose timestamp
 * Postgres refuses after all.
 */
export async function listOperations<R = JsonObject>(
  db: DbOrTx,
  p: { userId: string; verdict?: Verdict | null; cursor?: string | null; limit?: number },
): Promise<OperationPage<R>> {
  const limit = pageSize(p.limit, 50, 200);
  const after = p.cursor ? decodeCursor(p.cursor) : null;
  const verdict = p.verdict ? checkStatuses("verdict", [p.verdict], VERDICTS)[0] : null;
  let rows: Operation<R>[];
  try {
    rows = await all(
      db,
      `select * from operations
       where user_id = $1
         and ($2::text is null or verdict = $2::text)
         and ($3::timestamptz is null or (created_at, id) < ($3::timestamptz, $4::text))
       order by created_at desc, id desc
       limit $5`,
      [p.userId, verdict, after?.createdAt ?? null, after?.id ?? null, limit + 1],
      (r) => toOperation<R>(r),
    );
  } catch (e) {
    // The cursor's timestamp is the query's only datetime input.
    if (after && isDatetimeInputError(e)) throw invalidCursor();
    throw e;
  }
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, nextCursor: rows.length > limit && last ? encodeCursor(last) : null };
}
