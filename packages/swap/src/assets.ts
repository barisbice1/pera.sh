import { NETWORK_PASSPHRASE, PeraError, USDC, XLM_SAC, isContractId } from "@pera/core";
import { Asset } from "@stellar/stellar-sdk";

/** "native" / "XLM" or "CODE:ISSUER" → classic asset. */
export function toClassicAsset(spec: string): Asset {
  const s = spec.trim();
  if (s === "native" || s.toUpperCase() === "XLM") return Asset.native();
  const m = /^([A-Za-z0-9]{1,12}):(G[A-Z2-7]{55})$/.exec(s);
  if (!m?.[1] || !m[2]) throw new PeraError("swap_invalid_asset", `expected "native" or CODE:ISSUER, got "${s.slice(0, 80)}"`);
  try {
    return new Asset(m[1], m[2]);
  } catch (e) {
    throw new PeraError("swap_invalid_asset", `invalid classic asset "${s}"`, { cause: e });
  }
}

/** Stellar Asset Contract id of a classic asset on testnet; the policy keys every asset by it. */
export const assetContractId = (asset: Asset): string => asset.contractId(NETWORK_PASSPHRASE);

/** Horizon notation: "native" or "CODE:ISSUER". */
export const horizonAssetName = (asset: Asset): string => (asset.isNative() ? "native" : `${asset.getCode()}:${asset.getIssuer() ?? ""}`);

export interface SwapAsset {
  /** Contract id the Soroswap path and the policy use. */
  contractId: string;
  /** Classic form for the path-payment fallback; null when the asset is not a known SAC. */
  classic: Asset | null;
}

/**
 * swap tool input → asset (plan 5.4): "XLM", "USDC" (always Circle's testnet USDC, never Soroswap's
 * test token) or a contract id. `sacAssets` (contract id → "native" | "CODE:ISSUER", the shape of the
 * policy registry's map) names further SACs the classic fallback may trade; each entry is checked
 * against Asset.contractId on testnet before it is trusted.
 */
export function resolveSwapAsset(input: string, sacAssets: Record<string, string> = {}): SwapAsset {
  const s = input.trim();
  const upper = s.toUpperCase();
  if (upper === "XLM" || s === XLM_SAC) return { contractId: XLM_SAC, classic: Asset.native() };
  if (upper === "USDC" || s === USDC.sac) return { contractId: USDC.sac, classic: new Asset(USDC.code, USDC.issuer) };
  if (!isContractId(s)) throw new PeraError("swap_invalid_asset", `expected XLM, USDC or a contract id (C…), got "${s.slice(0, 80)}"`);
  const named = sacAssets[s];
  if (named === undefined) return { contractId: s, classic: null };
  const classic = toClassicAsset(named);
  if (assetContractId(classic) !== s) {
    throw new PeraError("swap_invalid_asset", `${named} is not the asset of contract ${s} on testnet`, { details: { contractId: s, asset: named } });
  }
  return { contractId: s, classic };
}
