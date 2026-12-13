// Adapted from pera-wallet@09cf7f73:apps/api/src/errors.ts
// Smart-account, paywall and rule-violation error classes are gone; every expected failure is a
// PeraError with a stable code, mapped to an HTTP status here.
import { childLogger, isPeraError, type PeraError } from "@pera/core";
import type { FastifyError, FastifyInstance } from "fastify";
import { ZodError } from "zod";

const log = childLogger("api.errors");

/** HTTP status per PeraError code; anything unlisted is 400 for *_invalid/invalid_*, else 500. */
const STATUS: Record<string, number> = {
  unauthorized: 401,
  invalid_identity_token: 401,
  token_invalid: 401,
  forbidden: 403,
  pat_not_allowed: 403,
  dashboard_token_not_allowed: 403,
  origin_not_allowed: 403,
  not_found: 404,
  approval_not_found: 404,
  grant_not_found: 404,
  operation_not_found: 404,
  token_not_found: 404,
  wallet_missing: 409,
  wallet_conflict: 409,
  conflict: 409,
  approval_state: 409,
  grant_state: 409,
  stale_card: 409,
  too_many_pending: 429,
  rate_limited: 429,
  privy_unavailable: 503,
  stellar_unavailable: 503,
  rpc_error: 503,
  horizon_error: 503,
  soroswap_unavailable: 503,
  iris_unavailable: 503,
};

export function statusFor(code: string): number {
  const known = STATUS[code];
  if (known !== undefined) return known;
  if (code.startsWith("invalid_") || code.endsWith("_invalid") || code === "bad_request" || code === "bad_signature") return 400;
  return 500;
}

export interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

export const errorBody = (code: string, message: string, details?: unknown): ErrorBody => ({
  error: details === undefined ? { code, message } : { code, message, details },
});

/** One shape for every error: { error: { code, message, details? } }. Details never carry secrets. */
export function registerErrorHandler(app: FastifyInstance): void {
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
    const status = typeof fe.statusCode === "number" && fe.statusCode >= 400 ? fe.statusCode : 500;
    if (status >= 500) log.error({ err, route: req.routeOptions.url }, "unhandled error");
    return reply.status(status).send(errorBody(status >= 500 ? "internal" : (fe.code ?? "error").toLowerCase(), status >= 500 ? "Internal error." : fe.message));
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send(errorBody("not_found", "No such route.")));
}
