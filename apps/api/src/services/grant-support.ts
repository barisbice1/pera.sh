/**
 * Pure pieces of the auto grant lifecycle (plan 5.6): how long a new grant lasts, the dashboard's view
 * of a grant row, when a grant is still in force, and the errors services/grants.ts throws. No I/O here.
 */
import { PeraError } from "@pera/core";
import { stellarTxUrl } from "@pera/core/explorer";
import type { Grant } from "@pera/db";
import { DAY_MS, GRANT_DEFAULT_DAYS, GRANT_MAX_DAYS, GRANT_MAX_MS, grantRulesHash, type GrantRules } from "@pera/policy";
import type { SubmitResult } from "@pera/stellar";
import { OWNER_TX_TIMEOUT_SEC } from "@pera/stellar/pure";
import type { GrantView } from "./types";

/** A grants row whose rules are the GrantRules the owner signed. */
export type GrantRow = Grant<GrantRules>;

/** GrantRulesSchema accepts at most 20 agent token hashes. */
export const GRANT_MAX_AGENTS = 20;

const invalidDuration = (message: string): PeraError => new PeraError("invalid_grant_duration", message);

/**
 * Length of a new grant in milliseconds (plan 5.6, D2.12): `days` 1-30, 7 by default. `seconds` exists
 * for local runs and tests only: refused unless GRANT_MIN_SECONDS is set, and then at least that long
 * and at most 30 days. Throws PeraError("invalid_grant_duration") (400).
 */
export function grantDurationMs(input: { days?: number | undefined; seconds?: number | undefined }, minSeconds: number | undefined): number {
  const { days, seconds } = input;
  if (seconds !== undefined) {
    if (days !== undefined) throw invalidDuration("Send days or seconds, not both.");
    if (minSeconds === undefined) throw invalidDuration(`Grants are set in days (1-${GRANT_MAX_DAYS}); seconds are not accepted on this deployment.`);
    if (!Number.isSafeInteger(seconds)) throw invalidDuration("seconds must be a whole number.");
    if (seconds < minSeconds) throw invalidDuration(`A grant lasts at least ${minSeconds} seconds on this deployment.`);
    if (seconds * 1000 > GRANT_MAX_MS) throw invalidDuration(`A grant lasts at most ${GRANT_MAX_DAYS} days.`);
    return seconds * 1000;
  }
  const d = days ?? GRANT_DEFAULT_DAYS;
  if (!Number.isInteger(d) || d < 1 || d > GRANT_MAX_DAYS) throw invalidDuration(`days must be a whole number from 1 to ${GRANT_MAX_DAYS}.`);
  return d * DAY_MS;
}

/**
 * The dashboard's view of a grant row. `rules` are passed on exactly as stored, never re-normalised:
 * the browser hashes them itself (verifyGrantRules) and must see what the hash covers.
 */
export function grantView(g: GrantRow): GrantView {
  return {
    id: g.id,
    status: g.status,
    endReason: g.endReason,
    rules: g.rules,
    rulesHash: g.rulesHash,
    signerId: g.signerId,
    expiresAt: g.expiresAt,
    manageDataTx: g.manageDataTx,
    createdAt: g.createdAt,
    recordedAt: g.recordedAt,
    activatedAt: g.activatedAt,
    endedAt: g.endedAt,
    explorer: g.manageDataTx ? stellarTxUrl(g.manageDataTx) : null,
  };
}

/**
 * True when the stored rules still hash to the stored rules_hash. The column alone is never trusted
 * (plan 5.2): a grant whose rules were changed in the database is not recorded, activated or published.
 */
export function rulesMatchHash(g: Pick<GrantRow, "rules" | "rulesHash">): boolean {
  try {
    return grantRulesHash(g.rules) === g.rulesHash;
  } catch {
    // Stored JSON that JCS cannot represent matches no hash.
    return false;
  }
}

/**
 * A grant pera could still act on, or that is about to be activated: recorded or active, before its
 * expiry, and its hash is the pera.grant value on chain (`onChain`, read uncached).
 */
export const isInForce = (g: Pick<GrantRow, "status" | "expiresAt" | "rulesHash">, onChain: string | null, nowMs: number): boolean =>
  (g.status === "recorded" || g.status === "active") && nowMs < Date.parse(g.expiresAt) && onChain === g.rulesHash;

/** Why an action does not apply to the grant as it is: PeraError("grant_state") (409) with this as details.reason. */
export type GrantStateReason =
  | "not_draft"
  | "not_recorded"
  | "expired"
  | "activation_expired"
  | "rules_mismatch"
  | "record_superseded"
  | "changed"
  | "signer_changed"
  | "signer_not_added"
  | "record_mismatch"
  | "valid_grant";

export function grantStateError(reason: GrantStateReason, message: string, g: Pick<GrantRow, "id" | "status">, extra: Record<string, unknown> = {}): PeraError {
  return new PeraError("grant_state", message, { details: { reason, grantId: g.id, status: g.status, ...extra } });
}

function recordFailureMessage(code: string, operationCodes: readonly string[], rejected: boolean): string {
  if (code === "tx_bad_seq") {
    return "Your account's sequence number moved after this grant transaction was built (tx_bad_seq): create the grant again for a fresh transaction.";
  }
  if (code === "tx_too_late") {
    return `The grant transaction expired before it reached the network (tx_too_late): create the grant again and sign it within ${OWNER_TX_TIMEOUT_SEC / 60} minutes.`;
  }
  const codes = [code, ...operationCodes].join(", ");
  return rejected
    ? `The network refused the grant transaction (${codes}); nothing was charged and the grant is still a draft.`
    : `The grant transaction failed on chain (${codes}); its fee was charged and the grant is still a draft.`;
}

/**
 * A grant record transaction the network refused or that failed on chain. The error code is the
 * network's result code (tx_bad_seq, tx_too_late, tx_failed, …) so the dashboard can tell a stale
 * transaction (create the grant again) from anything else.
 */
export function recordFailedError(r: SubmitResult): PeraError {
  const code = r.resultCode ?? "tx_failed";
  const operationCodes = r.operationCodes ?? [];
  const rejected = r.rejected ?? false;
  return new PeraError(code, recordFailureMessage(code, operationCodes, rejected), {
    details: { hash: r.hash, resultCode: code, operationCodes: [...operationCodes], rejected },
  });
}
