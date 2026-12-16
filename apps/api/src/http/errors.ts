// Adapted from pera-wallet@09cf7f73:apps/api/src/errors.ts
// Smart-account, paywall and rule-violation error classes are gone; every expected failure is a
// PeraError with a stable code, mapped to an HTTP status here.
import { childLogger, isPeraError, type Logger, type PeraError } from "@pera/core";
import type { FastifyError, FastifyInstance } from "fastify";
import { ZodError } from "zod";

/** HTTP status per PeraError code; anything unlisted is 400 for *_invalid/invalid_*, else 500. */
const STATUS: Record<string, number> = {
  unauthorized: 401,
  invalid_identity_token: 401,
  token_invalid: 401,
  /** GET /v1/events/stream: the one-use ticket is missing, used or expired. */
  ticket_invalid: 401,
  forbidden: 403,
  pat_not_allowed: 403,
  dashboard_token_not_allowed: 403,
  origin_not_allowed: 403,
  not_found: 404,
  approval_not_found: 404,
  grant_not_found: 404,
  operation_not_found: 404,
  token_not_found: 404,
  bridge_destination_not_found: 404,
  wallet_missing: 409,
  wallet_conflict: 409,
  wallet_has_signers: 409,
  wallet_not_owned: 409,
  wallet_not_funded: 409,
  conflict: 409,
  approval_state: 409,
  grant_state: 409,
  stale_card: 409,
  owner_tx_not_allowed: 400,
  /** POST /mcp: a JSON-RPC batch with more tools/call messages than may run at once. */
  batch_too_large: 400,
  /** POST /v1/agent-tokens: the owner already holds the most active tokens allowed. */
  too_many_agent_tokens: 409,
  body_too_large: 413,
  unsupported_media_type: 415,
  too_many_pending: 429,
  rate_limited: 429,
  friendbot_failed: 502,
  privy_unavailable: 503,
  stellar_unavailable: 503,
  rpc_error: 503,
  horizon_error: 503,
  soroswap_unavailable: 503,
  iris_unavailable: 503,

  // Tool and grant errors that reach REST: prepare re-resolves and rebuilds a card's steps, and
  // grants.record submits the owner's grant transaction.
  /** Bad input that is not named invalid_*. */
  swap_invalid_amount: 400,
  swap_invalid_asset: 400,
  swap_invalid_input: 400,
  swap_invalid_slippage: 400,
  swap_same_asset: 400,
  contract_args_missing: 400,
  contract_args_unexpected: 400,
  contract_fn_unknown: 400,
  unknown_function: 400,
  auth_entry_not_account: 400,
  auth_entry_wrong_signer: 400,
  bridge_amount_too_small: 400,
  bridge_amount_not_normalised: 400,
  wrong_network: 400,
  /** Well-formed, but pera cannot act on it as it stands. */
  tx_expired: 422,
  tx_not_assembled: 422,
  tx_auth_unsigned: 422,
  fee_bump_needs_fee_source: 422,
  fee_bump_unsigned: 422,
  auth_entry_expired: 422,
  auth_entry_not_owner: 422,
  auth_entry_source_account: 422,
  auth_entry_unsupported: 422,
  foreign_auth_required: 422,
  source_not_owner: 422,
  trustline_not_allowed: 422,
  simulation_failed: 422,
  simulation_restore_required: 422,
  contract_spec_unavailable: 422,
  no_route: 422,
  soroswap_no_route: 422,
  soroswap_token_not_found: 422,
  soroswap_token_ambiguous: 422,
  bridge_fee_too_high: 422,
  pay_url_blocked: 422,
  pay_method_not_allowed: 422,
  x402_no_offer: 422,
  x402_not_402: 422,
  x402_bad_402: 422,
  x402_offer_unsupported: 422,
  x402_fees_not_sponsored: 422,
  /** The wallet, the card or the chain moved: look again, then retry. */
  account_not_found: 409,
  chain_tx_conflict: 409,
  operation_aborted: 409,
  operation_moved: 409,
  pay_aborted: 409,
  approval_expired: 409,
  approval_rejected: 409,
  signing_window_passed: 409,
  signer_missing: 409,
  signer_removed: 409,
  bridge_destination_missing: 409,
  bridge_destination_mismatch: 409,
  soroswap_quote_stale: 409,
  soroswap_quote_mismatch: 409,
  soroswap_trustline_required: 409,
  soroswap_action_required: 409,
  x402_offer_changed: 409,
  x402_attempt_closed: 409,
  x402_client_busy: 409,
  x402_insufficient_balance: 409,
  x402_trustline_missing: 409,
  soroswap_rate_limited: 429,
  iris_rate_limited: 429,
  /** An upstream service answered with something pera cannot use. */
  privy_failed: 502,
  privy_invalid_request: 502,
  swap_xdr_rejected: 502,
  soroswap_bad_quote: 502,
  soroswap_bad_request: 502,
  soroswap_bad_response: 502,
  soroswap_http_error: 502,
  soroswap_simulation_failed: 502,
  quote_failed: 502,
  horizon_bad_response: 502,
  horizon_paths_failed: 502,
  iris_bad_response: 502,
  iris_http_error: 502,
  iris_fee_missing: 502,
  simulation_invalid: 502,
  pay_fetch_failed: 502,
  pay_body_too_large: 502,
  x402_failed: 502,
  x402_payment_build_failed: 502,
  /** pera's own configuration or a dependency is down. */
  horizon_unavailable: 503,
  soroswap_unauthorized: 503,
  soroswap_contracts_changed: 503,
  tool_unavailable: 503,
  db_unavailable: 503,
  db_locked: 503,
  /** Sent, outcome not known yet: send the same signed transaction again or check later; never sign anew. */
  submit_unknown: 504,
  tx_unknown: 504,
  soroswap_timeout: 504,
  iris_timeout: 504,
  pay_timeout: 504,
};

/** The STATUS table, read-only, for the OpenAPI generator (statusFor's other rules are not in it). */
export const ERROR_STATUS: Readonly<Record<string, number>> = Object.freeze({ ...STATUS });

export function statusFor(code: string): number {
  const known = STATUS[code];
  if (known !== undefined) return known;
  if (code.startsWith("invalid_") || code.endsWith("_invalid") || code === "bad_request" || code === "bad_signature") return 400;
  // The network's result code for a transaction pera submitted (grants.record): tx_bad_seq, tx_too_late, tx_failed, …
  if (/^tx_[a-z_]+$/.test(code)) return 409;
  return 500;
}

export interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

export const errorBody = (code: string, message: string, details?: unknown): ErrorBody => ({
  error: details === undefined ? { code, message } : { code, message, details },
});

/**
 * Stable codes for Fastify's own client errors (body parsing, size, media type), so no FST_ERR_*
 * name leaks into the API contract.
 */
function fastifyClientCode(status: number): string {
  switch (status) {
    case 400:
      return "invalid_request";
    case 404:
      return "not_found";
    case 405:
      return "method_not_allowed";
    case 413:
      return "body_too_large";
    case 415:
      return "unsupported_media_type";
    default:
      return "bad_request";
  }
}

/**
 * One shape for every error: { error: { code, message, details? } }. Details never carry secrets.
 * Server-side failures (5xx) are logged through `log` (the AppContext logger in the app); client
 * errors are not, the request log has their status.
 */
export function registerErrorHandler(app: FastifyInstance, log: Pick<Logger, "error"> = childLogger("api.errors")): void {
  app.setErrorHandler((err: FastifyError | PeraError | ZodError | Error, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send(errorBody("invalid_request", "The request does not match the schema.", err.issues));
    }
    if (isPeraError(err)) {
      const status = statusFor(err.code);
      if (status >= 500) log.error({ code: err.code, err: err.message, route: req.routeOptions.url }, "request failed");
      return reply.status(status).send(errorBody(err.code, err.message, err.details));
    }
    const fe = err as FastifyError;
    if (fe.validation) return reply.status(400).send(errorBody("invalid_request", fe.message));
    const status = typeof fe.statusCode === "number" && fe.statusCode >= 400 && fe.statusCode < 600 ? fe.statusCode : 500;
    if (status >= 500) {
      log.error({ err, route: req.routeOptions.url }, "unhandled error");
      return reply.status(status).send(errorBody("internal", "Internal error."));
    }
    return reply.status(status).send(errorBody(fastifyClientCode(status), fe.message));
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send(errorBody("not_found", "No such route.")));
}
