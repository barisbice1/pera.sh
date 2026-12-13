import { Asset, LiquidityPoolAsset, StrKey } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE } from "@pera/core/constants";
import type { ContractRegistry, JsonValue } from "@pera/policy";

/** A classic asset in op details: its testnet SAC id is the asset key everywhere else. */
export type AssetJson = { contractId: string; code: string; issuer: string | null };

const sacIds = new Map<string, string>();
/** Assets come from untrusted envelopes and events: keep the cache small in a long-running server. */
const SAC_CACHE_LIMIT = 256;

/** Asset.contractId on testnet, cached (it encodes and hashes a preimage on every call). */
export function sacId(asset: Asset): string {
  const key = asset.toString();
  let id = sacIds.get(key);
  if (id === undefined) {
    id = asset.contractId(NETWORK_PASSPHRASE);
    if (sacIds.size >= SAC_CACHE_LIMIT) sacIds.clear();
    sacIds.set(key, id);
  }
  return id;
}

export function assetJson(asset: Asset): AssetJson {
  return { contractId: sacId(asset), code: asset.code, issuer: asset.issuer ?? null };
}

/** changeTrust line: a classic asset or liquidity pool shares. */
export function trustLineJson(line: Asset | LiquidityPoolAsset): JsonValue {
  if (line instanceof LiquidityPoolAsset) {
    return { liquidityPool: { assetA: assetJson(line.assetA), assetB: assetJson(line.assetB), fee: line.fee } };
  }
  return assetJson(line);
}

const ASSET_CODE = /^[A-Za-z0-9]{1,12}$/;

/** Parses a SEP-11 asset string as CAP-67 SAC events carry it: "native" or "CODE:ISSUER". */
export function parseSacAsset(s: string): Asset | null {
  if (s === "native") return Asset.native();
  const parts = s.split(":");
  const [code, issuer] = parts;
  if (parts.length !== 2 || code === undefined || issuer === undefined) return null;
  // Asset("XLM", "") would silently become native: require a real code and issuer.
  if (!ASSET_CODE.test(code) || !StrKey.isValidEd25519PublicKey(issuer)) return null;
  try {
    return new Asset(code, issuer);
  } catch {
    return null;
  }
}

/** A CAP-67 event is from a real SAC only if the contract that emitted it is the SAC of the asset it names. */
export function isSacOf(contractId: string, assetString: string | null): boolean {
  const asset = assetString === null ? null : parseSacAsset(assetString);
  return asset !== null && sacId(asset) === contractId;
}

/**
 * A registry SAC (auth-tree flows name no asset). The entry must also hash to its key, so a
 * misconfigured registry cannot vouch for a contract that is not that asset's SAC.
 */
export function isRegistrySac(registry: ContractRegistry, contractId: string): boolean {
  return Object.hasOwn(registry.sacAssets, contractId) && isSacOf(contractId, registry.sacAssets[contractId] ?? null);
}
