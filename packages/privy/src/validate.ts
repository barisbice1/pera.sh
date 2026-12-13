import { PeraError } from "@pera/core";
import type { RawSignRequest } from "./types";

/** Longest raw_sign deadline accepted. Catches seconds or microseconds passed where Privy wants Unix ms. */
export const MAX_REQUEST_EXPIRY_AHEAD_MS = 10 * 60_000;

// Privy ids are cuid2 strings or did:privy:… user ids. No dots or slashes: the SDK leaves "." unencoded
// in path segments, so ".." would walk out of /v1/wallets/{id}.
const ID_RE = /^[A-Za-z0-9:_-]{1,128}$/;
// Header-safe visible ASCII, within Privy's 256-character idempotency key limit.
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,256}$/;
const HASH_RE = /^[0-9a-fA-F]{64}$/;
const SIGNATURE_RE = /^[0-9a-fA-F]{128}$/;

const invalid = (message: string, details: Record<string, unknown>) => new PeraError("privy_invalid_request", message, { details });

export function requireId(value: unknown, field: string): string {
  if (typeof value !== "string" || !ID_RE.test(value)) throw invalid(`${field} is not a valid Privy id`, { field });
  return value;
}

/** 32-byte hash → 64 lower-case hex characters without 0x. */
export function normalizeHashHex(value: unknown): string {
  const raw = typeof value === "string" ? value.replace(/^0x/i, "") : "";
  if (!HASH_RE.test(raw)) throw invalid("hashHex must be a 32-byte hash as 64 hex characters", { field: "hashHex" });
  return raw.toLowerCase();
}

export function validateRawSignRequest(req: RawSignRequest, nowMs: number): RawSignRequest {
  if (typeof req !== "object" || req === null) throw invalid("raw sign request must be an object", { field: "request" });
  const hashHex = normalizeHashHex(req.hashHex);
  if (typeof req.idempotencyKey !== "string" || !IDEMPOTENCY_KEY_RE.test(req.idempotencyKey)) {
    throw invalid("idempotencyKey must be 1-256 visible ASCII characters", { field: "idempotencyKey" });
  }
  const expiry = req.requestExpiryMs;
  if (!Number.isSafeInteger(expiry) || expiry <= nowMs || expiry > nowMs + MAX_REQUEST_EXPIRY_AHEAD_MS) {
    throw invalid("requestExpiryMs must be a Unix timestamp in milliseconds within the next 10 minutes", {
      field: "requestExpiryMs",
      reason: Number.isSafeInteger(expiry) && expiry <= nowMs ? "in_past" : "out_of_range",
    });
  }
  return { hashHex, idempotencyKey: req.idempotencyKey, requestExpiryMs: expiry };
}

/** Privy answers `0x` + hex; an ed25519 signature is 64 bytes. Returns null for anything else. */
export function parseSignatureHex(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.replace(/^0x/i, "");
  return SIGNATURE_RE.test(raw) ? raw.toLowerCase() : null;
}
