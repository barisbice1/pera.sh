// Adapted from pera-wallet@09cf7f73:packages/x402-router/src/payFor.ts
// Kept: quoteFor (probe the URL, read the 402, pick an offer, nothing funded or signed) and
// PaywallError. Changed: guarded fetch only, Stellar testnet offers only, PeraError codes, bounded
// untrusted body. Funding, bridging and paying moved out (pay.ts, policy, apps/api).
import { PeraError } from "@pera/core";
import type { X402Offer } from "@pera/policy";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { readBody, toUntrustedBody, type UntrustedBody } from "./body";
import { isGuardedFetch, type GuardedFetchFn } from "./guardedFetch";
import { decodePaymentRequired, offersFrom, selectStellarOffer, toX402Offer, type SelectOptions } from "./parse";
import { OUTPUT_BODY_MAX_BYTES } from "./pay";

/** The 402 read of the request phase waits at most 5 seconds (plan 5.4). */
export const QUOTE_TIMEOUT_MS = 5_000;

/** The URL answered with an error status instead of 402 or 2xx. */
export class PaywallError extends PeraError {
  readonly status: number;
  readonly body: UntrustedBody | null;
  constructor(message: string, status: number, body: UntrustedBody | null) {
    super("pay_http_error", message, { details: { status } });
    this.name = "PaywallError";
    this.status = status;
    this.body = body;
  }
}

export interface QuoteOptions extends SelectOptions {
  url: string;
  /** Must come from createGuardedFetch. */
  fetch: GuardedFetchFn;
  timeoutMs?: number;
  /** Size of the body returned for a non-paywalled URL (default 8 KB). */
  outputBytes?: number;
}

export type ResourceInfo = { url?: string; description?: string; mimeType?: string };

export type X402Quote =
  | {
      paywalled: true;
      offer: X402Offer;
      amountUsdc: string;
      /** The requirement exactly as advertised. */
      requirements: PaymentRequirements;
      paymentRequired: PaymentRequired;
      resource: ResourceInfo | undefined;
      /** Every exact stellar:testnet offer advertised. */
      offers: X402Offer[];
    }
  | {
      paywalled: true;
      offer: null;
      reason: string;
      detail: string;
      paymentRequired: PaymentRequired | null;
      offers: X402Offer[];
    }
  | { paywalled: false; status: number; contentType: string | null; body: UntrustedBody; truncated: boolean };

function resourceOf(pr: PaymentRequired): ResourceInfo | undefined {
  const r = (pr as { resource?: unknown }).resource;
  if (typeof r !== "object" || r === null) return undefined;
  const o = r as Record<string, unknown>;
  const pick = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : undefined);
  return { url: pick("url"), description: pick("description"), mimeType: pick("mimeType") };
}

/**
 * Probes `url` once (GET, guarded fetch, 5 s) and reads the 402 without funding or signing anything:
 * what it costs, in which asset, to whom. `offer: null` with a reason means pera cannot pay it (the
 * policy denies x402_offer_unsupported). A 2xx answer is returned as untrusted content; other
 * statuses throw PaywallError (pay_http_error).
 */
export async function quoteX402(opts: QuoteOptions): Promise<X402Quote> {
  if (!isGuardedFetch(opts.fetch)) throw new PeraError("invalid_config", "quoteX402 needs the guarded fetch from createGuardedFetch.");
  const res = await opts.fetch(opts.url, { method: "GET", timeoutMs: opts.timeoutMs ?? QUOTE_TIMEOUT_MS });
  if (res.status === 402) {
    // x402 v2 carries the offer in a header; the body is not needed.
    void res.body?.cancel().catch(() => {});
    const decoded = decodePaymentRequired((n) => res.headers.get(n));
    if ("reason" in decoded) return { paywalled: true, offer: null, reason: decoded.reason, detail: decoded.detail, paymentRequired: null, offers: [] };
    const pr = decoded.paymentRequired;
    const offers = offersFrom(pr).map(toX402Offer);
    const sel = selectStellarOffer(pr, opts);
    if ("reason" in sel) return { paywalled: true, offer: null, reason: sel.reason, detail: sel.detail, paymentRequired: pr, offers };
    return { paywalled: true, offer: sel.offer, amountUsdc: sel.amountUsdc, requirements: sel.requirements, paymentRequired: pr, resource: resourceOf(pr), offers };
  }
  const outputBytes = opts.outputBytes ?? OUTPUT_BODY_MAX_BYTES;
  const read = await readBody(res, { maxBytes: outputBytes, overflow: "truncate" });
  const contentType = res.headers.get("content-type");
  const body = toUntrustedBody(read.bytes, contentType, { maxBytes: outputBytes, truncated: read.truncated });
  if (!res.ok) throw new PaywallError(`GET ${new URL(opts.url).host} answered ${res.status}.`, res.status, body);
  return { paywalled: false, status: res.status, contentType, body, truncated: body.truncated };
}
