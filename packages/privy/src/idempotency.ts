import { createHash } from "node:crypto";
import { PeraError } from "@pera/core";
import { normalizeHashHex } from "./validate";

/** raw_sign deadline (plan 5.6): long enough for one retry, short enough that a stuck request dies. */
export const REQUEST_EXPIRY_TTL_MS = 30_000;

/**
 * Idempotency key for one server signature: hex(sha256(operationId + ':' + hash)) (plan 5.6).
 * One key per signature, because Privy answers a reused key with a different body with 400 for 24 hours.
 * The hash is normalised (lower case, no 0x) so callers cannot produce two keys for the same signature.
 */
export function idempotencyKeyFor(operationId: string, hashHex: string): string {
  if (typeof operationId !== "string" || operationId.length === 0) {
    throw new PeraError("privy_invalid_request", "operationId must be a non-empty string", { details: { field: "operationId" } });
  }
  return createHash("sha256").update(`${operationId}:${normalizeHashHex(hashHex)}`).digest("hex");
}

/** Absolute raw_sign deadline in Unix milliseconds (the privy-request-expiry header). */
export function requestExpiry(nowMs: number = Date.now(), ttlMs: number = REQUEST_EXPIRY_TTL_MS): number {
  return Math.floor(nowMs) + ttlMs;
}
