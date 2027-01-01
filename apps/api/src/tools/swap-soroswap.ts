/**
 * Swap A path (plan 5.4, D2.4): Soroswap aggregator API. Quote (EXACT_IN, Soroswap pools only) →
 * /quote/build with `from` = the owner and never a recipient → capInclusionFee → validateSoroswapXdr →
 * the owner signs exactly those bytes. The XDR is never re-prepared or assembled (only its inclusion
 * bid may come down, before the check): pera simulates it read-only to decode its effects and throws
 * the simulation away. A stale XDR is replaced by a new quote and
 * build, never patched.
 */
import { fromStroops } from "@pera/core/amount";
import { isPeraError, PeraError } from "@pera/core/errors";
import {
  isSoroswapFallbackError,
  SoroswapActionRequiredError,
  SOROSWAP_XDR_VALIDITY_SECONDS,
  assetContractId,
  capInclusionFee,
  horizonAssetName,
  toClassicAsset,
  validateSoroswapXdr,
  type Quote,
  type SoroswapClient,
} from "@pera/swap";
import type { DecodedEffects } from "@pera/policy";
import { rpc, type Asset } from "@stellar/stellar-sdk";
import { contractItem, recipientItem, slippageText, slippageWarnings, units, validUntilItem } from "./swap-card";
import type { SwapBase } from "./swap-input";
import {
  REUSE_MARGIN_MS,
  STEP_SWAP,
  fitsSequence,
  innerTransaction,
  throwIfAborted,
  withResult,
  xdrRejected,
  type SoroswapIntent,
  type SoroswapQuoteFacts,
} from "./swap-intent";
import { checkTrustlineXdr } from "./swap-trustline";
import { decodeTx, txExplorerUrl, txStep } from "./steps";
import type { BuiltStep, CardItem, ToolContext } from "./types";

/** A 409 (stale quote) on build is answered by one fresh quote; a second one ends the attempt. */
const MAX_QUOTE_ATTEMPTS = 2;

/** Soroswap can be used only with a client and both contract ids from env (validateSoroswapXdr needs them). */
export type SoroswapSetup = { client: SoroswapClient; routerId: string; aggregatorId: string };

export function soroswapSetup(tctx: ToolContext): SoroswapSetup | null {
  const client = tctx.app.soroswap;
  const { soroswapRouter: routerId, soroswapAggregator: aggregatorId } = tctx.app.registry;
  if (client === null || routerId === null || aggregatorId === null || routerId === aggregatorId) return null;
  return { client, routerId, aggregatorId };
}

/** What a quote needs from the request (SwapBase, or an intent built from one). */
type QuoteTerms = Pick<SwapBase, "assetIn" | "assetOut" | "amountIn" | "slippageBps">;

/** A validated Soroswap swap transaction and the quote it was built from. */
type SoroswapSwap = {
  quote: SoroswapQuoteFacts;
  xdr: string;
  hashHex: string;
  maxTime: number | null;
  /** clock.now() when /quote/build answered. */
  builtAt: number;
  kind: "router" | "aggregator";
  contract: string;
  fn: string;
};

type Attempt = { kind: "swap"; swap: SoroswapSwap } | { kind: "action"; quote: SoroswapQuoteFacts; required: SoroswapActionRequiredError };

export type SwapFallback = { code: string; message: string };

function quoteFacts(q: Quote): SoroswapQuoteFacts {
  return { amountIn: q.amountIn, amountOut: q.amountOut, minOut: q.minOut, platform: q.route.platform, priceImpactPct: q.priceImpactPct };
}

/** Any problem means refusal (plan 5.4): owner source, one call to the env router or aggregator, owner recipient, source-account auth, the quote's terms. */
function checkSwapXdr(envelopeXdr: string, quote: SoroswapQuoteFacts, builtAt: number, setup: SoroswapSetup, base: QuoteTerms, owner: string): SoroswapSwap {
  const check = validateSoroswapXdr(envelopeXdr, {
    owner,
    routerId: setup.routerId,
    aggregatorId: setup.aggregatorId,
    quote: { assetIn: base.assetIn, assetOut: base.assetOut, amountIn: base.amountIn, minOut: quote.minOut },
  });
  if (!check.ok) throw xdrRejected("swap", check.problems);
  return { quote, xdr: envelopeXdr, hashHex: check.hashHex, maxTime: check.maxTime, builtAt, kind: check.kind, contract: check.contract, fn: check.fn };
}

async function quoteAndBuild(setup: SoroswapSetup, base: QuoteTerms, tctx: ToolContext): Promise<Attempt> {
  const owner = tctx.owner.address;
  for (let attempt = 1; ; attempt++) {
    throwIfAborted(tctx.signal);
    const quote = await setup.client.quote({ assetIn: base.assetIn, assetOut: base.assetOut, amount: base.amountIn, slippageBps: base.slippageBps });
    throwIfAborted(tctx.signal);
    let envelope: string;
    try {
      envelope = capInclusionFee((await setup.client.build({ quote, from: owner })).xdr);
    } catch (e) {
      if (e instanceof SoroswapActionRequiredError) return { kind: "action", quote: quoteFacts(quote), required: e };
      if (isPeraError(e) && e.code === "soroswap_quote_stale" && attempt < MAX_QUOTE_ATTEMPTS) continue;
      throw e;
    }
    return { kind: "swap", swap: checkSwapXdr(envelope, quoteFacts(quote), tctx.app.clock.now(), setup, base, owner) };
  }
}

/** Epoch ms after which the XDR is stale: 180 s after it was built, or its maxTime if sooner. */
function staleAt(swap: SoroswapSwap): number {
  const byAge = swap.builtAt + SOROSWAP_XDR_VALIDITY_SECONDS * 1000;
  return swap.maxTime === null ? byAge : Math.min(byAge, swap.maxTime * 1000);
}

/**
 * Resolve on the A path. Soroswap failures that plan 5.4 sends to the classic path (5xx, timeout,
 * no route, rate limit, an unusable quote) and prerequisites other than a trustline come back as a
 * fallback; anything else (a rejected XDR above all) is thrown, never retried on another route.
 */
export async function resolveSoroswap(setup: SoroswapSetup, base: SwapBase, tctx: ToolContext): Promise<{ intent: SoroswapIntent } | { fallback: SwapFallback }> {
  let attempt: Attempt;
  try {
    attempt = await quoteAndBuild(setup, base, tctx);
  } catch (e) {
    if (isSoroswapFallbackError(e)) return { fallback: { code: (e as PeraError).code, message: (e as PeraError).message } };
    throw e;
  }
  const common = {
    route: "soroswap" as const,
    assetIn: base.assetIn,
    assetOut: base.assetOut,
    labelIn: base.labelIn,
    labelOut: base.labelOut,
    amount: base.amount,
    amountIn: base.amountIn,
    slippageBps: base.slippageBps,
  };
  if (attempt.kind === "swap") {
    return { intent: { ...common, quote: attempt.swap.quote, swap: { xdr: attempt.swap.xdr, builtAt: attempt.swap.builtAt }, trustline: null } };
  }
  const { required } = attempt;
  // pera cannot carry out a prerequisite it does not know; the classic path may still serve the swap.
  if (required.action !== "CREATE_TRUSTLINE") return { fallback: { code: required.code, message: required.message } };
  return { intent: { ...common, quote: attempt.quote, swap: null, trustline: soroswapTrustline(required, base, tctx.owner.address) } };
}

/** 428 CREATE_TRUSTLINE → step 0: Soroswap's changeTrust after checkTrustlineXdr, or pera's own for the named asset. */
function soroswapTrustline(required: SoroswapActionRequiredError, base: SwapBase, owner: string): { xdr: string | null; asset: string } {
  if (required.xdr !== null) {
    const checked = checkTrustlineXdr(required.xdr, { owner, assetOut: base.assetOut, classicOut: base.classicOut });
    return { xdr: required.xdr, asset: checked.asset };
  }
  const asset = namedAsset(required, base.assetOut) ?? base.classicOut;
  // Without an XDR and without a classic form of asset_out there is nothing pera could open.
  if (asset === null) throw required;
  return { xdr: null, asset };
}

/** The asset the 428 names, when it is the asset being bought. */
function namedAsset(required: SoroswapActionRequiredError, assetOut: string): string | null {
  if (!required.assetCode || !required.assetIssuer) return null;
  let asset: Asset;
  try {
    asset = toClassicAsset(`${required.assetCode}:${required.assetIssuer}`);
  } catch {
    return null;
  }
  return assetContractId(asset) === assetOut ? horizonAssetName(asset) : null;
}

/**
 * The XDR resolve() already validated, when it is still the account's next transaction and has
 * enough validity left; checked again because it comes back from storage.
 */
function storedSwap(intent: SoroswapIntent, setup: SoroswapSetup, sequence: string, tctx: ToolContext): SoroswapSwap | null {
  if (intent.swap === null || !fitsSequence(intent.swap.xdr, sequence)) return null;
  let swap: SoroswapSwap;
  try {
    swap = checkSwapXdr(intent.swap.xdr, intent.quote, intent.swap.builtAt, setup, intent, tctx.owner.address);
  } catch (e) {
    // Built against other settings (e.g. the env router changed since): quote and build again instead.
    if (isPeraError(e) && e.code === "swap_xdr_rejected") return null;
    throw e;
  }
  return staleAt(swap) - REUSE_MARGIN_MS > tctx.app.clock.now() ? swap : null;
}

async function freshSwap(setup: SoroswapSetup, intent: SoroswapIntent, tctx: ToolContext): Promise<SoroswapSwap> {
  const attempt = await quoteAndBuild(setup, intent, tctx);
  // A prerequisite now (the trustline went away, an unknown action): this route cannot be built any more.
  if (attempt.kind === "action") throw attempt.required;
  return attempt.swap;
}

/**
 * The swap step on the A path. Step 0 reuses resolve()'s XDR while it is fresh; a stale one and the
 * swap after a trustline (the trustline used up the sequence) are quoted and built again.
 */
export async function buildSoroswapSwap(intent: SoroswapIntent, index: number, tctx: ToolContext): Promise<BuiltStep> {
  const setup = soroswapSetup(tctx);
  if (setup === null) throw new PeraError("soroswap_unavailable", "Soroswap is no longer configured on this server: ask for the swap again.");
  const owner = tctx.owner.address;
  const sequence = await tctx.app.stellar.accountSequence(owner);
  const swap = (index === 0 ? storedSwap(intent, setup, sequence, tctx) : null) ?? (await freshSwap(setup, intent, tctx));
  throwIfAborted(tctx.signal);
  // Read-only: the simulation only feeds the effects decoder; its footprint and fee are not applied.
  const simulation = await tctx.app.stellar.simulate(innerTransaction(swap.xdr));
  const effects = decodeTx(tctx, swap.xdr, simulation);
  const warnings = [...slippageWarnings(intent.slippageBps), ...simulationWarnings(simulation)];
  if (BigInt(swap.quote.minOut) < BigInt(intent.quote.minOut)) {
    warnings.push(`The fresh quote promises at least ${units(swap.quote.minOut, intent.labelOut)}, less than the ${units(intent.quote.minOut, intent.labelOut)} quoted first.`);
  }
  const step = txStep({
    tctx,
    label: STEP_SWAP,
    kind: "swap",
    xdr: swap.xdr,
    hashHex: swap.hashHex,
    effects,
    staleAt: staleAt(swap),
    summary: soroswapSummary(intent, swap, owner, effects),
    warnings,
    // Plan 5.2 condition q: the simulated inflow of asset_out must reach the quote's minimum.
    minOut: { asset: intent.assetOut, amount: swap.quote.minOut },
  });
  return withResult(step, {
    route: "soroswap",
    asset_in: intent.labelIn,
    asset_out: intent.labelOut,
    amount_in: intent.amount,
    min_out: fromStroops(swap.quote.minOut),
    explorer: txExplorerUrl(swap.hashHex),
  });
}

function simulationWarnings(simulation: rpc.Api.SimulateTransactionResponse): string[] {
  if (rpc.Api.isSimulationError(simulation)) {
    const reason = (simulation.error.split("\n")[0] ?? simulation.error).slice(0, 200);
    return [`The read-only simulation of the swap failed (${reason}): it would most likely fail on chain.`];
  }
  if (rpc.Api.isSimulationRestore(simulation)) return ["The swap touches archived ledger entries that must be restored first: it would most likely fail on chain."];
  return [];
}

function soroswapSummary(intent: SoroswapIntent, swap: SoroswapSwap, owner: string, effects: DecodedEffects): CardItem[] {
  const items: CardItem[] = [
    { label: "Route", value: `Soroswap ${swap.kind}` },
    contractItem("Contract", swap.contract),
    { label: "Function", value: swap.fn },
    { label: "Sell", value: units(intent.amountIn, intent.labelIn) },
    { label: "Expected", value: units(swap.quote.amountOut, intent.labelOut) },
    { label: "Receive at least", value: units(swap.quote.minOut, intent.labelOut) },
    { label: "Slippage", value: slippageText(intent.slippageBps) },
  ];
  if (swap.quote.priceImpactPct !== null) items.push({ label: "Price impact", value: `${swap.quote.priceImpactPct}%` });
  items.push(recipientItem(owner), validUntilItem(effects));
  return items;
}
