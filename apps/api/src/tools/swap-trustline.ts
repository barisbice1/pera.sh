/**
 * The optional first step of a swap (plan 5.4): a changeTrust that opens the owner's trustline to
 * the asset being bought. On the A path it is Soroswap's 428 CREATE_TRUSTLINE transaction, on the
 * B path pera's own. Either way it is checked the same way: the owner's own transaction, exactly one
 * changeTrust, for the asset whose SAC id is asset_out and nothing else.
 */
import { PeraError } from "@pera/core/errors";
import { buildTrustlineTx } from "@pera/stellar";
import { AUTO_MAX_TX_SECONDS, type DecodedEffects } from "@pera/policy";
import { assetContractId, horizonAssetName, toClassicAsset, validateTrustlineXdr } from "@pera/swap";
import { Asset } from "@stellar/stellar-sdk";
import { classicAssetText, fallbackWarning, recipientItem, units, validUntilItem } from "./swap-card";
import { REUSE_MARGIN_MS, STEP_TRUSTLINE, fitsSequence, innerTransaction, withResult, xdrRejected, type SwapIntent } from "./swap-intent";
import { decodeTx, txExplorerUrl, txStep } from "./steps";
import type { BuiltStep, CardItem, ToolContext } from "./types";

export type CheckedTrustline = {
  hashHex: string;
  maxTime: number | null;
  /** Horizon name of the trustline's asset. */
  asset: string;
};

/**
 * validateTrustlineXdr, plus the check it cannot do alone: the asset's SAC id must be asset_out,
 * so a trustline for any other asset is refused even when asset_out has no known classic form.
 */
export function checkTrustlineXdr(envelopeXdr: string, p: { owner: string; assetOut: string; classicOut: string | null }): CheckedTrustline {
  const expected = p.classicOut === null ? undefined : toClassicAsset(p.classicOut);
  const r = validateTrustlineXdr(envelopeXdr, { owner: p.owner, ...(expected ? { asset: expected } : {}) });
  if (!r.ok) throw xdrRejected("trustline", r.problems);
  const op = innerTransaction(envelopeXdr).operations[0];
  const line = op?.type === "changeTrust" && op.line instanceof Asset ? op.line : null;
  if (line === null || assetContractId(line) !== p.assetOut) {
    const what = line === null ? "an unreadable asset" : horizonAssetName(line);
    throw xdrRejected("trustline", [{ code: "trustline_not_allowed", message: `the trustline is for ${what}, but the swap buys ${p.assetOut}` }]);
  }
  return { hashHex: r.hashHex, maxTime: r.maxTime, asset: horizonAssetName(line) };
}

/** Horizon name of the asset step 0 trusts. */
function trustlineAssetOf(intent: SwapIntent): string {
  if (intent.route === "classic") return intent.destAsset;
  if (intent.trustline === null) throw new PeraError("invalid_step", "this swap has no trustline step");
  return intent.trustline.asset;
}

/**
 * Soroswap's changeTrust is used as long as it is the account's next transaction and expires soon
 * (at most the 5 minutes rule 4 allows); otherwise pera builds the same changeTrust itself rather
 * than asking Soroswap for another quote.
 */
function usableSoroswapTrustline(envelopeXdr: string, sequence: string, nowMs: number): boolean {
  if (!fitsSequence(envelopeXdr, sequence)) return false;
  const maxTime = Number(innerTransaction(envelopeXdr).timeBounds?.maxTime ?? "0");
  return maxTime > 0 && maxTime * 1000 > nowMs + REUSE_MARGIN_MS && maxTime * 1000 <= nowMs + AUTO_MAX_TX_SECONDS * 1000;
}

export async function buildTrustlineStep(intent: SwapIntent, tctx: ToolContext): Promise<BuiltStep> {
  const owner = tctx.owner.address;
  const asset = trustlineAssetOf(intent);
  const sequence = await tctx.app.stellar.accountSequence(owner);
  const nowMs = tctx.app.clock.now();
  const soroswapXdr = intent.route === "soroswap" ? (intent.trustline?.xdr ?? null) : null;
  let envelope: string;
  if (soroswapXdr !== null && usableSoroswapTrustline(soroswapXdr, sequence, nowMs)) {
    envelope = soroswapXdr;
  } else {
    const line = toClassicAsset(asset);
    envelope = buildTrustlineTx({ owner, sequence, nowSec: Math.floor(nowMs / 1000), asset: { code: line.getCode(), issuer: line.getIssuer() ?? "" } }).xdr;
  }
  const checked = checkTrustlineXdr(envelope, { owner, assetOut: intent.assetOut, classicOut: asset });
  const effects = decodeTx(tctx, envelope);
  const step = txStep({
    tctx,
    label: STEP_TRUSTLINE,
    kind: "trustline",
    xdr: envelope,
    hashHex: checked.hashHex,
    effects,
    staleAt: checked.maxTime === null ? null : checked.maxTime * 1000,
    summary: trustlineSummary(intent, asset, owner, effects),
    warnings: [
      "Opening a trustline sets aside 0.5 XLM of the account's balance as a reserve.",
      ...(intent.route === "classic" ? fallbackWarning(intent.fallback) : []),
    ],
    minOut: null,
  });
  return withResult(step, { asset, explorer: txExplorerUrl(checked.hashHex) });
}

function trustlineSummary(intent: SwapIntent, asset: string, owner: string, effects: DecodedEffects): CardItem[] {
  const minOut = intent.route === "soroswap" ? intent.quote.minOut : intent.destMin;
  return [
    { label: "Step", value: `Open a trustline to ${classicAssetText(asset)} so the wallet can receive it` },
    { label: "Asset", value: asset },
    recipientItem(owner),
    {
      label: "Then",
      value: `swap ${units(intent.amountIn, intent.labelIn)} for at least ${units(minOut, intent.labelOut)} (${intent.route}), signed as the next step`,
    },
    validUntilItem(effects),
  ];
}
