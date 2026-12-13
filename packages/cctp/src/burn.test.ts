import { CCTP, USDC } from "@pera/core/constants";
import { Address, FeeBumpTransaction, Networks, scValToNative, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { approveTx, burnTx } from "../fixtures/load";
import { approveCall, DEPOSIT_FOR_BURN_ARGS, depositForBurnCall, planBurn, readDepositForBurn } from "./burn";
import { evmAddressToBytes32Hex } from "./bytes32";
import { ZERO_BYTES32 } from "./constants";

// Source account and mint recipient of the recorded testnet burn (fixtures/stellar-burn-af92872d.json).
const OWNER = "GBZB3VBHN2EE4GMTOKM66Y25SJABONNVF6HLKSZGKMBTZNPXKS4CVU2S";
const RECIPIENT = "0x18762f1cb5871147ab83598956f695fa5dc4d03d";

/** The invokeContract call of a recorded transaction envelope (both recorded bridges were fee-bumped by a sponsor). */
function recordedCall(envelopeXdr: string): { contract: string; fn: string; args: xdr.ScVal[] } {
  const outer = TransactionBuilder.fromXDR(envelopeXdr, Networks.TESTNET);
  const tx = outer instanceof FeeBumpTransaction ? outer.innerTransaction : outer;
  expect(tx.source).toBe(OWNER);
  const op = tx.operations[0];
  if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw new Error("expected invokeContract");
  const ic = op.func.invokeContract;
  return { contract: Address.fromScAddress(ic.contractAddress).toString(), fn: ic.functionName.toString(), args: ic.args };
}

const toNative = (args: xdr.ScVal[]): unknown[] =>
  args.map((a) => {
    const v: unknown = scValToNative(a);
    return v instanceof Uint8Array ? `0x${Buffer.from(v).toString("hex")}` : v;
  });

const xdrOf = (args: xdr.ScVal[]): string[] => args.map((a) => a.toXdr("base64"));

describe("approveCall", () => {
  it("encodes approve(from, spender, amount, expiration_ledger) on the USDC SAC", () => {
    const spec = approveCall({ owner: OWNER, amount: 3_000_000n, expirationLedger: 6_200_640 });
    expect(spec.contract).toBe(USDC.sac);
    expect(spec.fn).toBe("approve");
    expect(toNative(spec.args)).toEqual([OWNER, CCTP.tokenMessengerMinter, 3_000_000n, 6_200_640]);
    expect(spec.args.map((a) => a.type)).toEqual(["scvAddress", "scvAddress", "scvI128", "scvU32"]);
  });

  it("is byte-identical to the approve of a real testnet bridge", () => {
    const real = recordedCall(approveTx().envelope_xdr);
    const spec = approveCall({ owner: OWNER, amount: 3_000_000n, expirationLedger: 6_200_640 });
    expect({ contract: spec.contract, fn: spec.fn }).toEqual({ contract: real.contract, fn: real.fn });
    expect(xdrOf(spec.args)).toEqual(xdrOf(real.args));
  });

  it("rejects bad input", () => {
    expect(() => approveCall({ owner: CCTP.tokenMessengerMinter, amount: 10n, expirationLedger: 1 })).toThrow(expect.objectContaining({ code: "invalid_owner" }));
    expect(() => approveCall({ owner: OWNER, amount: 15n, expirationLedger: 1 })).toThrow(expect.objectContaining({ code: "bridge_amount_not_normalised" }));
    for (const expirationLedger of [0, -1, 1.5, 2 ** 32]) {
      expect(() => approveCall({ owner: OWNER, amount: 10n, expirationLedger })).toThrow(expect.objectContaining({ code: "invalid_expiration_ledger" }));
    }
  });
});

describe("depositForBurnCall", () => {
  it("encodes the arguments in the TokenMessengerMinter's order", () => {
    const spec = depositForBurnCall({ owner: OWNER, amount: 3_000_000n, mintRecipient: RECIPIENT, maxFee: 1_000n });
    expect(spec.contract).toBe(CCTP.tokenMessengerMinter);
    expect(spec.fn).toBe("deposit_for_burn");
    expect(spec.args).toHaveLength(DEPOSIT_FOR_BURN_ARGS.length);
    expect(toNative(spec.args)).toEqual([OWNER, 3_000_000n, 6, evmAddressToBytes32Hex(RECIPIENT), USDC.sac, ZERO_BYTES32, 1_000n, 2000]);
    expect(spec.args.map((a) => a.type)).toEqual(["scvAddress", "scvI128", "scvU32", "scvBytes", "scvAddress", "scvBytes", "scvI128", "scvU32"]);
  });

  it("is byte-identical to the deposit_for_burn of a real testnet bridge", () => {
    const real = recordedCall(burnTx().envelope_xdr);
    const spec = depositForBurnCall({ owner: OWNER, amount: 3_000_000n, mintRecipient: RECIPIENT, maxFee: 0n });
    expect({ contract: spec.contract, fn: spec.fn }).toEqual({ contract: real.contract, fn: real.fn });
    expect(xdrOf(spec.args)).toEqual(xdrOf(real.args));
  });

  it("takes an optional destination caller and the fast finality threshold", () => {
    const caller = evmAddressToBytes32Hex("0xe737e5cebeeba77efe34d4aa090756590b1ce275");
    const spec = depositForBurnCall({ owner: OWNER, amount: 100n, mintRecipient: RECIPIENT, maxFee: 0n, destinationCaller: caller, minFinalityThreshold: 1000 });
    const native = toNative(spec.args);
    expect(native[5]).toBe(caller);
    expect(native[7]).toBe(1000);
  });

  it("rejects amounts, fees and recipients the contract would mangle or refuse", () => {
    const base = { owner: OWNER, amount: 100n, mintRecipient: RECIPIENT, maxFee: 0n };
    expect(() => depositForBurnCall({ ...base, amount: 105n })).toThrow(expect.objectContaining({ code: "bridge_amount_not_normalised" }));
    expect(() => depositForBurnCall({ ...base, amount: 0n })).toThrow(expect.objectContaining({ code: "bridge_amount_not_normalised" }));
    for (const maxFee of [5n, -10n, 100n, 110n]) {
      expect(() => depositForBurnCall({ ...base, maxFee })).toThrow(expect.objectContaining({ code: "invalid_max_fee" }));
    }
    expect(() => depositForBurnCall({ ...base, mintRecipient: `0x${"00".repeat(20)}` })).toThrow(expect.objectContaining({ code: "invalid_evm_address" }));
    expect(() => depositForBurnCall({ ...base, mintRecipient: "0x18762F1CB5871147ab83598956f695fa5DC4d03D" })).toThrow(
      expect.objectContaining({ code: "invalid_evm_address" }),
    );
    expect(() => depositForBurnCall({ ...base, destinationCaller: "0x1234" })).toThrow(expect.objectContaining({ code: "invalid_bytes32" }));
    expect(() => depositForBurnCall({ ...base, minFinalityThreshold: 1500 })).toThrow(expect.objectContaining({ code: "invalid_finality_threshold" }));
    expect(() => depositForBurnCall({ ...base, owner: "GABC" })).toThrow(expect.objectContaining({ code: "invalid_owner" }));
  });
});

describe("planBurn", () => {
  it("normalises the amount and prices the fee", () => {
    expect(planBurn({ amount: 3_000_005n, minimumFeeBps: 0, mintRecipient: "0x18762F1CB5871147ab83598956f695fa5Dc4d03D" })).toEqual({
      amount: 3_000_000n,
      dust: 5n,
      maxFee: 0n,
      minimumFeeBps: 0,
      mintRecipient: RECIPIENT,
      destinationDomain: 6,
      minFinalityThreshold: 2000,
    });
    expect(planBurn({ amount: 12_345_678n, minimumFeeBps: 1.3, mintRecipient: RECIPIENT }).maxFee).toBe(1_610n);
  });

  it("refuses a burn the fee would swallow", () => {
    expect(() => planBurn({ amount: 10n, minimumFeeBps: 1, mintRecipient: RECIPIENT })).toThrow(expect.objectContaining({ code: "bridge_fee_too_high" }));
  });

  it("feeds depositForBurnCall without further adjustment", () => {
    const plan = planBurn({ amount: 12_345_678n, minimumFeeBps: 1.3, mintRecipient: RECIPIENT });
    expect(() => depositForBurnCall({ owner: OWNER, amount: plan.amount, mintRecipient: plan.mintRecipient, maxFee: plan.maxFee })).not.toThrow();
    expect(() => approveCall({ owner: OWNER, amount: plan.amount, expirationLedger: 100 })).not.toThrow();
  });
});

describe("readDepositForBurn", () => {
  /** The JSON-safe form @pera/stellar's decoder produces (DecodedCall.args). */
  const asDecodedCall = (spec: { contract: string; fn: string; args: xdr.ScVal[] }) => ({
    contract: spec.contract,
    fn: spec.fn,
    args: toNative(spec.args).map((v) => (typeof v === "bigint" ? v.toString() : v)),
  });

  it("reads back the burn a call spec describes", () => {
    const call = asDecodedCall(depositForBurnCall({ owner: OWNER, amount: 3_000_000n, mintRecipient: RECIPIENT, maxFee: 1_000n }));
    expect(readDepositForBurn(call)).toEqual({
      caller: OWNER,
      amount: 3_000_000n,
      destinationDomain: 6,
      mintRecipient: evmAddressToBytes32Hex(RECIPIENT),
      burnToken: USDC.sac,
      destinationCaller: ZERO_BYTES32,
      maxFee: 1_000n,
      minFinalityThreshold: 2000,
    });
  });

  it("ignores other calls and rejects malformed burns", () => {
    const call = asDecodedCall(depositForBurnCall({ owner: OWNER, amount: 100n, mintRecipient: RECIPIENT, maxFee: 0n }));
    expect(readDepositForBurn({ ...call, fn: "deposit_for_burn_with_hook" })).toBeNull();
    expect(readDepositForBurn({ ...call, contract: USDC.sac })).toBeNull();
    expect(() => readDepositForBurn({ ...call, args: call.args.slice(1) })).toThrow(expect.objectContaining({ code: "cctp_call_malformed" }));
    const badRecipient = [...call.args];
    badRecipient[3] = "0x1234";
    expect(() => readDepositForBurn({ ...call, args: badRecipient })).toThrow(expect.objectContaining({ code: "cctp_call_malformed" }));
    const badAmount = [...call.args];
    badAmount[1] = { lo: 1 };
    expect(() => readDepositForBurn({ ...call, args: badAmount })).toThrow(expect.objectContaining({ code: "cctp_call_malformed" }));
  });
});
