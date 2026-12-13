import { USDC } from "@pera/core";
import { Asset, Operation } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { OWNER, STRANGER, classicTx, feeBumpOf, gAddress } from "../testing/xdr";
import { validateClassicSwapXdr, validateTrustlineXdr } from "./validate-classic";
import type { ValidationResult } from "./validation";

const USDC_ASSET = new Asset(USDC.code, USDC.issuer);
const EURC = new Asset("EURC", gAddress(9));

const codes = (r: ValidationResult): string[] => (r.ok ? [] : r.problems.map((p) => p.code));
const strictSend = (destination: string, extra: { source?: string; destAsset?: Asset } = {}) =>
  Operation.pathPaymentStrictSend({
    sendAsset: Asset.native(),
    sendAmount: "10",
    destination,
    destAsset: extra.destAsset ?? USDC_ASSET,
    destMin: "23",
    path: [],
    ...(extra.source ? { source: extra.source } : {}),
  });
const trust = (asset: Asset, limit?: string) => Operation.changeTrust({ asset, ...(limit === undefined ? {} : { limit }) });

describe("validateClassicSwapXdr", () => {
  it("accepts [changeTrust] + path payments to the owner", () => {
    expect(validateClassicSwapXdr(classicTx({ ops: [trust(USDC_ASSET), strictSend(OWNER)] }), { owner: OWNER })).toMatchObject({ ok: true });
    expect(validateClassicSwapXdr(classicTx({ ops: [strictSend(OWNER)] }), { owner: OWNER }).ok).toBe(true);
    const receive = Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: "11", destination: OWNER, destAsset: USDC_ASSET, destAmount: "23", path: [] });
    expect(validateClassicSwapXdr(classicTx({ ops: [receive] }), { owner: OWNER }).ok).toBe(true);
  });

  it("rejects any payment or path payment to someone else", () => {
    expect(codes(validateClassicSwapXdr(classicTx({ ops: [strictSend(STRANGER)] }), { owner: OWNER }))).toEqual(["destination_not_owner"]);
    const receive = Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: "11", destination: STRANGER, destAsset: USDC_ASSET, destAmount: "23", path: [] });
    expect(codes(validateClassicSwapXdr(classicTx({ ops: [receive] }), { owner: OWNER }))).toEqual(["destination_not_owner"]);
    const pay = Operation.payment({ destination: STRANGER, asset: Asset.native(), amount: "1" });
    expect(codes(validateClassicSwapXdr(classicTx({ ops: [strictSend(OWNER), pay] }), { owner: OWNER }))).toEqual(["destination_not_owner"]);
  });

  it("rejects a non-owner transaction or operation source", () => {
    expect(codes(validateClassicSwapXdr(classicTx({ source: STRANGER, ops: [strictSend(OWNER)] }), { owner: OWNER }))).toEqual(["source_not_owner"]);
    expect(codes(validateClassicSwapXdr(classicTx({ ops: [strictSend(OWNER, { source: STRANGER })] }), { owner: OWNER }))).toEqual(["op_source_not_owner"]);
  });

  it("rejects operations a swap does not need", () => {
    const merge = Operation.accountMerge({ destination: OWNER });
    expect(codes(validateClassicSwapXdr(classicTx({ ops: [strictSend(OWNER), merge] }), { owner: OWNER }))).toEqual(["op_not_allowed"]);
    const options = Operation.setOptions({ masterWeight: 0 });
    expect(codes(validateClassicSwapXdr(classicTx({ ops: [strictSend(OWNER), options] }), { owner: OWNER }))).toEqual(["op_not_allowed"]);
  });

  it("only lets changeTrust open a trustline for the delivered asset", () => {
    expect(codes(validateClassicSwapXdr(classicTx({ ops: [trust(USDC_ASSET, "0"), strictSend(OWNER)] }), { owner: OWNER }))).toEqual(["trustline_not_allowed"]);
    expect(codes(validateClassicSwapXdr(classicTx({ ops: [trust(EURC), strictSend(OWNER)] }), { owner: OWNER }))).toEqual(["trustline_not_allowed"]);
    expect(codes(validateClassicSwapXdr(classicTx({ ops: [trust(USDC_ASSET)] }), { owner: OWNER }))).toEqual(["no_path_payment", "trustline_not_allowed"]);
  });

  it("rejects fee bumps and garbage", () => {
    expect(codes(validateClassicSwapXdr(feeBumpOf(classicTx({ ops: [strictSend(OWNER)] })), { owner: OWNER }))).toEqual(["fee_bump"]);
    expect(codes(validateClassicSwapXdr("AAAA", { owner: OWNER }))).toEqual(["invalid_xdr"]);
    expect(() => validateClassicSwapXdr("AAAA", { owner: "nope" })).toThrow(expect.objectContaining({ code: "swap_invalid_input" }));
  });
});

describe("validateTrustlineXdr", () => {
  it("accepts the owner's single changeTrust that opens the expected trustline", () => {
    const txXdr = classicTx({ ops: [trust(USDC_ASSET)] });
    expect(validateTrustlineXdr(txXdr, { owner: OWNER, asset: USDC_ASSET })).toMatchObject({ ok: true });
    expect(validateTrustlineXdr(txXdr, { owner: OWNER }).ok).toBe(true);
  });

  it("rejects anything else", () => {
    expect(codes(validateTrustlineXdr(classicTx({ ops: [trust(EURC)] }), { owner: OWNER, asset: USDC_ASSET }))).toEqual(["trustline_not_allowed"]);
    expect(codes(validateTrustlineXdr(classicTx({ ops: [trust(USDC_ASSET, "0")] }), { owner: OWNER }))).toEqual(["trustline_not_allowed"]);
    expect(codes(validateTrustlineXdr(classicTx({ ops: [trust(USDC_ASSET), strictSend(OWNER)] }), { owner: OWNER }))).toEqual(["op_count"]);
    expect(codes(validateTrustlineXdr(classicTx({ ops: [strictSend(OWNER)] }), { owner: OWNER }))).toEqual(["op_not_allowed"]);
    expect(codes(validateTrustlineXdr(classicTx({ source: STRANGER, ops: [trust(USDC_ASSET)] }), { owner: OWNER }))).toEqual(["source_not_owner"]);
    const foreignOp = Operation.changeTrust({ asset: USDC_ASSET, source: STRANGER });
    expect(codes(validateTrustlineXdr(classicTx({ ops: [foreignOp] }), { owner: OWNER }))).toEqual(["op_source_not_owner"]);
  });
});
