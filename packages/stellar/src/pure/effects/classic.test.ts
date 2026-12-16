import { Account, Asset, Claimant, LiquidityPoolAsset, MuxedAccount, Operation, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE, USDC, XLM_SAC } from "@pera/core/constants";
import { PeraError } from "@pera/core/errors";
import { describe, expect, it } from "vitest";
import { decodeTransaction } from "./index";
import { ALICE, BOB, buildTx, decode, invoke, muxed, OWNER, registry, simulation } from "./test-helpers";

const usdc = new Asset(USDC.code, USDC.issuer);
const USDC_JSON = { contractId: USDC.sac, code: "USDC", issuer: USDC.issuer };
const XLM_JSON = { contractId: XLM_SAC, code: "XLM", issuer: null };
const POOL_ID = "ab".repeat(32);
const BALANCE_ID = `00000000${"cd".repeat(32)}`;

const out = (asset: string, amount: string, counterparty: string) => ({ asset, amount, counterparty, source: "classic_op", verifiedSac: true });

describe("decodeTransaction: preconditions", () => {
  const build = (opts: { minAccountSequence?: string } = {}) => {
    const b = new TransactionBuilder(new Account(OWNER, "41"), { fee: "100", networkPassphrase: NETWORK_PASSPHRASE }).addOperation(
      Operation.payment({ destination: ALICE, asset: Asset.native(), amount: "1" }),
    );
    if (opts.minAccountSequence !== undefined) b.setMinAccountSequence(opts.minAccountSequence);
    return b.setTimeout(300).build().toXDR();
  };

  it("lists none for a plain transaction", () => {
    expect(decodeTransaction(build(), { owner: OWNER, registry }).preconditions).toEqual([]);
  });

  it("lists a minSeqNum, which would survive the kill switch's bump", () => {
    expect(decodeTransaction(build({ minAccountSequence: "0" }), { owner: OWNER, registry }).preconditions).toEqual(["minSeqNum"]);
  });
});

describe("decodeTransaction: classic operations", () => {
  it("reads payments: an outflow from the owner, an inflow to it from someone else", () => {
    const tx = buildTx(OWNER, [
      Operation.payment({ destination: ALICE, asset: usdc, amount: "12.5" }),
      Operation.payment({ source: ALICE, destination: OWNER, asset: Asset.native(), amount: "0.0000001" }),
    ]);
    const e = decode(tx);
    expect(e).toMatchObject({
      kind: "transaction",
      network: "stellar:testnet",
      source: OWNER,
      feeSource: OWNER,
      soroban: false,
      hostFunction: null,
      declaredFee: "200",
      simulatedFee: null,
      simulated: false,
      message: null,
      allowances: [],
      calls: [],
      authExpirations: [],
      dataWrites: [],
      contracts: [],
      fullyDecoded: true,
      notes: [],
    });
    expect(e.outflows).toEqual([out(USDC.sac, "125000000", ALICE)]);
    expect(e.inflows).toEqual([out(XLM_SAC, "1", ALICE)]);
    expect(e.ops).toEqual([
      { index: 0, type: "payment", source: null, details: { destination: ALICE, asset: USDC_JSON, amount: "125000000" } },
      { index: 1, type: "payment", source: ALICE, details: { destination: OWNER, asset: XLM_JSON, amount: "1" } },
    ]);
  });

  it("reads path payments: send side out of the owner, guaranteed receive side into it", () => {
    const e = decode(
      buildTx(OWNER, [
        Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: "10", destination: OWNER, destAsset: usdc, destMin: "1.5", path: [] }),
        Operation.pathPaymentStrictReceive({ sendAsset: usdc, sendMax: "2", destination: ALICE, destAsset: Asset.native(), destAmount: "3", path: [Asset.native()] }),
        Operation.pathPaymentStrictReceive({ source: BOB, sendAsset: usdc, sendMax: "4", destination: OWNER, destAsset: Asset.native(), destAmount: "5", path: [] }),
      ]),
    );
    expect(e.outflows).toEqual([out(XLM_SAC, "100000000", OWNER), out(USDC.sac, "20000000", ALICE)]);
    expect(e.inflows).toEqual([out(USDC.sac, "15000000", OWNER), out(XLM_SAC, "50000000", BOB)]);
    expect(e.ops[0]?.details).toEqual({ sendAsset: XLM_JSON, sendAmount: "100000000", destination: OWNER, destAsset: USDC_JSON, destMin: "15000000", path: [] });
    expect(e.ops[1]?.details).toEqual({ sendAsset: USDC_JSON, sendMax: "20000000", destination: ALICE, destAsset: XLM_JSON, destAmount: "30000000", path: [XLM_JSON] });
    expect(e.fullyDecoded).toBe(true);
  });

  it("reads createAccount and createClaimableBalance as outflows", () => {
    const tx = buildTx(OWNER, [
      Operation.createAccount({ destination: ALICE, startingBalance: "1.5" }),
      Operation.createClaimableBalance({ asset: usdc, amount: "3", claimants: [new Claimant(ALICE, Claimant.predicateUnconditional())] }),
    ]);
    const e = decode(tx);
    const balance = e.outflows[1]?.counterparty ?? "";
    expect(e.outflows).toEqual([out(XLM_SAC, "15000000", ALICE), out(USDC.sac, "30000000", balance)]);
    // The new balance is nobody's until claimed: its B… id is the counterparty.
    expect(StrKey.isValidClaimableBalance(balance)).toBe(true);
    expect(StrKey.decodeClaimableBalance(balance).subarray(1)).toEqual(xdr.decodeBytes(tx.getClaimableBalanceId(1), "hex").subarray(4));
    expect(e.ops[0]?.details).toEqual({ destination: ALICE, startingBalance: "15000000" });
    expect(e.ops[1]?.details).toMatchObject({ asset: USDC_JSON, amount: "30000000", claimants: [{ destination: ALICE }] });
    expect(e.fullyDecoded).toBe(true);
  });

  it("treats informational operations as moving nothing", () => {
    const e = decode(
      buildTx(OWNER, [
        Operation.changeTrust({ asset: usdc }),
        Operation.changeTrust({ asset: new LiquidityPoolAsset(Asset.native(), usdc, 30), limit: "10" }),
        Operation.manageData({ name: "note", value: "hi" }),
        Operation.manageData({ name: "gone", value: null }),
        Operation.bumpSequence({ bumpTo: "123" }),
        Operation.setOptions({ homeDomain: "example.com", masterWeight: 1, signer: { ed25519PublicKey: ALICE, weight: 2 } }),
        Operation.setOptions({ signer: { sha256Hash: new Uint8Array(32).fill(1), weight: 1 } }),
        Operation.extendFootprintTtl({ extendTo: 1000 }),
        Operation.restoreFootprint({}),
      ]),
    );
    expect(e.outflows).toEqual([]);
    expect(e.inflows).toEqual([]);
    expect(e.fullyDecoded).toBe(true);
    expect(e.ops.map((o) => o.type)).toEqual(["changeTrust", "changeTrust", "manageData", "manageData", "bumpSequence", "setOptions", "setOptions", "extendFootprintTtl", "restoreFootprint"]);
    expect(e.ops[0]?.details).toEqual({ asset: USDC_JSON, limit: "9223372036854775807" });
    expect(e.ops[1]?.details).toEqual({ asset: { liquidityPool: { assetA: XLM_JSON, assetB: USDC_JSON, fee: 30 } }, limit: "100000000" });
    expect(e.dataWrites).toEqual([
      { name: "note", value: "aGk=" },
      { name: "gone", value: null },
    ]);
    expect(e.ops[4]?.details).toEqual({ bumpTo: "123" });
    expect(e.ops[5]?.details).toEqual({ homeDomain: "example.com", masterWeight: 1, signer: { ed25519PublicKey: ALICE, weight: 2 } });
    expect(e.ops[6]?.details).toEqual({ signer: { sha256Hash: `0x${"01".repeat(32)}`, weight: 1 } });
    expect(e.ops[7]?.details).toEqual({ extendTo: 1000 });
  });

  const unbounded: [string, xdr.Operation][] = [
    ["manageSellOffer", Operation.manageSellOffer({ selling: usdc, buying: Asset.native(), amount: "1", price: "2", offerId: "0" })],
    ["manageBuyOffer", Operation.manageBuyOffer({ selling: usdc, buying: Asset.native(), buyAmount: "1", price: "2" })],
    ["createPassiveSellOffer", Operation.createPassiveSellOffer({ selling: usdc, buying: Asset.native(), amount: "1", price: "2" })],
    ["liquidityPoolDeposit", Operation.liquidityPoolDeposit({ liquidityPoolId: POOL_ID, maxAmountA: "1", maxAmountB: "1", minPrice: "1", maxPrice: "2" })],
    ["liquidityPoolWithdraw", Operation.liquidityPoolWithdraw({ liquidityPoolId: POOL_ID, amount: "1", minAmountA: "0", minAmountB: "0" })],
    ["claimClaimableBalance", Operation.claimClaimableBalance({ balanceId: BALANCE_ID })],
    ["clawback", Operation.clawback({ asset: usdc, amount: "1", from: ALICE })],
    ["clawbackClaimableBalance", Operation.clawbackClaimableBalance({ balanceId: BALANCE_ID })],
    ["allowTrust", Operation.allowTrust({ trustor: ALICE, assetCode: "USDC", authorize: 1 })],
    ["setTrustLineFlags", Operation.setTrustLineFlags({ trustor: ALICE, asset: usdc, flags: { authorized: true } })],
    ["beginSponsoringFutureReserves", Operation.beginSponsoringFutureReserves({ sponsoredId: ALICE })],
    ["endSponsoringFutureReserves", Operation.endSponsoringFutureReserves({})],
    ["revokeSponsorship", Operation.revokeAccountSponsorship({ account: ALICE })],
    ["revokeSponsorship", Operation.revokeTrustlineSponsorship({ account: ALICE, asset: usdc })],
    ["revokeSponsorship", Operation.revokeOfferSponsorship({ seller: ALICE, offerId: "7" })],
    ["revokeSponsorship", Operation.revokeDataSponsorship({ account: ALICE, name: "k" })],
    ["revokeSponsorship", Operation.revokeClaimableBalanceSponsorship({ balanceId: BALANCE_ID })],
    ["revokeSponsorship", Operation.revokeLiquidityPoolSponsorship({ liquidityPoolId: POOL_ID })],
    ["revokeSponsorship", Operation.revokeSignerSponsorship({ account: ALICE, signer: { preAuthTx: "ef".repeat(32) } })],
    ["accountMerge", Operation.accountMerge({ destination: ALICE })],
    ["inflation", Operation.inflation({})],
  ];

  it.each(unbounded)("marks %s as not fully decoded", (type, op) => {
    const e = decode(buildTx(OWNER, [op]));
    expect(e.ops[0]?.type).toBe(type);
    expect(e.fullyDecoded).toBe(false);
    expect(e.notes.some((n) => n.startsWith(`op 0 (${type}):`))).toBe(true);
    expect(e.outflows).toEqual([]);
  });

  it("keeps sponsorship and clawback details readable", () => {
    const e = decode(buildTx(OWNER, unbounded.map(([, op]) => op)));
    const details = (type: string) => e.ops.filter((o) => o.type === type).map((o) => o.details);
    expect(details("clawback")).toEqual([{ asset: USDC_JSON, amount: "10000000", from: ALICE }]);
    expect(details("revokeSponsorship")).toEqual([
      { target: "account", account: ALICE },
      { target: "trustline", account: ALICE, asset: USDC_JSON },
      { target: "offer", seller: ALICE, offerId: "7" },
      { target: "data", account: ALICE, name: "k" },
      { target: "claimableBalance", balanceId: BALANCE_ID },
      { target: "liquidityPool", liquidityPoolId: POOL_ID },
      { target: "signer", account: ALICE, signer: { preAuthTx: `0x${"ef".repeat(32)}` } },
    ]);
  });

  it("unwraps fee bumps: inner source, outer fee source and fee", () => {
    const inner = buildTx(OWNER, [Operation.payment({ destination: ALICE, asset: Asset.native(), amount: "1" })], { timeBounds: [10, 20] });
    const bump = TransactionBuilder.buildFeeBumpTransaction(BOB, "500", inner, NETWORK_PASSPHRASE);
    const e = decode(bump.toXdr());
    expect(e.source).toBe(OWNER);
    expect(e.feeSource).toBe(BOB);
    expect(e.declaredFee).toBe(bump.fee);
    expect(e.declaredFee).not.toBe(inner.fee);
    expect(e.timeBounds).toEqual({ minTime: 10, maxTime: 20 });
    expect(e.outflows).toEqual([out(XLM_SAC, "10000000", ALICE)]);
    expect(e.fullyDecoded).toBe(true);
    expect(e.notes).toEqual([`fee bump: ${BOB} pays up to ${bump.fee} stroops (the inner transaction declares 100)`]);
    expect(e.innerFee).toBe("100");
  });

  it("exposes the inner transaction's own fee: signed by the owner, it can be submitted without the bump", () => {
    const inner = buildTx(OWNER, [Operation.payment({ destination: ALICE, asset: Asset.native(), amount: "0.0000001" })], { fee: "4000000000" });
    // A hand-made envelope: the outer fee is far below what the inner transaction lets the network charge its source.
    const wire = TransactionBuilder.buildFeeBumpTransaction(BOB, "4000000000", inner, NETWORK_PASSPHRASE).toEnvelope().toXdrObject();
    if (wire.type !== 5) throw new Error("expected a fee bump envelope");
    wire.feeBump.tx.fee = 200n;
    const e = decode(xdr.TransactionEnvelope.fromXdrObject(wire).toXDR("base64"));
    expect(e).toMatchObject({ source: OWNER, feeSource: BOB, declaredFee: "200", innerFee: "4000000000" });
    // Not a fee bump: no inner fee, and the stored shape is unchanged.
    expect("innerFee" in decode(inner)).toBe(false);
  });

  it("resolves muxed sources and destinations to their G… base", () => {
    const source = new MuxedAccount(new Account(OWNER, "100"), "42");
    const e = decode(
      buildTx(source, [
        Operation.payment({ destination: muxed(ALICE, "7"), asset: Asset.native(), amount: "1" }),
        Operation.payment({ source: muxed(BOB, "9"), destination: muxed(OWNER, "3"), asset: Asset.native(), amount: "2" }),
      ]),
    );
    expect(e.source).toBe(OWNER);
    expect(e.feeSource).toBe(OWNER);
    expect(e.ops[0]?.details["destination"]).toBe(ALICE);
    expect(e.ops[1]?.source).toBe(BOB);
    expect(e.outflows).toEqual([out(XLM_SAC, "10000000", ALICE)]);
    expect(e.inflows).toEqual([out(XLM_SAC, "20000000", BOB)]);
  });

  it("does not count an operation another account pays from", () => {
    const e = decode(buildTx(OWNER, [Operation.payment({ source: ALICE, destination: BOB, asset: usdc, amount: "1" })]));
    expect(e.ops[0]?.source).toBe(ALICE);
    expect(e.outflows).toEqual([]);
    expect(e.inflows).toEqual([]);
    expect(e.fullyDecoded).toBe(true);
  });

  it("decodes for whichever owner it is given", () => {
    const e = decode(buildTx(ALICE, [Operation.payment({ destination: OWNER, asset: usdc, amount: "1" })]));
    expect(e.source).toBe(ALICE);
    expect(e.inflows).toEqual([out(USDC.sac, "10000000", ALICE)]);
    expect(decode(buildTx(ALICE, [Operation.payment({ destination: OWNER, asset: usdc, amount: "1" })]), null, ALICE).outflows).toEqual([out(USDC.sac, "10000000", OWNER)]);
  });

  it("reports time bounds as numbers (maxTime 0 = unbounded)", () => {
    const pay = Operation.payment({ destination: ALICE, asset: Asset.native(), amount: "1" });
    expect(decode(buildTx(OWNER, [pay], { timeBounds: [1700000000, 1700000300] })).timeBounds).toEqual({ minTime: 1700000000, maxTime: 1700000300 });
    expect(decode(buildTx(OWNER, [pay])).timeBounds).toEqual({ minTime: 0, maxTime: 0 });
  });

  it("ignores a simulation given for a classic transaction", () => {
    const e = decode(buildTx(OWNER, [Operation.payment({ destination: ALICE, asset: Asset.native(), amount: "1" })]), simulation());
    expect(e.simulated).toBe(false);
    expect(e.fullyDecoded).toBe(true);
    expect(e.notes).toEqual(["the simulation was ignored: the transaction has no invokeHostFunction operation"]);
  });

  it("flags a Soroban operation bundled with others", () => {
    const e = decode(
      buildTx(OWNER, [Operation.payment({ destination: ALICE, asset: Asset.native(), amount: "1" }), invoke(XLM_SAC, "transfer", [])]),
      simulation(),
    );
    expect(e.soroban).toBe(true);
    expect(e.fullyDecoded).toBe(false);
    expect(e.notes).toContain("a Soroban transaction must contain exactly one operation");
  });

  it("rejects malformed input", () => {
    const valid = buildTx(OWNER, [Operation.payment({ destination: ALICE, asset: Asset.native(), amount: "1" })]).toXdr();
    expect(() => decodeTransaction("not xdr", { owner: OWNER, registry })).toThrow(expect.objectContaining({ code: "invalid_xdr" }));
    expect(() => decodeTransaction(valid, { owner: muxed(OWNER, "1"), registry })).toThrow(PeraError);
    expect(() => decodeTransaction(valid, { owner: "GABC", registry })).toThrow(expect.objectContaining({ code: "invalid_owner" }));
  });
});
