import { fromStroops } from "@pera/core/amount";
import type { ContractRegistry } from "./registry";

/** Short asset name for decision reasons: XLM, the asset code of a known SAC, else the contract id. */
export function assetLabel(asset: string, registry: ContractRegistry): string {
  const known = Object.hasOwn(registry.sacAssets, asset) ? registry.sacAssets[asset] : undefined;
  if (known === undefined) return asset;
  if (known === "native") return "XLM";
  return known.split(":")[0] || asset;
}

/** Amount in human units for known SACs (7 decimals), smallest units otherwise. */
export function formatAmount(asset: string, amount: bigint, registry: ContractRegistry): string {
  if (Object.hasOwn(registry.sacAssets, asset)) return `${fromStroops(amount)} ${assetLabel(asset, registry)}`;
  return `${amount} units of ${asset}`;
}
