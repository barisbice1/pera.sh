/**
 * The swap intent (plan 5.4): what resolve() decided and the pipeline stores in operations.effects,
 * so later steps can be built after a restart. JSON-safe on purpose: amounts are stroop strings,
 * assets are contract ids or Horizon names ("native" / "CODE:ISSUER"), never SDK objects.
 */
import { PeraError } from "@pera/core/errors";
import type { JsonValue, RequestFacts } from "@pera/policy";
import type { ValidationProblem } from "@pera/swap";
import { parseTxEnvelope } from "@pera/stellar";
import { FeeBumpTransaction, type Transaction } from "@stellar/stellar-sdk";
import type { SwapBase } from "./swap-input";
import type { BuiltStep, StepOutcome } from "./types";

export const STEP_TRUSTLINE = "trustline";
export const STEP_SWAP = "swap";

/**
 * A stored artefact is reused only while at least this much of its validity is left, so the owner
 * (or the auto signer) still has time to sign and submit it before the network rejects it.
 */
export const REUSE_MARGIN_MS = 30_000;

/** The Soroswap quote the owner is shown (stroop strings); the raw body never needs to be kept. */
export type SoroswapQuoteFacts = {
  amountIn: string;
  /** Expected output. */
  amountOut: string;
  /** Minimum output after slippage (`otherAmountThreshold`): the floor plan 5.2 condition q checks. */
  minOut: string;
  platform: "router" | "aggregator";
  priceImpactPct: string | null;
};

/** A path: Soroswap aggregator API. */
export type SoroswapIntent = {
  route: "soroswap";
  assetIn: string;
  assetOut: string;
  labelIn: string;
  labelOut: string;
  amount: string;
  amountIn: string;
  slippageBps: number;
  quote: SoroswapQuoteFacts;
  /** The validated /quote/build XDR from resolve(); build() reuses it while its sequence and validity hold. */
  swap: { xdr: string; builtAt: number } | null;
  /**
   * 428 CREATE_TRUSTLINE: step 0 opens a trustline to `asset` (Horizon name). xdr is Soroswap's
   * validated changeTrust, or null when pera builds the changeTrust itself.
   */
  trustline: { xdr: string | null; asset: string } | null;
};

/** B path: classic pathPaymentStrictSend over the SDEX, always paying the owner. */
export type ClassicIntent = {
  route: "classic";
  assetIn: string;
  assetOut: string;
  labelIn: string;
  labelOut: string;
  amount: string;
  amountIn: string;
  slippageBps: number;
  /** Horizon names of the assets sent, received and crossed. */
  sendAsset: string;
  destAsset: string;
  path: string[];
  /** What the best path delivers at the current order book, before slippage. */
  destinationAmount: string;
  /** computeDestMin(destinationAmount, slippageBps): the path payment fails below it. */
  destMin: string;
  /** The owner had no trustline to destAsset when resolved: step 0 opens it. */
  trustline: boolean;
  /** Why Soroswap was not used; null when it is not configured on this server. */
  fallback: { code: string; message: string } | null;
};

export type SwapIntent = SoroswapIntent | ClassicIntent;

export function swapSteps(intent: SwapIntent): string[] {
  return intent.trustline ? [STEP_TRUSTLINE, STEP_SWAP] : [STEP_SWAP];
}

/** The minimum output the intent promises, in stroops of assetOut. */
export const intentMinOut = (intent: SwapIntent): string => (intent.route === "soroswap" ? intent.quote.minOut : intent.destMin);

/** Phase "request" facts once the route and its minimum output are known (plan 5.3 step 4). */
export function swapFacts(base: Pick<SwapBase, "assetIn" | "assetOut" | "amountIn" | "slippageBps">, quote: { route: "soroswap" | "classic"; minOut: string } | null): RequestFacts {
  return {
    tool: "swap",
    assetIn: base.assetIn,
    assetOut: base.assetOut,
    amountIn: base.amountIn,
    slippageBps: base.slippageBps,
    quote: quote === null ? null : { route: quote.route, amountIn: base.amountIn, minOut: quote.minOut },
  };
}

/**
 * Anything pera would hand the owner that fails its own checks (foreign recipient, other contract,
 * other source, wrong trustline). Always a refusal: never a reason to try another route.
 */
export function xdrRejected(step: "swap" | "trustline", problems: readonly ValidationProblem[]): PeraError {
  const list = problems.map((p) => ({ code: p.code, message: p.message }));
  const summary = list.map((p) => p.message).join("; ");
  return new PeraError("swap_xdr_rejected", `pera refused the ${step} transaction: ${summary}`.slice(0, 600), { details: { step, problems: list } });
}

/** The operation was abandoned (approval rejected or expired, shutdown): stop before the next outbound call. */
export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new PeraError("operation_aborted", "The operation was abandoned before the swap was built.");
}

/** The transaction inside an envelope pera already validated (fee bumps never get that far, but unwrap anyway). */
export function innerTransaction(envelopeXdr: string): Transaction {
  const parsed = parseTxEnvelope(envelopeXdr);
  return parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
}

/** Valid for the account right now: its sequence is exactly the next one. */
export function fitsSequence(envelopeXdr: string, currentSequence: string): boolean {
  return BigInt(innerTransaction(envelopeXdr).sequence) === BigInt(currentSequence) + 1n;
}

/** Adds route and amount fields to a step's result for the assistant (the chain's own fields win). */
export function withResult(step: BuiltStep, extra: { [key: string]: JsonValue }): BuiltStep {
  const run = step.execute;
  return { ...step, execute: async (signer) => addResult(await run(signer), extra) };
}

function addResult(outcome: StepOutcome, extra: { [key: string]: JsonValue }): StepOutcome {
  const result = outcome.result;
  const fields = result !== null && typeof result === "object" && !Array.isArray(result) ? result : { value: result };
  return { ...outcome, result: { ...extra, ...fields } };
}
