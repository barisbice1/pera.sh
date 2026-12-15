/**
 * swap tool input (plan 5.4 swap, D1.8f): what the assistant may ask for and how it maps onto the
 * contract ids the policy and Soroswap use. There is deliberately no recipient parameter: the
 * output of a swap only ever reaches the owner's wallet, so the schema rejects unknown keys instead
 * of silently dropping a `recipient` an assistant may have meant.
 */
import { PeraError } from "@pera/core/errors";
import { fromStroops, toStroops } from "@pera/core/amount";
import { USDC, XLM_SAC } from "@pera/core/constants";
import { isContractId } from "@pera/core/types";
import { assetLabel, type ContractRegistry } from "@pera/policy";
import { DEFAULT_SLIPPAGE_BPS, horizonAssetName, resolveSwapAsset } from "@pera/swap";
import { z } from "zod";
import { decimalAmount, inputBase } from "./common";

const INT64_MAX = (1n << 63n) - 1n;
const NAMED_ASSET = /^(xlm|usdc)$/i;

/** "XLM" / "USDC" (any case) or a contract id → the contract id, exactly as resolveSwapAsset maps them. */
function assetKey(value: string): string {
  const upper = value.toUpperCase();
  if (upper === "XLM") return XLM_SAC;
  if (upper === "USDC") return USDC.sac;
  return value;
}

const swapAsset = z
  .string()
  .trim()
  .refine((v) => NAMED_ASSET.test(v) || isContractId(v), {
    error: 'asset: "XLM", "USDC" (Circle testnet USDC) or a token contract id (C…)',
  });

const positiveAmount = decimalAmount.refine(
  (v) => {
    let stroops: bigint;
    try {
      stroops = toStroops(v);
    } catch {
      // zod runs refinements after a failed format check too; that check already reports this value.
      return true;
    }
    return stroops > 0n && stroops <= INT64_MAX;
  },
  { error: "amount must be greater than 0 and fit a Stellar amount (int64 stroops)" },
);

export const swapInputSchema = z
  .strictObject({
    ...inputBase,
    asset_in: swapAsset,
    asset_out: swapAsset,
    amount: positiveAmount,
    slippage_bps: z
      .number()
      .int({ error: "slippage_bps must be a whole number of basis points" })
      .min(1, { error: "slippage_bps is at least 1 (0.01%)" })
      .max(10_000, { error: "slippage_bps is at most 10000 (100%)" })
      .default(DEFAULT_SLIPPAGE_BPS),
  })
  .refine((v) => assetKey(v.asset_in) !== assetKey(v.asset_out), {
    error: "asset_in and asset_out are the same asset",
    path: ["asset_out"],
  });

export type SwapInput = z.output<typeof swapInputSchema>;

/** What every route needs from the input, resolved against the registry (no outbound request). */
export type SwapBase = {
  /** Contract ids (SAC ids for classic assets): the keys of the policy, the decoder and Soroswap. */
  assetIn: string;
  assetOut: string;
  /** Horizon names ("native" / "CODE:ISSUER") when the asset is a known SAC, else null (Soroswap only). */
  classicIn: string | null;
  classicOut: string | null;
  /** "XLM", the asset code of a known SAC, or the contract id. */
  labelIn: string;
  labelOut: string;
  /** The input amount, normalised ("1.50" → "1.5"). */
  amount: string;
  /** Exact input in stroops. */
  amountIn: string;
  slippageBps: number;
};

export function swapBase(input: SwapInput, registry: ContractRegistry): SwapBase {
  const assetIn = resolveSwapAsset(input.asset_in, registry.sacAssets);
  const assetOut = resolveSwapAsset(input.asset_out, registry.sacAssets);
  if (assetIn.contractId === assetOut.contractId) throw new PeraError("invalid_args", "asset_in and asset_out are the same asset");
  const amountIn = toStroops(input.amount);
  if (amountIn <= 0n || amountIn > INT64_MAX) throw new PeraError("invalid_args", "amount must be greater than 0 and fit a Stellar amount");
  return {
    assetIn: assetIn.contractId,
    assetOut: assetOut.contractId,
    classicIn: assetIn.classic ? horizonAssetName(assetIn.classic) : null,
    classicOut: assetOut.classic ? horizonAssetName(assetOut.classic) : null,
    labelIn: assetLabel(assetIn.contractId, registry),
    labelOut: assetLabel(assetOut.contractId, registry),
    amount: fromStroops(amountIn),
    amountIn: amountIn.toString(),
    slippageBps: input.slippage_bps,
  };
}
