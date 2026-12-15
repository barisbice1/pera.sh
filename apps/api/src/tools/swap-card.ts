/**
 * Card lines and warnings of the swap steps (plan 5.5: route, amounts, recipient, validity). The
 * card itself adds the network, the total fee and the warnings it derives from the effects (no
 * maxTime, no simulation, partly decoded), so the steps do not repeat them. Every amount is shown in
 * units with 7 decimals, the precision the tool input uses for any asset.
 */
import { fromStroops } from "@pera/core/amount";
import { stellarAccountUrl, stellarContractUrl } from "@pera/core/explorer";
import { AUTO_MAX_SLIPPAGE_BPS, type DecodedEffects } from "@pera/policy";
import type { CardItem } from "./types";

/** "12.5 XLM" (labels are XLM, an asset code or a full contract id). */
export const units = (stroops: string | bigint, label: string): string => `${fromStroops(stroops)} ${label}`;

/** "CB3T…OV2F" for long account or contract ids, so a title stays readable; cards show the full id. */
export function shortId(value: string): string {
  return /^[CG][A-Z2-7]{55}$/.test(value) ? `${value.slice(0, 4)}…${value.slice(-4)}` : value;
}

/** Horizon name → "XLM" or "CODE (issuer GABC…WXYZ)". */
export function classicAssetText(name: string): string {
  if (name === "native") return "XLM";
  const [code = name, issuer = ""] = name.split(":");
  return issuer ? `${code} (issuer ${shortId(issuer)})` : code;
}

export function slippageText(bps: number): string {
  return `${bps / 100}% (${bps} bps)`;
}

export function recipientItem(owner: string): CardItem {
  return { label: "Recipient", value: `${owner} (your wallet)`, href: stellarAccountUrl(owner) };
}

export function contractItem(label: string, contract: string): CardItem {
  return { label, value: contract, href: stellarContractUrl(contract) };
}

/** When the decoded transaction stops being valid. */
export function validUntilItem(effects: DecodedEffects): CardItem {
  const maxTime = effects.timeBounds?.maxTime ?? 0;
  return { label: "Valid until", value: maxTime > 0 ? new Date(maxTime * 1000).toISOString() : "no expiry" };
}

/** Slippage the policy never auto-approves (plan 5.2 condition q). */
export function slippageWarnings(slippageBps: number): string[] {
  return slippageBps > AUTO_MAX_SLIPPAGE_BPS
    ? [`Slippage of ${slippageText(slippageBps)} is above ${AUTO_MAX_SLIPPAGE_BPS / 100}%: you may receive much less than expected.`]
    : [];
}

export function fallbackWarning(fallback: { code: string } | null): string[] {
  return fallback === null ? [] : [`Soroswap could not be used (${fallback.code}): this swap uses a classic path payment on the Stellar DEX instead.`];
}
