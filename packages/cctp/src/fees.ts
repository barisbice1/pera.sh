// Adapted from pera-wallet@09cf7f73:packages/cctp/src/fees.ts
// The Iris lookup moved to iris.ts and no longer assumes 0 bps when Iris fails; fee math is exact to
// 1/1000 bps, the resolution of the TokenMessengerMinter's min fee (MIN_FEE_MULTIPLIER = 10^7).
import { roundDownToCctp } from "@pera/core/amount";
import { PeraError } from "@pera/core/errors";

/** Smallest burnable amount: 10 stroops = 0.000001 USDC, one unit of CCTP's 6 decimals. */
export const MIN_BRIDGE_STROOPS = 10n;

/** 1 bps = 1000 units of the contract's 1/10^7 fee scale. */
const MILLI_PER_BPS = 1000n;
const FEE_SCALE = 10_000_000n;

/**
 * Rounds a stroop amount down to 6 decimals (what the contract burns; the 7th decimal stays with the
 * owner) and enforces the 10-stroop minimum.
 */
export function normaliseBridgeAmount(stroops: bigint): bigint {
  if (stroops < 0n) throw new PeraError("invalid_amount", "bridge amount must not be negative", { details: { stroops: stroops.toString() } });
  const amount = roundDownToCctp(stroops);
  if (amount < MIN_BRIDGE_STROOPS) {
    throw new PeraError("bridge_amount_too_small", "bridge amount must be at least 0.000001 USDC (10 stroops)", {
      details: { stroops: stroops.toString(), minimum: MIN_BRIDGE_STROOPS.toString() },
    });
  }
  return amount;
}

/**
 * Iris minimumFee (bps, may be fractional) → integer 1/1000 bps, rounded up. Parses the decimal text
 * so 1.3 stays 1300 instead of picking up float noise.
 */
export function bpsToMilli(bps: number): bigint {
  if (!Number.isFinite(bps) || bps < 0 || bps >= 10_000) {
    throw new PeraError("invalid_fee_bps", "fee must be a finite number of basis points in [0, 10000)", { details: { bps } });
  }
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(bps));
  if (!m) return BigInt(Math.ceil(bps * 1000)); // exponent notation: only tiny values get here
  const whole = m[1] ?? "0";
  const frac = m[2] ?? "";
  const milli = BigInt(whole) * MILLI_PER_BPS + BigInt(frac.slice(0, 3).padEnd(3, "0"));
  return /[1-9]/.test(frac.slice(3)) ? milli + 1n : milli;
}

/** ceil(amount × bps / 10 000), in the units of `amount`. */
export function feeFromBps(amount: bigint, bps: number): bigint {
  if (amount < 0n) throw new PeraError("invalid_amount", "amount must not be negative", { details: { amount: amount.toString() } });
  const num = amount * bpsToMilli(bps);
  return (num + FEE_SCALE - 1n) / FEE_SCALE;
}

/**
 * deposit_for_burn max_fee in stroops: ceil(amount × bps / 10 000), rounded up to a multiple of 10.
 * The contract truncates max_fee to 6 decimals before comparing it with its minimum fee, so rounding
 * up keeps the burn from failing with InsufficientMaxFee.
 */
export function computeMaxFee(amount: bigint, minimumFeeBps: number): bigint {
  const fee = feeFromBps(amount, minimumFeeBps);
  return ((fee + 9n) / 10n) * 10n;
}
