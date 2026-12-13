import { NETWORK_PASSPHRASE } from "@pera/core";
import { Asset, Operation, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { aggregatorSwap, routerSwap } from "../fixtures/load";
import {
  AGGREGATOR,
  OTHER_CONTRACT,
  OWNER,
  PAIR,
  ROUTER,
  STRANGER,
  TOKEN_IN,
  TOKEN_OUT,
  addressVal,
  classicTx,
  contractCall,
  feeBumpOf,
  i128Val,
  invocation,
  swapArgs,
  swapTx,
} from "../testing/xdr";
import type { SoroswapContractKind } from "./soroswap-abi";
import { type SoroswapXdrResult, validateSoroswapXdr } from "./validate-soroswap";

const IDS = { owner: OWNER, routerId: ROUTER, aggregatorId: AGGREGATOR };
const KINDS: SoroswapContractKind[] = ["router", "aggregator"];

const codes = (r: SoroswapXdrResult): string[] => (r.ok ? [] : r.problems.map((p) => p.code));
const messages = (r: SoroswapXdrResult): string => (r.ok ? "" : r.problems.map((p) => p.message).join("\n"));
const hashOf = (txXdr: string): string => Buffer.from(TransactionBuilder.fromXDR(txXdr, NETWORK_PASSPHRASE).hash()).toString("hex");

describe("validateSoroswapXdr on simulated testnet swaps", () => {
  const router = routerSwap();
  const aggregator = aggregatorSwap();
  const env = { owner: router.owner, routerId: router.contract, aggregatorId: aggregator.contract };

  it("accepts the router swap_exact_tokens_for_tokens tx and hashes exactly its bytes", () => {
    const r = validateSoroswapXdr(router.xdr, env);
    expect(r).toEqual({ ok: true, kind: "router", contract: router.contract, fn: "swap_exact_tokens_for_tokens", hashHex: hashOf(router.xdr), maxTime: router.maxTime });
  });

  it("accepts the aggregator v3 swap_exact_in tx", () => {
    const r = validateSoroswapXdr(aggregator.xdr, env);
    expect(r).toMatchObject({ ok: true, kind: "aggregator", contract: aggregator.contract, fn: "swap_exact_in", hashHex: hashOf(aggregator.xdr) });
  });

  it("matches both against the quote the owner saw", () => {
    for (const f of [router, aggregator]) {
      const quote = { assetIn: f.xlm, assetOut: f.soroswapUsdc, amountIn: f.amountIn, minOut: f.minOut };
      expect(validateSoroswapXdr(f.xdr, { ...env, quote }).ok).toBe(true);
    }
  });

  it("flags a quote mismatch: higher minimum, other asset, other input", () => {
    for (const f of [router, aggregator]) {
      const quote = { assetIn: f.xlm, assetOut: f.soroswapUsdc, amountIn: f.amountIn, minOut: f.minOut };
      const higherMin = validateSoroswapXdr(f.xdr, { ...env, quote: { ...quote, minOut: String(BigInt(f.minOut) + 1n) } });
      expect(codes(higherMin)).toEqual(["quote_mismatch"]);
      expect(codes(validateSoroswapXdr(f.xdr, { ...env, quote: { ...quote, assetOut: TOKEN_OUT } }))).toEqual(["quote_mismatch"]);
      expect(codes(validateSoroswapXdr(f.xdr, { ...env, quote: { ...quote, amountIn: "9999999" } }))).toEqual(["quote_mismatch"]);
    }
  });

  it("rejects them for another owner, and when the env names other contracts", () => {
    // The authorized transfer is also from someone else then.
    expect(codes(validateSoroswapXdr(router.xdr, { ...env, owner: STRANGER }))).toEqual(["source_not_owner", "recipient_not_owner", "auth_sub_invocation"]);
    expect(codes(validateSoroswapXdr(router.xdr, { ...env, routerId: ROUTER }))).toEqual(["contract_not_allowed"]);
    expect(codes(validateSoroswapXdr(aggregator.xdr, { ...env, aggregatorId: AGGREGATOR }))).toEqual(["contract_not_allowed"]);
  });
});

describe.each(KINDS)("validateSoroswapXdr: %s call", (kind) => {
  it("accepts the authentic shape, with or without an auth entry", () => {
    expect(validateSoroswapXdr(swapTx({ kind }), IDS)).toMatchObject({ ok: true, kind });
    expect(validateSoroswapXdr(swapTx({ kind, auth: "none" }), IDS).ok).toBe(true);
    expect(validateSoroswapXdr(swapTx({ kind, opSource: OWNER }), IDS).ok).toBe(true);
  });

  it("rejects a foreign recipient", () => {
    const r = validateSoroswapXdr(swapTx({ kind, recipient: STRANGER }), IDS);
    expect(codes(r)).toEqual(["recipient_not_owner"]);
    expect(messages(r)).toContain(STRANGER);
  });

  it("rejects a contract that is neither the router nor the aggregator", () => {
    expect(codes(validateSoroswapXdr(swapTx({ kind, contract: OTHER_CONTRACT }), IDS))).toEqual(["contract_not_allowed"]);
  });

  it("rejects an extra operation", () => {
    const pay = Operation.payment({ destination: STRANGER, asset: Asset.native(), amount: "1" });
    expect(codes(validateSoroswapXdr(swapTx({ kind, extraOps: [pay] }), IDS))).toEqual(["op_count"]);
  });

  it("rejects a non-owner transaction or operation source", () => {
    expect(codes(validateSoroswapXdr(swapTx({ kind, source: STRANGER }), IDS))).toEqual(["source_not_owner"]);
    expect(codes(validateSoroswapXdr(swapTx({ kind, opSource: STRANGER }), IDS))).toEqual(["op_source_not_owner"]);
  });

  it("rejects address credentials, for a stranger or even for the owner", () => {
    const foreign = validateSoroswapXdr(swapTx({ kind, auth: "address", authAddress: STRANGER }), IDS);
    expect(codes(foreign)).toEqual(["auth_credentials"]);
    expect(messages(foreign)).toContain(STRANGER);
    for (const auth of ["address", "addressV2", "delegates"] as const) {
      expect(codes(validateSoroswapXdr(swapTx({ kind, auth }), IDS))).toEqual(["auth_credentials"]);
    }
  });

  it("rejects a second auth entry for a stranger", () => {
    const own = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: invocation(contractCall(kind === "router" ? ROUTER : AGGREGATOR, kind === "router" ? "swap_exact_tokens_for_tokens" : "swap_exact_in", swapArgs({ kind }))),
    });
    const strangerEntry = TransactionBuilder.fromXDR(swapTx({ kind, auth: "address", authAddress: STRANGER }), NETWORK_PASSPHRASE);
    const op = "operations" in strangerEntry ? strangerEntry.operations[0] : undefined;
    if (op?.type !== "invokeHostFunction" || !op.auth?.[0]) throw new Error("expected an auth entry");
    expect(codes(validateSoroswapXdr(swapTx({ kind, auth: [own, op.auth[0]] }), IDS))).toEqual(["auth_credentials"]);
  });

  it("rejects an auth root that is not the swap call", () => {
    const rootArgs = swapArgs({ kind, amountIn: 20_000_000n });
    expect(codes(validateSoroswapXdr(swapTx({ kind, rootArgs }), IDS))).toEqual(["auth_root_mismatch"]);
  });

  it("rejects sub-invocations other than the owner's token_in transfer", () => {
    const cases = [
      { pull: { to: STRANGER } },
      { pull: { from: STRANGER } },
      { pull: { token: TOKEN_OUT } },
      { extraSubInvocations: [invocation(contractCall(TOKEN_OUT, "approve", [addressVal(OWNER), addressVal(STRANGER), i128Val(1n), xdr.ScVal.scvU32(100)]))] },
    ];
    for (const c of cases) {
      expect(codes(validateSoroswapXdr(swapTx({ kind, ...c }), IDS)), JSON.stringify(Object.keys(c))).toEqual(["auth_sub_invocation"]);
    }
    // The aggregator pulls to itself, the router to a pair.
    const wrongPullee = kind === "router" ? { to: OWNER } : { to: PAIR };
    expect(codes(validateSoroswapXdr(swapTx({ kind, pull: wrongPullee }), IDS))).toEqual(["auth_sub_invocation"]);
  });

  it("rejects authorizing more token_in than the call spends", () => {
    expect(codes(validateSoroswapXdr(swapTx({ kind, pull: { amount: 10_000_001n } }), IDS))).toEqual(["auth_amount"]);
    expect(codes(validateSoroswapXdr(swapTx({ kind, pull: { amount: -1n } }), IDS))).toEqual(["auth_sub_invocation"]);
    // Two transfers that each fit but together exceed the input.
    const second = invocation(contractCall(TOKEN_IN, "transfer", [addressVal(OWNER), addressVal(kind === "router" ? PAIR : AGGREGATOR), i128Val(6_000_000n)]));
    expect(codes(validateSoroswapXdr(swapTx({ kind, pull: { amount: 6_000_000n }, extraSubInvocations: [second] }), IDS))).toEqual(["auth_amount"]);
  });

  it("rejects malformed arguments", () => {
    const args = swapArgs({ kind });
    expect(codes(validateSoroswapXdr(swapTx({ kind, args: args.slice(0, -1) }), IDS))).toEqual(["bad_args"]);
    const recipientIndex = kind === "router" ? 3 : 0;
    const notAddress = args.map((a, i) => (i === recipientIndex ? i128Val(1n) : a));
    expect(codes(validateSoroswapXdr(swapTx({ kind, args: notAddress }), IDS))).toEqual(["bad_args"]);
  });

  it("checks quote expectations against the call", () => {
    const quote = { assetIn: TOKEN_IN, assetOut: TOKEN_OUT, amountIn: "10000000", minOut: "1220231" };
    expect(validateSoroswapXdr(swapTx({ kind }), { ...IDS, quote }).ok).toBe(true);
    expect(codes(validateSoroswapXdr(swapTx({ kind, minOut: 1_220_230n }), { ...IDS, quote }))).toEqual(["quote_mismatch"]);
    expect(codes(validateSoroswapXdr(swapTx({ kind, tokenOut: OTHER_CONTRACT }), { ...IDS, quote }))).toEqual(["quote_mismatch"]);
  });

  it("rejects a fee bump", () => {
    expect(codes(validateSoroswapXdr(feeBumpOf(swapTx({ kind })), IDS))).toEqual(["fee_bump"]);
  });
});

describe("validateSoroswapXdr: functions and envelopes", () => {
  it("accepts the exact-output entrypoints but not against an exact-input quote", () => {
    // swapArgs fills the exact-input slots; for swap_tokens_for_exact_tokens the second one is amount_in_max.
    for (const [kind, fn, minOut] of [
      ["router", "swap_tokens_for_exact_tokens", 10_000_000n],
      ["aggregator", "swap_exact_out", 1_220_231n],
    ] as const) {
      const txXdr = swapTx({ kind, fn, minOut });
      expect(validateSoroswapXdr(txXdr, IDS)).toMatchObject({ ok: true, fn });
      const quote = { assetIn: TOKEN_IN, assetOut: TOKEN_OUT, amountIn: "10000000", minOut: "1" };
      expect(messages(validateSoroswapXdr(txXdr, { ...IDS, quote }))).toContain("not an exact-input swap");
    }
  });

  it("rejects other functions on the router and aggregator", () => {
    const removeLiquidity = [addressVal(TOKEN_IN), addressVal(TOKEN_OUT), i128Val(1n), i128Val(0n), i128Val(0n), addressVal(OWNER), xdr.ScVal.scvU64(1n)];
    expect(codes(validateSoroswapXdr(swapTx({ kind: "router", fn: "remove_liquidity", args: removeLiquidity }), IDS))).toEqual(["function_not_allowed"]);
    expect(codes(validateSoroswapXdr(swapTx({ kind: "aggregator", fn: "sweep", args: [addressVal(TOKEN_IN)], auth: "none" }), IDS))).toEqual(["function_not_allowed"]);
    // The older aggregator ABI is not deployed on testnet (v3 only has swap_exact_in / swap_exact_out).
    expect(codes(validateSoroswapXdr(swapTx({ kind: "aggregator", fn: "swap_exact_tokens_for_tokens" }), IDS))).toEqual(["function_not_allowed"]);
  });

  it("rejects a classic operation and other host functions", () => {
    const pay = Operation.payment({ destination: OWNER, asset: Asset.native(), amount: "1" });
    expect(codes(validateSoroswapXdr(classicTx({ ops: [pay] }), IDS))).toEqual(["op_type"]);
    const upload = Operation.uploadContractWasm({ wasm: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]) });
    expect(codes(validateSoroswapXdr(classicTx({ ops: [upload] }), IDS))).toEqual(["host_function"]);
  });

  it("rejects bytes that are not a transaction envelope", () => {
    expect(codes(validateSoroswapXdr("bm90LXhkcg==", IDS))).toEqual(["invalid_xdr"]);
    expect(codes(validateSoroswapXdr("", IDS))).toEqual(["invalid_xdr"]);
  });

  it("throws on invalid options instead of guessing", () => {
    const txXdr = swapTx({ kind: "router" });
    expect(() => validateSoroswapXdr(txXdr, { ...IDS, owner: ROUTER })).toThrow(expect.objectContaining({ code: "swap_invalid_input" }));
    expect(() => validateSoroswapXdr(txXdr, { ...IDS, routerId: OWNER })).toThrow(expect.objectContaining({ code: "swap_invalid_input" }));
    expect(() => validateSoroswapXdr(txXdr, { ...IDS, aggregatorId: ROUTER })).toThrow(expect.objectContaining({ code: "swap_invalid_input" }));
    const quote = { assetIn: TOKEN_IN, assetOut: TOKEN_OUT, amountIn: "10000000", minOut: "1.5" };
    expect(() => validateSoroswapXdr(txXdr, { ...IDS, quote })).toThrow(expect.objectContaining({ code: "swap_invalid_input" }));
  });
});
