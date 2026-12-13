import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bpsToMilli, computeMaxFee, feeFromBps, MIN_BRIDGE_STROOPS, normaliseBridgeAmount } from "./fees";

/**
 * The TokenMessengerMinter's own minimum (circlefin/stellar-cctp min_fee_controller storage.rs):
 * floor(canonicalAmount × minFee / 10^7), at least 1 when a fee is configured; minFee is in 1/1000 bps.
 */
function onChainMinFee(canonicalAmount: bigint, minFee: bigint): bigint {
  if (minFee === 0n) return 0n;
  const fee = (canonicalAmount * minFee) / 10_000_000n;
  return fee === 0n ? 1n : fee;
}

describe("normaliseBridgeAmount", () => {
  it("rounds down to 6 decimals", () => {
    expect(normaliseBridgeAmount(1_234_567n)).toBe(1_234_560n);
    expect(normaliseBridgeAmount(10_000_000n)).toBe(10_000_000n);
    expect(normaliseBridgeAmount(19n)).toBe(10n);
    expect(normaliseBridgeAmount(MIN_BRIDGE_STROOPS)).toBe(10n);
  });

  it("enforces the 10-stroop minimum", () => {
    expect(() => normaliseBridgeAmount(9n)).toThrow(expect.objectContaining({ code: "bridge_amount_too_small" }));
    expect(() => normaliseBridgeAmount(0n)).toThrow(expect.objectContaining({ code: "bridge_amount_too_small" }));
    expect(() => normaliseBridgeAmount(-10n)).toThrow(expect.objectContaining({ code: "invalid_amount" }));
  });
});

describe("bpsToMilli", () => {
  it("is exact to 1/1000 bps and rounds up beyond", () => {
    expect(bpsToMilli(0)).toBe(0n);
    expect(bpsToMilli(1)).toBe(1000n);
    expect(bpsToMilli(1.3)).toBe(1300n);
    expect(bpsToMilli(0.001)).toBe(1n);
    expect(bpsToMilli(0.0015)).toBe(2n);
    expect(bpsToMilli(1e-7)).toBe(1n);
    expect(bpsToMilli(9999.999)).toBe(9_999_999n);
  });

  it("rejects values the contract cannot hold", () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 10_000, 12_345]) {
      expect(() => bpsToMilli(bad)).toThrow(expect.objectContaining({ code: "invalid_fee_bps" }));
    }
  });
});

describe("feeFromBps and computeMaxFee", () => {
  it("computes ceil(amount × bps / 10 000)", () => {
    expect(feeFromBps(10_000_000n, 0)).toBe(0n);
    expect(feeFromBps(10_000_000n, 1)).toBe(1_000n);
    expect(feeFromBps(10_000_000n, 1.3)).toBe(1_300n);
    expect(feeFromBps(12_345_670n, 1.3)).toBe(1_605n);
    expect(feeFromBps(3n, 1)).toBe(1n);
  });

  it("rounds the max fee up to a multiple of 10 stroops", () => {
    expect(computeMaxFee(12_345_670n, 1.3)).toBe(1_610n);
    expect(computeMaxFee(10_000_000n, 1)).toBe(1_000n);
    expect(computeMaxFee(10_000_000n, 0)).toBe(0n);
    expect(computeMaxFee(20n, 0.001)).toBe(10n);
  });

  it("always clears the contract's minimum fee after it truncates max_fee to 6 decimals", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 2n, max: 10n ** 15n }), fc.integer({ min: 0, max: 9_999_999 }), (canonical, milli) => {
        const amount = canonical * 10n;
        const bps = milli / 1000;
        const maxFee = computeMaxFee(amount, bps);
        const exact = feeFromBps(amount, bps);
        expect(maxFee % 10n).toBe(0n);
        expect(maxFee - exact >= 0n && maxFee - exact < 10n).toBe(true);
        expect(maxFee / 10n >= onChainMinFee(canonical, BigInt(milli))).toBe(true);
        // feeFromBps is the true ceiling.
        expect(exact * 10_000_000n >= amount * BigInt(milli)).toBe(true);
        if (exact > 0n) expect((exact - 1n) * 10_000_000n < amount * BigInt(milli)).toBe(true);
      }),
    );
  });
});
