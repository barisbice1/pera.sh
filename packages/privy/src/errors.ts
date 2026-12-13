import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError, PrivyAPIError } from "@privy-io/node";
import { PeraError, isPeraError } from "@pera/core";

/** Stable codes this package throws (PeraError.code). */
export const PRIVY_ERROR = {
  /** pera's authorization key is not (or no longer) an additional signer on the wallet: deny + end the grant. */
  signerMissing: "signer_missing",
  invalidIdentityToken: "invalid_identity_token",
  /** 4xx other than a signer rejection, bad input, or a local SDK error. Not retryable as is. */
  invalidRequest: "privy_invalid_request",
  /** 5xx, 408/409/429, request_expired, network failure or timeout. Retryable. */
  unavailable: "privy_unavailable",
  /** Privy answered 2xx with something unusable (e.g. a signature that does not verify). */
  unexpectedResponse: "privy_unexpected_response",
} as const;
export type PrivyErrorCode = (typeof PRIVY_ERROR)[keyof typeof PRIVY_ERROR];

export type PrivyOperation =
  | "identity.verify"
  | "identity.jwks"
  | "wallets.list"
  | "wallets.get"
  | "key_quorums.get"
  | "wallets.raw_sign";

/** What PeraError.details carries for Privy failures. Never tokens, keys or signatures. */
export interface PrivyErrorDetails {
  op: PrivyOperation;
  status?: number;
  /** Error code from Privy's JSON body, e.g. zero_correct_authorization_signatures. */
  privyCode?: string;
  privyMessage?: string;
  requestId?: string;
  reason?: string;
  walletId?: string;
}

export const privyError = (code: PrivyErrorCode, message: string, details: PrivyErrorDetails, cause?: unknown): PeraError =>
  new PeraError(code, message, { details: { ...details }, ...(cause === undefined ? {} : { cause }) });

/**
 * Body codes from Privy's API error reference that mean the authorization signatures did not satisfy
 * the wallet. On raw_sign they all mean pera's key cannot sign for this wallet (any more).
 */
export const SIGNER_REJECTION_CODES: ReadonlySet<string> = new Set([
  "missing_or_empty_authorization_header",
  "zero_correct_authorization_signatures",
  "insufficient_correct_authorization_signatures",
  "incorrect_quantity_of_authorization_signatures",
]);
// A 401 with one of these is about the request or the app secret, not about the signer: ending a grant
// over a slow request or a read-only secret would be wrong.
const NOT_SIGNER_CODES: ReadonlySet<string> = new Set([
  "request_expired",
  "insufficient_app_secret_permissions",
  "no_valid_user_session_keys",
  "user_session_keys_expired",
]);
const RETRYABLE_STATUS: ReadonlySet<number> = new Set([408, 409, 425, 429]);
// The request reached Privy after its privy-request-expiry deadline: a timeout, retryable with a fresh expiry.
const RETRYABLE_CODES: ReadonlySet<string> = new Set(["request_expired"]);

/** Privy documents no request-id header; these are the usual candidates (the Day-1 gate records which one appears). */
export const REQUEST_ID_HEADERS = ["x-request-id", "privy-request-id", "x-privy-request-id", "request-id", "cf-ray"] as const;

export function requestIdFrom(headers: Headers | undefined): string | undefined {
  if (!headers) return undefined;
  for (const name of REQUEST_ID_HEADERS) {
    const value = headers.get(name);
    if (value) return value.slice(0, 128);
  }
  return undefined;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const CODE_RE = /^[a-z][a-z0-9_]{2,80}$/;

/** Privy's error body shape is not documented; look for a snake_case code in the likely places. */
export function privyErrorCode(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  for (const candidate of [body.code, body.error_code, isRecord(body.error) ? body.error.code : undefined]) {
    if (typeof candidate === "string" && CODE_RE.test(candidate)) return candidate;
  }
  return typeof body.error === "string" && CODE_RE.test(body.error) ? body.error : undefined;
}

export function privyErrorMessage(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  for (const candidate of [body.message, body.error, isRecord(body.error) ? body.error.message : undefined]) {
    if (typeof candidate === "string" && candidate.length > 0) return scrubText(candidate, 300);
  }
  return undefined;
}

const JWT_RE = /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;
const PEM_RE = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g;
const BLOB_RE = /[A-Za-z0-9+/_-]{80,}={0,2}/g;

/**
 * Removes anything that could be a credential from text headed for logs or evidence: JWTs, PEM blocks
 * and long base64 runs (a P-256 PKCS#8 key is ~92-184 characters). Pure hex runs (hashes, signatures)
 * are kept: they are public by design.
 */
export function scrubText(text: string, maxLength = 2_000): string {
  const scrubbed = text
    .replace(JWT_RE, "[jwt]")
    .replace(PEM_RE, "[pem]")
    .replace(BLOB_RE, (m) => (/^[0-9a-fA-F]+$/.test(m) ? m : "[redacted]"));
  return scrubbed.length > maxLength ? `${scrubbed.slice(0, maxLength)}…` : scrubbed;
}

const SECRET_KEY_RE = /authorization|cookie|secret|password|private|token|jwt|signature_header|mfa/i;

/** Deep copy of a JSON-like value with credential-looking strings and secret-named fields redacted. */
export function scrubValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[depth]";
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => scrubValue(v, depth + 1));
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, SECRET_KEY_RE.test(k) && typeof v === "string" ? "[redacted]" : scrubValue(v, depth + 1)]),
    );
  }
  return value;
}

/** Response headers worth keeping as evidence: request ids, rate limits, retry hints. Never auth headers. */
export function interestingHeaders(headers: Headers | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  headers?.forEach((value, name) => {
    if (/request|trace|ray|correlation|ratelimit|retry/i.test(name) && !SECRET_KEY_RE.test(name)) out[name] = value.slice(0, 200);
  });
  return out;
}

export interface PrivyFailureSummary {
  kind: "api" | "timeout" | "connection" | "aborted" | "local" | "pera" | "unknown";
  /** Set when the error went through this package's classification. */
  peraCode?: string;
  status?: number;
  privyCode?: string;
  message: string;
  requestId?: string;
  /** Privy's error body, scrubbed. */
  body?: unknown;
  headers?: Record<string, string>;
}

/** Evidence-friendly view of any error thrown by the Privy SDK (or by this package). */
export function summarizePrivyError(err: unknown): PrivyFailureSummary {
  if (isPeraError(err)) {
    const inner = err.cause === undefined ? undefined : summarizePrivyError(err.cause);
    return { ...(inner ?? {}), kind: inner?.kind ?? "pera", peraCode: err.code, message: inner?.message ?? scrubText(err.message, 300) };
  }
  if (err instanceof APIConnectionTimeoutError) return { kind: "timeout", message: "request timed out" };
  if (err instanceof APIUserAbortError) return { kind: "aborted", message: "request aborted" };
  if (err instanceof APIConnectionError) return { kind: "connection", message: scrubText(err.message, 300) };
  if (err instanceof APIError) {
    const privyCode = privyErrorCode(err.error);
    const requestId = requestIdFrom(err.headers);
    return {
      kind: "api",
      ...(err.status === undefined ? {} : { status: err.status }),
      ...(privyCode ? { privyCode } : {}),
      // The SDK's own message is "<status> <whole JSON body>"; Privy's message field reads better.
      message: privyErrorMessage(err.error) ?? scrubText(err.message, 300),
      ...(requestId ? { requestId } : {}),
      ...(err.error === undefined ? {} : { body: scrubValue(err.error) }),
      headers: interestingHeaders(err.headers),
    };
  }
  if (err instanceof PrivyAPIError) return { kind: "local", message: scrubText(err.message, 300) };
  return { kind: "unknown", message: scrubText(err instanceof Error ? err.message : String(err), 300) };
}

/**
 * Maps an SDK error to a PeraError (plan 5.3/5.6). On raw_sign, a signature-family body code or a 401
 * means pera's key no longer satisfies the wallet: signer_missing, which the pipeline turns into
 * deny(signer_removed) + ended(signer_missing). Reads never produce signer_missing: they carry no
 * authorization signature, so a 401 there means bad app credentials.
 */
export function classifyPrivyError(err: unknown, op: PrivyOperation, extra: Partial<PrivyErrorDetails> = {}): PeraError {
  if (isPeraError(err)) return err;
  const base: PrivyErrorDetails = { ...extra, op };

  if (err instanceof APIConnectionTimeoutError) return privyError(PRIVY_ERROR.unavailable, `Privy ${op} timed out`, { ...base, reason: "timeout" }, err);
  if (err instanceof APIUserAbortError) return privyError(PRIVY_ERROR.unavailable, `Privy ${op} was aborted`, { ...base, reason: "aborted" }, err);
  if (err instanceof APIConnectionError) return privyError(PRIVY_ERROR.unavailable, `Privy ${op} could not connect`, { ...base, reason: "network" }, err);

  if (err instanceof APIError && typeof err.status === "number") {
    const status = err.status;
    const privyCode = privyErrorCode(err.error);
    const privyMessage = privyErrorMessage(err.error);
    const requestId = requestIdFrom(err.headers);
    const details: PrivyErrorDetails = {
      ...base,
      status,
      ...(privyCode ? { privyCode } : {}),
      ...(privyMessage ? { privyMessage } : {}),
      ...(requestId ? { requestId } : {}),
    };
    if (op === "wallets.raw_sign") {
      const signerRejected = (privyCode !== undefined && SIGNER_REJECTION_CODES.has(privyCode)) || (status === 401 && !(privyCode && NOT_SIGNER_CODES.has(privyCode)));
      if (signerRejected) return privyError(PRIVY_ERROR.signerMissing, "Privy refused pera's authorization key for this wallet", details, err);
    }
    if (status >= 500 || RETRYABLE_STATUS.has(status) || (privyCode !== undefined && RETRYABLE_CODES.has(privyCode))) {
      return privyError(PRIVY_ERROR.unavailable, `Privy ${op} failed with ${status}`, details, err);
    }
    return privyError(PRIVY_ERROR.invalidRequest, `Privy rejected ${op} with ${status}`, details, err);
  }

  if (err instanceof PrivyAPIError) {
    return privyError(PRIVY_ERROR.invalidRequest, `Privy SDK error in ${op}`, { ...base, reason: scrubText(err.message, 200) }, err);
  }
  return privyError(PRIVY_ERROR.invalidRequest, `Unexpected error in ${op}`, { ...base, reason: "unexpected" }, err);
}
