import { PeraError } from "@pera/core";

/** 10 000 basis points = 100 %. */
export const BPS_DENOMINATOR = 10_000;
/** The swap tool's slippage when the assistant gives none (plan 5.4); above 500 bps the policy always asks. */
export const DEFAULT_SLIPPAGE_BPS = 50;

export function assertSlippageBps(bps: number): void {
  if (!Number.isInteger(bps) || bps < 0 || bps > BPS_DENOMINATOR) {
    throw new PeraError("swap_invalid_slippage", `slippage must be a whole number of basis points between 0 and ${BPS_DENOMINATOR}`, {
      details: { slippageBps: bps },
    });
  }
}

/** Non-negative integer amount (stroops) from a base-10 string or bigint. */
export function toAmount(value: string | bigint, field: string): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) throw new PeraError("swap_invalid_amount", `${field} must not be negative`, { details: { field } });
    return value;
  }
  if (!/^(0|[1-9][0-9]{0,38})$/.test(value)) {
    throw new PeraError("swap_invalid_amount", `${field} must be a non-negative integer amount in stroops`, { details: { field } });
  }
  return BigInt(value);
}

/**
 * Minimum acceptable output: floor(amount × (1 − slippageBps / 10 000)), in integer arithmetic so
 * the result never rounds in the counterparty's favour.
 */
export function computeDestMin(amount: string | bigint, slippageBps: number): bigint {
  assertSlippageBps(slippageBps);
  const a = toAmount(amount, "destination amount");
  return (a * BigInt(BPS_DENOMINATOR - slippageBps)) / BigInt(BPS_DENOMINATOR);
}
