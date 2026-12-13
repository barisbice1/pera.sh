import { Address, Keypair, contract, scValToNative, xdr, type Transaction } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { XLM_SAC } from "@pera/core/constants";
import { isPeraError, type PeraError } from "@pera/core/errors";
import { toBase64 } from "./encoding";
import { buildContractCallTx, contractArgsFromJson } from "./contract-call";
import { parseTxEnvelope } from "./sign";

const T = xdr.ScSpecTypeDef;
const fn = (name: string, inputs: [string, xdr.ScSpecTypeDef][], outputs: xdr.ScSpecTypeDef[] = []) =>
  xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({
      doc: "",
      name,
      inputs: inputs.map(([n, t]) => new xdr.ScSpecFunctionInputV0({ doc: "", name: n, type: t })),
      outputs,
    }),
  );

// A small hand-written spec standing in for one fetched from chain.
const spec = new contract.Spec([
  fn("ping", [["note", T.scSpecTypeString()]], [T.scSpecTypeString()]),
  fn("tip", [
    ["from", T.scSpecTypeAddress()],
    ["amount", T.scSpecTypeI128()],
  ]),
  fn("maybe", [["x", T.scSpecTypeOption(new xdr.ScSpecTypeOption({ valueType: T.scSpecTypeU32() }))]]),
  fn("nothing", []),
  fn("list", [["xs", T.scSpecTypeVec(new xdr.ScSpecTypeVec({ elementType: T.scSpecTypeI128() }))]]),
  fn("hash", [["h", T.scSpecTypeBytesN(new xdr.ScSpecTypeBytesN({ n: 32 }))]]),
]);

const source = Keypair.random().publicKey();
const NOW = 1_800_000_000;

function peraError(fnToRun: () => unknown): PeraError {
  try {
    fnToRun();
  } catch (e) {
    if (isPeraError(e)) return e;
    throw e;
  }
  throw new Error("expected a PeraError");
}

describe("contractArgsFromJson", () => {
  it("converts named JSON arguments in spec order", () => {
    const vals = contractArgsFromJson(spec, "tip", { amount: "123456789012345678901234567890", from: source });
    expect(vals.map(scValToNative)).toEqual([source, 123456789012345678901234567890n]);
    expect(contractArgsFromJson(spec, "tip", { from: source, amount: 5 }).map(scValToNative)).toEqual([source, 5n]);
    expect(contractArgsFromJson(spec, "ping", { note: "hi" }).map(scValToNative)).toEqual(["hi"]);
    expect(contractArgsFromJson(spec, "maybe", { x: null })[0]!.type).toBe("scvVoid");
    expect(contractArgsFromJson(spec, "list", { xs: ["1", 2] }).map(scValToNative)).toEqual([[1n, 2n]]);
    expect(contractArgsFromJson(spec, "nothing", undefined)).toEqual([]);
    expect(contractArgsFromJson(spec, "nothing", {})).toEqual([]);
    expect(contractArgsFromJson(spec, "hash", { h: toBase64(new Uint8Array(32).fill(1)) })[0]!.type).toBe("scvBytes");
  });

  it("names an unknown function", () => {
    const e = peraError(() => contractArgsFromJson(spec, "steal", {}));
    expect(e.code).toBe("contract_fn_unknown");
    expect(e.details).toEqual({ fn: "steal" });
  });

  it("names missing and unexpected arguments", () => {
    const missing = peraError(() => contractArgsFromJson(spec, "tip", { from: source }));
    expect(missing.code).toBe("contract_args_missing");
    expect(missing.details).toMatchObject({ fn: "tip", missing: ["amount"], expected: ["from", "amount"] });
    const extra = peraError(() => contractArgsFromJson(spec, "tip", { from: source, amount: "1", to: source }));
    expect(extra.code).toBe("contract_args_unexpected");
    expect(extra.details).toMatchObject({ unexpected: ["to"] });
  });

  it("names the argument that does not match its type", () => {
    const badAddress = peraError(() => contractArgsFromJson(spec, "tip", { from: "not-an-address", amount: "1" }));
    expect(badAddress.code).toBe("contract_args_invalid");
    expect(badAddress.details).toEqual({ fn: "tip", arg: "from" });
    const badInt = peraError(() => contractArgsFromJson(spec, "tip", { from: source, amount: "1.5" }));
    expect(badInt.details).toEqual({ fn: "tip", arg: "amount" });
    const negU32 = peraError(() => contractArgsFromJson(spec, "maybe", { x: -1 }));
    expect(negU32.details).toEqual({ fn: "maybe", arg: "x" });
  });

  it("refuses numbers that lost precision and fractions", () => {
    for (const amount of [2 ** 60, 1.5, Number.NaN]) {
      const e = peraError(() => contractArgsFromJson(spec, "tip", { from: source, amount }));
      expect(e.code).toBe("contract_args_invalid");
      expect(e.message).toMatch(/base-10 strings/);
    }
    expect(peraError(() => contractArgsFromJson(spec, "list", { xs: ["1", 2 ** 54] })).message).toMatch(/^xs\[1\]/);
  });

  it("checks byte strings strictly", () => {
    expect(peraError(() => contractArgsFromJson(spec, "hash", { h: "AAAA" })).message).toMatch(/exactly 32 bytes/);
    expect(peraError(() => contractArgsFromJson(spec, "hash", { h: "not base64!" })).details).toEqual({ fn: "hash", arg: "h" });
  });

  it("wants an object keyed by parameter name", () => {
    for (const bad of [["a"], "x", 5, new Map()]) {
      expect(peraError(() => contractArgsFromJson(spec, "ping", bad)).code).toBe("contract_args_invalid");
    }
  });
});

describe("buildContractCallTx", () => {
  const args = [new Address(source).toScVal(), xdr.ScVal.scvU32(7)];

  function decode(tx: Transaction) {
    const parsed = parseTxEnvelope(tx.toXdr()) as Transaction;
    const op = parsed.operations[0];
    if (!op || op.type !== "invokeHostFunction") throw new Error("expected invokeHostFunction");
    const call = op.func;
    if (call.type !== "hostFunctionTypeInvokeContract") throw new Error("expected invokeContract");
    return { parsed, call: call.invokeContract };
  }

  it("builds one unsigned invokeHostFunction with timebounds and no memo", () => {
    const tx = buildContractCallTx({ source, sequence: "41", contract: XLM_SAC, fn: "transfer", args, nowSec: NOW });
    const { parsed, call } = decode(tx);
    expect(parsed.source).toBe(source);
    expect(parsed.sequence).toBe("42");
    expect(parsed.fee).toBe("100");
    expect(parsed.memo.type).toBe("none");
    expect(parsed.signatures).toHaveLength(0);
    expect(parsed.timeBounds).toEqual({ minTime: "0", maxTime: String(NOW + 300) });
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(XLM_SAC);
    expect(call.functionName.toString()).toBe("transfer");
    expect(call.args.map((a) => a.toXdr("base64"))).toEqual(args.map((a) => a.toXdr("base64")));
  });

  it("honours fee and timeoutSec", () => {
    const tx = buildContractCallTx({ source, sequence: "41", contract: XLM_SAC, fn: "balance", args: [], fee: "250", timeoutSec: 30, nowSec: NOW });
    expect(tx.fee).toBe("250");
    expect(tx.timeBounds).toEqual({ minTime: "0", maxTime: String(NOW + 30) });
  });

  it("validates its inputs", () => {
    const base = { source, sequence: "41", contract: XLM_SAC, fn: "transfer", args };
    expect(peraError(() => buildContractCallTx({ ...base, contract: source })).code).toBe("invalid_contract");
    expect(peraError(() => buildContractCallTx({ ...base, source: XLM_SAC })).code).toBe("invalid_address");
    expect(peraError(() => buildContractCallTx({ ...base, fn: "no-dashes" })).code).toBe("invalid_function");
    expect(peraError(() => buildContractCallTx({ ...base, fn: "x".repeat(33) })).code).toBe("invalid_function");
    expect(peraError(() => buildContractCallTx({ ...base, timeoutSec: 301 })).code).toBe("invalid_timeout");
    expect(peraError(() => buildContractCallTx({ ...base, timeoutSec: 0 })).code).toBe("invalid_timeout");
    expect(peraError(() => buildContractCallTx({ ...base, fee: "0" })).code).toBe("invalid_fee");
    expect(peraError(() => buildContractCallTx({ ...base, fee: "4294967296" })).code).toBe("invalid_fee");
    expect(peraError(() => buildContractCallTx({ ...base, sequence: "x" })).code).toBe("invalid_sequence");
  });
});
