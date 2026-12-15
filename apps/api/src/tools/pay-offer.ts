/**
 * pay, before anything is built (plan 5.4): the URL as the policy sees it, and the one 402 read that
 * yields the offer to pay. Nothing is signed or funded here; every request goes through the guarded
 * fetch (ctx.payFetch).
 */
import { PeraError } from "@pera/core/errors";
import { QUOTE_TIMEOUT_MS, decodePaymentRequired, unsupportedOfferReason } from "@pera/x402";
import { z } from "zod";
import type { AppContext } from "../context";

/** Longest URL pay accepts (input schema and parsePayUrl). */
export const MAX_PAY_URL_LENGTH = 2048;

/**
 * The six fields of an x402 offer the owner sees and the policy checks, exactly as the server sent
 * them. A type alias (not @pera/policy's X402Offer interface) so the intent stays JSON-safe.
 */
export type PayOffer = {
  scheme: string;
  network: string;
  asset: string;
  /** Atomic units of `asset` (stroops for the USDC SAC), base-10. */
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
};

/** What the 402 says the resource is (untrusted text from the server, length-capped). */
export type PayResource = { url: string | null; description: string | null; mimeType: string | null };

/** pay's resolved intent, stored by the pipeline and rebuilt from after a restart. */
export type PayIntent = { url: string; host: string; offer: PayOffer; resource: PayResource | null };

const invalidUrl = (message: string) => new PeraError("invalid_url", message);

/** True for an absolute http(s) URL with a host; the input schema uses it. */
export function isPayUrl(raw: string): boolean {
  try {
    parsePayUrl(raw);
    return true;
  } catch {
    return false;
  }
}

/**
 * The URL as it is fetched (WHATWG-normalised) and its host as payDomains match it: the lower-case
 * punycode host name, without the port. No I/O. Throws PeraError("invalid_url").
 */
export function parsePayUrl(raw: string): { url: string; host: string } {
  if (typeof raw !== "string" || raw.length > MAX_PAY_URL_LENGTH) throw invalidUrl(`The URL must be a string of at most ${MAX_PAY_URL_LENGTH} characters.`);
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw invalidUrl("The URL is not valid.");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw invalidUrl(`Only http(s) URLs are paid (got ${u.protocol}).`);
  if (u.hostname === "") throw invalidUrl("The URL has no host.");
  if (u.href.length > MAX_PAY_URL_LENGTH) throw invalidUrl(`The URL must be at most ${MAX_PAY_URL_LENGTH} characters.`);
  return { url: u.href, host: u.hostname.toLowerCase() };
}

// A requirement as @x402/core types it. Lengths are capped: the offer is stored with the operation
// and shown on the card, and no real field comes near these limits.
const RequirementSchema = z.object({
  scheme: z.string().max(64),
  network: z.string().max(128),
  amount: z.string().max(80),
  asset: z.string().max(128),
  payTo: z.string().max(128),
  maxTimeoutSeconds: z.number(),
  extra: z.record(z.string(), z.unknown()).nullish(),
});

type ReadOffer = { offer: PayOffer; sponsored: boolean };

function readRequirements(accepts: readonly unknown[]): ReadOffer[] {
  const out: ReadOffer[] = [];
  for (const raw of accepts) {
    const r = RequirementSchema.safeParse(raw);
    if (!r.success) continue;
    const { scheme, network, asset, amount, payTo, maxTimeoutSeconds, extra } = r.data;
    out.push({ offer: { scheme, network, asset, amount, payTo, maxTimeoutSeconds }, sponsored: extra?.["areFeesSponsored"] === true });
  }
  return out;
}

/**
 * The offer to pay, from the 402's accepts in the server's order:
 * 1. the first one pera can pay (exact, stellar:testnet, the USDC SAC, positive amount, G/C payee,
 *    maxTimeoutSeconds 1-300) whose facilitator sponsors the fee;
 * 2. a payable offer whose fee is not sponsored: @x402/stellar refuses to build it, so this throws
 *    PeraError("x402_fees_not_sponsored") rather than opening a card that cannot be paid;
 * 3. otherwise the first readable offer, unchanged: the policy's rule 1 denies it with its reason.
 * No readable offer at all: PeraError("x402_no_offer").
 */
export function chooseOffer(accepts: readonly unknown[], opts: { usdcSac: string }): PayOffer {
  const offers = readRequirements(accepts);
  const first = offers[0];
  if (first === undefined) {
    throw new PeraError("x402_no_offer", "The 402 response lists no offer pera can read.", { details: { reason: "no_offers" } });
  }
  const payable = offers.filter((o) => unsupportedOfferReason(o.offer, { usdcSac: opts.usdcSac }) === null);
  const sponsored = payable.find((o) => o.sponsored);
  if (sponsored) return sponsored.offer;
  if (payable.length > 0) {
    throw new PeraError(
      "x402_fees_not_sponsored",
      "The resource's stellar:testnet offer leaves the network fee to the payer (extra.areFeesSponsored is not true); pera pays only offers whose facilitator pays the fee.",
    );
  }
  return first.offer;
}

const capped = (o: Record<string, unknown>, key: string, max: number): string | null => {
  const v = o[key];
  return typeof v === "string" ? v.slice(0, max) : null;
};

function resourceOf(paymentRequired: unknown): PayResource | null {
  const r = (paymentRequired as { resource?: unknown }).resource;
  if (typeof r !== "object" || r === null) return null;
  const o = r as Record<string, unknown>;
  return { url: capped(o, "url", MAX_PAY_URL_LENGTH), description: capped(o, "description", 280), mimeType: capped(o, "mimeType", 100) };
}

/**
 * GET `url` once through the guarded fetch (5 s, its body cap) and read the x402 v2 PAYMENT-REQUIRED
 * header. The body is never read. Throws PeraError: the guarded fetch's own codes (pay_url_blocked,
 * pay_timeout, pay_fetch_failed, pay_aborted), x402_not_402 (details.status) for any other status,
 * x402_no_offer (details.reason) when no offer can be read, x402_fees_not_sponsored (chooseOffer).
 */
export async function readOffer(app: AppContext, url: string, signal?: AbortSignal): Promise<{ offer: PayOffer; resource: PayResource | null }> {
  const res = await app.payFetch(url, { method: "GET", timeoutMs: QUOTE_TIMEOUT_MS, ...(signal ? { signal } : {}) });
  void res.body?.cancel().catch(() => {});
  if (res.status !== 402) {
    throw new PeraError("x402_not_402", `${new URL(url).host} answered HTTP ${res.status}, not 402 Payment Required: there is nothing to pay.`, {
      details: { status: res.status },
    });
  }
  const decoded = decodePaymentRequired((name) => res.headers.get(name));
  if ("reason" in decoded) throw new PeraError("x402_no_offer", decoded.detail, { details: { reason: decoded.reason } });
  const accepts: unknown[] = decoded.paymentRequired.accepts;
  return { offer: chooseOffer(accepts, { usdcSac: app.registry.usdcSac }), resource: resourceOf(decoded.paymentRequired) };
}
