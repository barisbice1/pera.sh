import { NETWORK_PASSPHRASE, USDC } from "@pera/core";
import { Asset, FeeBumpTransaction, type Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { OWNER, STRANGER, gAddress } from "../testing/xdr";
import { buildPathPaymentTx } from "./classic-tx";
import { computeDestMin } from "./slippage";
import { validateClassicSwapXdr } from "./validate-classic";

const USDC_ASSET = new Asset(USDC.code, USDC.issuer);
const NOW = Date.parse("2026-12-13T12:00:00Z");

const decode = (txXdr: string): Transaction => {
  const tx = TransactionBuilder.fromXDR(txXdr, NETWORK_PASSPHRASE);
  if (tx instanceof FeeBumpTransaction) throw new Error("unexpected fee bump");
  return tx;
};

describe("computeDestMin", () => {
  it("is floor(amount × (1 − bps/10 000))", () => {
    // Horizon's 23.7524757 USDC for 10 XLM at 0.5 %: 236337133.215 → 236337133.
    expect(computeDestMin("237524757", 50)).toBe(236_337_133n);
    // Same rule as Soroswap's otherAmountThreshold in the simulated quote: 1226363 → 1220231.
    expect(computeDestMin(1_226_363n, 50)).toBe(1_220_231n);
    expect(computeDestMin("1000", 0)).toBe(1000n);
    expect(computeDestMin("1000", 10_000)).toBe(0n);
    expect(computeDestMin("1", 1)).toBe(0n);
    expect(computeDestMin("9999", 1)).toBe(9998n);
    // i128 max: exact in bigint, no float rounding.
    expect(computeDestMin("170141183460469231731687303715884105727", 100)).toBe(168439771625864539414370430678725264669n);
  });

  it("rejects bad slippage and amounts", () => {
    for (const bps of [-1, 10_001, 0.5, Number.NaN]) {
      expect(() => computeDestMin("1000", bps)).toThrow(expect.objectContaining({ code: "swap_invalid_slippage" }));
    }
    for (const amount of ["-1", "1.5", "", "01", "abc"]) {
      expect(() => computeDestMin(amount, 50)).toThrow(expect.objectContaining({ code: "swap_invalid_amount" }));
    }
    expect(() => computeDestMin(-1n, 50)).toThrow(expect.objectContaining({ code: "swap_invalid_amount" }));
  });
});

describe("buildPathPaymentTx", () => {
  const base = {
    owner: OWNER,
    sequence: "100",
    sendAsset: Asset.native(),
    sendAmount: "100000000",
    destAsset: USDC_ASSET,
    destMin: computeDestMin("237524757", 50),
    path: [] as Asset[],
    addTrustline: true,
    now: NOW,
  };

  it("builds [changeTrust] + pathPaymentStrictSend to the owner, unsigned", () => {
    const out = buildPathPaymentTx(base);
    const tx = decode(out.xdr);
    expect(tx.source).toBe(OWNER);
    expect(tx.sequence).toBe("101");
    expect(tx.fee).toBe("200");
    expect(tx.signatures).toHaveLength(0);
    expect(tx.timeBounds).toEqual({ minTime: "0", maxTime: String(NOW / 1000 + 180) });
    expect(out.maxTime).toBe(NOW / 1000 + 180);
    expect(out.hashHex).toBe(Buffer.from(tx.hash()).toString("hex"));
    const [trust, swap] = tx.operations;
    expect(trust).toMatchObject({ type: "changeTrust", limit: "922337203685.4775807" });
    expect(trust?.type === "changeTrust" && trust.line instanceof Asset && trust.line.equals(USDC_ASSET)).toBe(true);
    expect(swap).toMatchObject({ type: "pathPaymentStrictSend", sendAmount: "10.0000000", destination: OWNER, destMin: "23.6337133", path: [] });
    expect(swap?.type === "pathPaymentStrictSend" && swap.sendAsset.isNative() && swap.destAsset.equals(USDC_ASSET)).toBe(true);
    expect(tx.operations).toHaveLength(2);
    expect(validateClassicSwapXdr(out.xdr, { owner: OWNER })).toEqual({ ok: true, hashHex: out.hashHex, maxTime: out.maxTime });
  });

  it("omits changeTrust when the trustline exists, and keeps the path", () => {
    const hop = new Asset("EURC", gAddress(9));
    const out = buildPathPaymentTx({ ...base, addTrustline: false, path: [hop] });
    const tx = decode(out.xdr);
    expect(tx.fee).toBe("100");
    expect(tx.operations).toHaveLength(1);
    const op = tx.operations[0];
    expect(op?.type === "pathPaymentStrictSend" && op.path.length === 1 && op.path[0]?.equals(hop)).toBe(true);
  });

  it("is deterministic for the same input", () => {
    expect(buildPathPaymentTx(base)).toEqual(buildPathPaymentTx(base));
  });

  it("rejects bad input", () => {
    const cases: Array<[Partial<typeof base> & { timeoutSeconds?: number; baseFee?: string }, string]> = [
      [{ owner: "GABC" }, "swap_invalid_input"],
      [{ owner: STRANGER.toLowerCase() }, "swap_invalid_input"],
      [{ sequence: "-1" }, "swap_invalid_input"],
      [{ sendAmount: "0" }, "swap_invalid_amount"],
      [{ destMin: 0n }, "swap_invalid_amount"],
      [{ destAsset: Asset.native(), addTrustline: false }, "swap_same_asset"],
      [{ path: Array.from({ length: 6 }, () => new Asset("EURC", gAddress(9))) }, "swap_invalid_input"],
      [{ sendAsset: USDC_ASSET, destAsset: Asset.native() }, "swap_invalid_input"],
      [{ timeoutSeconds: 301 }, "swap_invalid_input"],
      [{ timeoutSeconds: 0 }, "swap_invalid_input"],
      [{ baseFee: "0" }, "swap_invalid_input"],
    ];
    for (const [patch, code] of cases) {
      expect(() => buildPathPaymentTx({ ...base, ...patch }), JSON.stringify(Object.keys(patch))).toThrow(expect.objectContaining({ code }));
    }
  });
});
