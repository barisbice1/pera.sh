/**
 * Swap B path (plan 5.4): a classic pathPaymentStrictSend over the SDEX, used when Soroswap is not
 * configured, fails, times out or has no route. Only classic assets have order books, so a
 * Soroswap-only token (no known SAC) has no route here. pera builds the transaction itself and its
 * destination is always the owner: the input has no recipient to put anywhere else (D1.8f).
 */
import { fromStroops } from "@pera/core/amount";
import { PeraError } from "@pera/core/errors";
import type { DecodedEffects } from "@pera/policy";
import { buildPathPaymentTx, computeDestMin, horizonAssetName, toClassicAsset, validateClassicSwapXdr, type StrictSendPath } from "@pera/swap";
import type { Asset } from "@stellar/stellar-sdk";
import { classicAssetText, fallbackWarning, recipientItem, slippageText, slippageWarnings, units, validUntilItem } from "./swap-card";
import type { SwapBase } from "./swap-input";
import { STEP_SWAP, throwIfAborted, withResult, xdrRejected, type ClassicIntent } from "./swap-intent";
import type { SwapFallback } from "./swap-soroswap";
import { decodeTx, txExplorerUrl, txStep } from "./steps";
import type { BuiltStep, CardItem, ToolContext } from "./types";

/** Stellar caps a payment path at 5 intermediate assets. */
const MAX_PATH_LENGTH = 5;

function noRoute(base: SwapBase, why: string): PeraError {
  return new PeraError("no_route", `No route to swap ${base.labelIn} for ${base.labelOut}: ${why}.`, {
    details: { assetIn: base.assetIn, assetOut: base.assetOut, amountIn: base.amountIn },
  });
}

/** Most output first, then the shorter path; only paths for exactly this request count. */
function bestPath(paths: readonly StrictSendPath[], send: Asset, dest: Asset, amountIn: string): StrictSendPath | null {
  const usable = paths.filter(
    (p) => p.sourceAsset.equals(send) && p.destAsset.equals(dest) && p.sourceAmount === amountIn && /^[1-9]\d*$/.test(p.destinationAmount) && p.path.length <= MAX_PATH_LENGTH,
  );
  usable.sort((a, b) => {
    const d = BigInt(b.destinationAmount) - BigInt(a.destinationAmount);
    return d > 0n ? 1 : d < 0n ? -1 : a.path.length - b.path.length;
  });
  return usable[0] ?? null;
}

/** The owner needs a trustline to receive any classic asset other than XLM, unless it issues it. */
async function needsTrustline(tctx: ToolContext, dest: Asset, assetOut: string): Promise<boolean> {
  if (dest.isNative() || dest.getIssuer() === tctx.owner.address) return false;
  const balances = await tctx.app.stellar.balances(tctx.owner.address);
  return !balances.classic.some((b) => b.asset === assetOut);
}

export async function resolveClassic(base: SwapBase, tctx: ToolContext, fallback: SwapFallback | null): Promise<ClassicIntent> {
  if (base.classicIn === null || base.classicOut === null) {
    const token = base.classicIn === null ? base.labelIn : base.labelOut;
    throw noRoute(base, `${token} is not a known Stellar Asset Contract, so the Stellar DEX has no order book for it${fallback ? ` (Soroswap: ${fallback.code})` : ""}`);
  }
  const send = toClassicAsset(base.classicIn);
  const dest = toClassicAsset(base.classicOut);
  throwIfAborted(tctx.signal);
  const paths = await tctx.app.stellar.strictSendPaths({ sourceAsset: send, sourceAmount: base.amountIn, destAsset: dest, destination: tctx.owner.address });
  const best = bestPath(paths, send, dest, base.amountIn);
  if (best === null) throw noRoute(base, `the Stellar DEX has no path for this amount${fallback ? ` (Soroswap: ${fallback.code})` : ""}`);
  const destMin = computeDestMin(best.destinationAmount, base.slippageBps);
  if (destMin <= 0n) throw noRoute(base, "the best path delivers too little to keep a minimum output above zero");
  throwIfAborted(tctx.signal);
  return {
    route: "classic",
    assetIn: base.assetIn,
    assetOut: base.assetOut,
    labelIn: base.labelIn,
    labelOut: base.labelOut,
    amount: base.amount,
    amountIn: base.amountIn,
    slippageBps: base.slippageBps,
    sendAsset: horizonAssetName(send),
    destAsset: horizonAssetName(dest),
    path: best.path.map(horizonAssetName),
    destinationAmount: best.destinationAmount,
    destMin: destMin.toString(),
    trustline: await needsTrustline(tctx, dest, base.assetOut),
    fallback,
  };
}

/**
 * The minimum the owner's card shows, kept over a fresh quote whose own minimum is a little lower: the
 * path payment then still delivers what the card says or fails. Only while the fresh quote leaves the
 * floor at least half of the slippage as room; beyond that the swap would likely fail on chain, and the
 * owner sees the new numbers instead.
 */
export function holdFloor(intent: ClassicIntent, shownMinOut: string): ClassicIntent {
  if (!/^[1-9]\d*$/.test(shownMinOut)) return intent;
  const floor = BigInt(shownMinOut);
  if (floor <= BigInt(intent.destMin)) return intent;
  if (floor > computeDestMin(intent.destinationAmount, Math.ceil(intent.slippageBps / 2))) return intent;
  return { ...intent, destMin: shownMinOut };
}

/**
 * The path payment on the current sequence with the intent's floor: a rebuild never lowers the
 * minimum output the owner was shown. Valid for 180 s (staleAt = maxTime).
 */
export async function buildClassicSwap(intent: ClassicIntent, tctx: ToolContext): Promise<BuiltStep> {
  const owner = tctx.owner.address;
  const sequence = await tctx.app.stellar.accountSequence(owner);
  const built = buildPathPaymentTx({
    owner,
    sequence,
    sendAsset: toClassicAsset(intent.sendAsset),
    sendAmount: intent.amountIn,
    destAsset: toClassicAsset(intent.destAsset),
    destMin: intent.destMin,
    path: intent.path.map(toClassicAsset),
    addTrustline: false,
    now: tctx.app.clock.now(),
  });
  const check = validateClassicSwapXdr(built.xdr, { owner });
  if (!check.ok) throw xdrRejected("swap", check.problems);
  const effects = decodeTx(tctx, built.xdr);
  const step = txStep({
    tctx,
    label: STEP_SWAP,
    kind: "swap",
    xdr: built.xdr,
    hashHex: check.hashHex,
    effects,
    staleAt: built.maxTime * 1000,
    summary: classicSummary(intent, owner, effects),
    warnings: [...slippageWarnings(intent.slippageBps), ...fallbackWarning(intent.fallback)],
    minOut: { asset: intent.assetOut, amount: intent.destMin },
  });
  return withResult(step, {
    route: "classic",
    asset_in: intent.labelIn,
    asset_out: intent.labelOut,
    amount_in: intent.amount,
    min_out: fromStroops(intent.destMin),
    explorer: txExplorerUrl(check.hashHex),
  });
}

function classicSummary(intent: ClassicIntent, owner: string, effects: DecodedEffects): CardItem[] {
  return [
    { label: "Route", value: "Classic path payment on the Stellar DEX" },
    { label: "Sell", value: units(intent.amountIn, intent.labelIn) },
    { label: "Expected", value: units(intent.destinationAmount, intent.labelOut) },
    { label: "Receive at least", value: units(intent.destMin, intent.labelOut) },
    { label: "Slippage", value: slippageText(intent.slippageBps) },
    { label: "Path", value: [intent.sendAsset, ...intent.path, intent.destAsset].map(classicAssetText).join(" → ") },
    recipientItem(owner),
    validUntilItem(effects),
  ];
}
