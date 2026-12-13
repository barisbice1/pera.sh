import { PeraError, STELLAR_NETWORK, childLogger, errorMessage, isPeraError } from "@pera/core";
import type { X402Offer } from "@pera/policy";
import type { x402Client } from "@x402/core/client";
import { decodePaymentResponseHeader } from "@x402/core/http";
import { wrapFetchWithPayment } from "@x402/fetch";
import { InsufficientBalanceError, SimulationFailedError, TrustlineMissingError } from "@x402/stellar";
import { z } from "zod";
import { isTruncated, readBody, toUntrustedBody, type UntrustedBody } from "./body";
import { beginPayment, endPayment, type PaymentSlot } from "./client";
import { isGuardedFetch, type GuardedFetchFn } from "./guardedFetch";
import { unsupportedOfferReason } from "./parse";

const log = childLogger("x402.pay");

/** The paid request waits at most min(maxTimeoutSeconds, 90) seconds (plan 5.4). */
export const PAID_REQUEST_MAX_SECONDS = 90;
/** The paid response body is read up to 64 KB and cut there; the payment is not undone. */
export const PAID_BODY_MAX_BYTES = 64 * 1024;
/** Up to 8 KB of the body goes back to the assistant, marked as untrusted content. */
export const OUTPUT_BODY_MAX_BYTES = 8 * 1024;

const SettleResponseSchema = z.object({
  success: z.boolean(),
  transaction: z.string(),
  network: z.string(),
  payer: z.string().optional(),
  errorReason: z.string().optional(),
  errorMessage: z.string().optional(),
});

/** The facilitator's settlement as the resource reported it (PAYMENT-RESPONSE). */
export type SettlementInfo = z.infer<typeof SettleResponseSchema>;

export interface PayWithX402Options {
  url: string;
  /** Must come from createGuardedFetch. */
  fetch: GuardedFetchFn;
  /** From createX402Client, with the signer for this payment. */
  client: x402Client;
  /** The offer on the card / in the policy decision; any other offer is refused. */
  expected: X402Offer;
  /** Deadline of the unpaid request that re-reads the 402. */
  timeoutMs: number;
  /** Read cap of the paid body (default 64 KB). */
  maxBodyBytes?: number;
  /** Size of the body returned (default 8 KB). */
  outputBytes?: number;
  /** Aborts the attempt until the paid request is sent; after that only its own deadline applies. */
  signal?: AbortSignal;
}

export interface PayResult {
  status: number;
  contentType: string | null;
  body: UntrustedBody;
  /** The body was cut (read cap, output cap or the deadline mid-body). */
  truncated: boolean;
  /** A paid request got a response: the signed authorization reached the resource. */
  paymentSent: boolean;
  /** Settlement transaction hash, when the resource reports a successful stellar:testnet settlement. */
  settlementTx?: string;
  paymentResponse?: SettlementInfo;
}

function decodeSettlement(headers: Headers): SettlementInfo | undefined {
  const header = headers.get("PAYMENT-RESPONSE") ?? headers.get("X-PAYMENT-RESPONSE");
  if (!header) return undefined;
  try {
    const parsed = SettleResponseSchema.safeParse(decodePaymentResponseHeader(header));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function buildFailure(f: unknown): PeraError {
  if (isPeraError(f)) return f;
  if (f instanceof TrustlineMissingError) {
    return new PeraError("x402_trustline_missing", `${f.account} has no trustline for the offer's asset.`, { cause: f, details: { account: f.account } });
  }
  if (f instanceof InsufficientBalanceError) {
    return new PeraError("x402_insufficient_balance", `${f.account} does not hold enough of the offer's asset.`, { cause: f, details: { account: f.account } });
  }
  if (f instanceof SimulationFailedError) return new PeraError("x402_simulation_failed", "The payment could not be simulated.", { cause: f });
  return new PeraError("x402_payment_build_failed", `The payment could not be built: ${errorMessage(f)}`, { cause: f });
}

interface AttemptState {
  slot: PaymentSlot;
  paidStarted: boolean;
}

function mapError(e: unknown, st: AttemptState): PeraError {
  if (st.paidStarted) {
    // Refused before a socket was opened: the signed authorization never left pera.
    if (isPeraError(e) && e.code === "pay_url_blocked" && (e.details?.stage === "url" || e.details?.stage === "connect")) return e;
    return new PeraError("payment_unknown", "The payment may have been sent but its result is unknown. Do not retry; pera checks the chain.", {
      cause: e,
      details: { reason: isPeraError(e) ? e.code : "error" },
    });
  }
  if (st.slot.failure !== undefined) return buildFailure(st.slot.failure);
  if (isPeraError(e)) return e;
  const msg = errorMessage(e);
  if (msg.startsWith("Failed to parse payment requirements")) return new PeraError("x402_bad_402", "The 402 response could not be read.", { cause: e });
  if (msg.startsWith("Failed to create payment payload")) return new PeraError("x402_payment_build_failed", msg, { cause: e });
  return new PeraError("x402_failed", msg, { cause: e });
}

/**
 * Pays an approved x402 offer and returns the paid response (plan 5.4). The 402 is fetched again
 * through the guarded fetch, the client's hooks refuse any offer other than `expected`, the signer's
 * guard checks the auth entry, and exactly one paid request is sent, with a deadline of
 * min(maxTimeoutSeconds, 90) s. If that request fails or times out the outcome is unknown:
 * PeraError("payment_unknown"); the caller keeps the reservation and checks the chain.
 */
export async function payWithX402(opts: PayWithX402Options): Promise<PayResult> {
  const { expected } = opts;
  if (!isGuardedFetch(opts.fetch)) throw new PeraError("invalid_config", "payWithX402 needs the guarded fetch from createGuardedFetch.");
  const unsupported = unsupportedOfferReason(expected);
  if (unsupported !== null) throw new PeraError("x402_offer_unsupported", `This offer is not paid: ${unsupported}.`);
  const t = expected.maxTimeoutSeconds;
  let host: string;
  try {
    host = new URL(opts.url).host;
  } catch {
    throw new PeraError("pay_url_blocked", "The URL is not valid.", { details: { stage: "url", reason: "invalid_url" } });
  }
  const guarded = opts.fetch;
  const paidTimeoutMs = Math.min(t, PAID_REQUEST_MAX_SECONDS) * 1000;
  const slot = beginPayment(opts.client, expected);
  const st: AttemptState = { slot, paidStarted: false };
  let unpaidCalls = 0;
  let paidResponse: Response | null = null;
  let closed = false;

  // The fetch handed to @x402/fetch: one unpaid request, then at most one paid request.
  const transport = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (closed) throw new PeraError("x402_attempt_closed", "This payment attempt is over; nothing more is sent.");
    const req = input instanceof Request ? input : new Request(input, init);
    const paid = req.headers.has("PAYMENT-SIGNATURE") || req.headers.has("X-PAYMENT");
    if (!paid) {
      unpaidCalls += 1;
      if (unpaidCalls > 1) throw new PeraError("x402_unexpected_request", "An extra unpaid request was refused.");
      return guarded(req, { timeoutMs: opts.timeoutMs, ...(opts.signal ? { signal: opts.signal } : {}) });
    }
    if (st.paidStarted) throw new PeraError("x402_unexpected_retry", "A second paid request was refused: one authorization per payment.");
    if (opts.signal?.aborted) throw new PeraError("pay_aborted", "The payment was aborted before it was sent.");
    st.paidStarted = true;
    log.info({ host, amount: expected.amount, payTo: expected.payTo }, "x402 paid request");
    const res = await guarded(req, { timeoutMs: paidTimeoutMs, overflow: "truncate" });
    paidResponse = res;
    return res;
  };

  try {
    let res: Response;
    try {
      const payFetch = wrapFetchWithPayment(transport as typeof fetch, opts.client);
      res = await payFetch(opts.url, { method: "GET" });
    } catch (e) {
      const err = mapError(e, st);
      if (err.code === "payment_unknown") log.warn({ host, reason: err.details?.reason }, "x402 payment outcome unknown");
      throw err;
    } finally {
      // Whatever @x402/fetch still has in flight may not send anything once this call is over.
      closed = true;
    }

    const read = await readBody(res, { maxBytes: opts.maxBodyBytes ?? PAID_BODY_MAX_BYTES, overflow: "truncate" });
    const contentType = res.headers.get("content-type");
    const cut = read.truncated || (paidResponse !== null && isTruncated(paidResponse));
    const body = toUntrustedBody(read.bytes, contentType, { maxBytes: opts.outputBytes ?? OUTPUT_BODY_MAX_BYTES, truncated: cut });
    const result: PayResult = { status: res.status, contentType, body, truncated: body.truncated, paymentSent: st.paidStarted };
    if (st.paidStarted) {
      const settle = decodeSettlement(res.headers);
      if (settle) {
        result.paymentResponse = settle;
        if (settle.success && settle.network === STELLAR_NETWORK && /^[0-9a-fA-F]{64}$/.test(settle.transaction)) {
          result.settlementTx = settle.transaction.toLowerCase();
        }
      }
      log.info({ host, status: res.status, settlementTx: result.settlementTx ?? null }, "x402 paid response");
    }
    return result;
  } finally {
    endPayment(opts.client, slot);
  }
}
