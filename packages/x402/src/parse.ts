// Adapted from pera-wallet@09cf7f73:packages/x402-router/src/parse.ts
// Changed: Stellar testnet only (Base offers are out of scope), schema-checked PAYMENT-REQUIRED, offer
// selection against the policy's rule 1 (exact + stellar:testnet + USDC SAC + maxTimeoutSeconds ≤ 300).
import { STELLAR_NETWORK, USDC, isContractId, isGAddress, stroopsToUsdc } from "@pera/core";
import type { X402Offer } from "@pera/policy";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { z } from "zod";

/** Offers with a longer authorization window are not paid (policy rule 1, plan 5.4). */
export const X402_MAX_TIMEOUT_SECONDS = 300;
export const PAYMENT_REQUIRED_HEADER = "PAYMENT-REQUIRED";

/** An exact stellar:testnet offer, in the order advertised by the server. */
export interface Offer extends X402Offer {
  /** amount in USDC (7 decimals), for cards and logs. */
  amountUsdc: string;
  extra: Record<string, unknown>;
  /** The requirement exactly as the server sent it (the payment echoes it back). */
  requirements: PaymentRequirements;
}

const RequirementSchema = z.object({
  scheme: z.string(),
  network: z.string(),
  amount: z.string(),
  asset: z.string(),
  payTo: z.string(),
  maxTimeoutSeconds: z.number(),
  extra: z.record(z.string(), z.unknown()).nullish(),
});

const PaymentRequiredSchema = z.object({
  x402Version: z.number(),
  // @x402/core caps accepts at 1024 too.
  accepts: z.array(z.unknown()).max(1024),
});

export type DecodeFailure = { reason: "no_payment_required_header" | "invalid_payment_required" | "unsupported_version"; detail: string };

/**
 * Reads the v2 PAYMENT-REQUIRED header (base64 JSON). @x402/core decodes it without schema checks,
 * so the envelope is checked here; individual accepts are checked when offers are selected.
 */
export function decodePaymentRequired(getHeader: (name: string) => string | null | undefined): { paymentRequired: PaymentRequired } | DecodeFailure {
  const header = getHeader(PAYMENT_REQUIRED_HEADER);
  if (!header) return { reason: "no_payment_required_header", detail: "The 402 response has no PAYMENT-REQUIRED header (x402 v2)." };
  let decoded: unknown;
  try {
    decoded = decodePaymentRequiredHeader(header);
  } catch {
    return { reason: "invalid_payment_required", detail: "PAYMENT-REQUIRED is not base64-encoded JSON." };
  }
  const parsed = PaymentRequiredSchema.safeParse(decoded);
  if (!parsed.success) return { reason: "invalid_payment_required", detail: "PAYMENT-REQUIRED does not have an accepts list." };
  if (parsed.data.x402Version !== 2) {
    return { reason: "unsupported_version", detail: `x402 version ${parsed.data.x402Version} is not supported (only v2).` };
  }
  return { paymentRequired: decoded as PaymentRequired };
}

export function offerAmountUsdc(o: { network: string; amount: string }): string {
  if (o.network.startsWith("stellar:") && /^[0-9]+$/.test(o.amount)) return stroopsToUsdc(BigInt(o.amount));
  return o.amount;
}

export const toX402Offer = (r: X402Offer): X402Offer => ({
  scheme: r.scheme,
  network: r.network,
  asset: r.asset,
  amount: r.amount,
  payTo: r.payTo,
  maxTimeoutSeconds: r.maxTimeoutSeconds,
});

/** Field-by-field equality of the six fields the owner sees on the card. */
export const sameOffer = (a: X402Offer, b: X402Offer): boolean =>
  a.scheme === b.scheme &&
  a.network === b.network &&
  a.asset === b.asset &&
  a.amount === b.amount &&
  a.payTo === b.payTo &&
  a.maxTimeoutSeconds === b.maxTimeoutSeconds;

/** Well-typed exact stellar:testnet offers, in the order advertised by the server. */
export function offersFrom(pr: PaymentRequired): Offer[] {
  const out: Offer[] = [];
  for (const raw of pr.accepts as unknown[]) {
    const r = RequirementSchema.safeParse(raw);
    if (!r.success || r.data.scheme !== "exact" || r.data.network !== STELLAR_NETWORK) continue;
    out.push({ ...toX402Offer(r.data), amountUsdc: offerAmountUsdc(r.data), extra: r.data.extra ?? {}, requirements: raw as PaymentRequirements });
  }
  return out;
}

/** Narrows a PaymentRequired to one requirement so nothing else can be picked from it. */
export function narrowTo(pr: PaymentRequired, requirements: PaymentRequirements): PaymentRequired {
  return { ...pr, accepts: [requirements] };
}

export interface SelectOptions {
  /** USDC SAC on testnet (default from @pera/core). */
  usdcSac?: string;
  /** Upper bound for maxTimeoutSeconds (default 300). */
  maxTimeoutSeconds?: number;
}

export type OfferSelection =
  | { offer: X402Offer; amountUsdc: string; requirements: PaymentRequirements }
  | { reason: "unsupported_version" | "no_offers" | "no_stellar_offer" | "unsupported_offer"; detail: string };

/**
 * Why pera cannot pay this offer (policy rule 1), or null when it can: scheme exact, network
 * stellar:testnet, asset the USDC SAC, positive atomic amount, G or C payee, 0 < maxTimeoutSeconds ≤ 300.
 */
export function unsupportedOfferReason(o: X402Offer, opts: SelectOptions = {}): string | null {
  const usdcSac = opts.usdcSac ?? USDC.sac;
  const maxTimeout = opts.maxTimeoutSeconds ?? X402_MAX_TIMEOUT_SECONDS;
  if (o.scheme !== "exact") return `scheme ${JSON.stringify(o.scheme)} is not exact`;
  if (o.network !== STELLAR_NETWORK) return `network ${JSON.stringify(o.network)} is not ${STELLAR_NETWORK}`;
  if (o.asset !== usdcSac) return `asset ${o.asset} is not testnet USDC`;
  // Atomic amount, positive, fits an i128 (the SAC transfer argument).
  if (!/^[1-9][0-9]{0,37}$/.test(o.amount)) return `amount ${JSON.stringify(o.amount)} is not a positive integer`;
  if (!(isGAddress(o.payTo) || isContractId(o.payTo))) return `payTo ${o.payTo} is not a G or C address`;
  const t = o.maxTimeoutSeconds;
  if (!(Number.isInteger(t) && t > 0 && t <= maxTimeout)) return `maxTimeoutSeconds ${t} is outside 1..${maxTimeout}`;
  return null;
}

function rejectOffer(o: Offer, opts: SelectOptions): string | null {
  const reason = unsupportedOfferReason(o, opts);
  if (reason !== null) return reason;
  // ExactStellarScheme refuses to build a payment whose fees the facilitator does not sponsor.
  if (o.extra.areFeesSponsored !== true) return "the facilitator does not sponsor fees (extra.areFeesSponsored)";
  return null;
}

/**
 * Picks the first offer pera can pay: x402 v2, scheme exact, network stellar:testnet, asset the USDC
 * SAC, positive atomic amount, G/C payee, 0 < maxTimeoutSeconds ≤ 300, fees sponsored.
 */
export function selectStellarOffer(pr: PaymentRequired, opts: SelectOptions = {}): OfferSelection {
  if (pr.x402Version !== 2) return { reason: "unsupported_version", detail: `x402 version ${String(pr.x402Version)} is not supported (only v2).` };
  if (!Array.isArray(pr.accepts) || pr.accepts.length === 0) return { reason: "no_offers", detail: "The 402 response lists no offers." };
  const candidates = offersFrom(pr);
  if (candidates.length === 0) {
    const advertised = (pr.accepts as unknown[]).map((a) => {
      const r = RequirementSchema.safeParse(a);
      return r.success ? `${r.data.scheme}/${r.data.network}` : "invalid";
    });
    return { reason: "no_stellar_offer", detail: `No exact stellar:testnet offer (advertised: ${advertised.slice(0, 5).join(", ")}).` };
  }
  let firstProblem: string | null = null;
  for (const o of candidates) {
    const problem = rejectOffer(o, opts);
    if (problem === null) return { offer: toX402Offer(o), amountUsdc: o.amountUsdc, requirements: o.requirements };
    firstProblem ??= problem;
  }
  return { reason: "unsupported_offer", detail: `The stellar:testnet offer cannot be paid: ${firstProblem}.` };
}
