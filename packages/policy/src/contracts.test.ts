import { describe, expect, it } from "vitest";
import { EVM, OTHER_CONTRACT, OWNER, SOROSWAP_AGGREGATOR, SOROSWAP_ROUTER, SOROSWAP_TOKEN, STRANGER, TMM, USDC_SAC, XLM, ZERO32, bytes32Of, call, registry } from "../testing/fixtures";
import { SOROSWAP_UNKNOWN, cctpBurn, evmAddressFromBytes32, isCctpBurnCall, soroswapRecipient } from "./contracts";
import { defaultRegistry } from "./registry";

const deadline = "1797156000";
// Aggregator v3 `routes`: Vec<{amount_in, hops: Vec<Soroswap({pair, token_in, token_out}) | …>}>.
const routes = [{ amount_in: "50000000", hops: [["Soroswap", { pair: OTHER_CONTRACT, token_in: XLM, token_out: SOROSWAP_TOKEN }]] }];

describe("soroswapRecipient", () => {
  it.each([
    ["swap_exact_tokens_for_tokens", ["50000000", "1", [XLM, SOROSWAP_TOKEN], STRANGER, deadline]],
    ["swap_tokens_for_exact_tokens", ["1", "50000000", [XLM, SOROSWAP_TOKEN], STRANGER, deadline]],
  ])("reads `to` (args[3]) of router %s", (fn, args) => {
    expect(soroswapRecipient(call(SOROSWAP_ROUTER, fn, args), registry)).toBe(STRANGER);
  });

  it.each([
    ["swap_exact_in", [OWNER, XLM, "50000000", SOROSWAP_TOKEN, "1", routes, null]],
    ["swap_exact_out", [OWNER, XLM, "50000000", SOROSWAP_TOKEN, "1", routes, null]],
  ])("reads `user` (args[0]) of aggregator %s", (fn, args) => {
    expect(soroswapRecipient(call(SOROSWAP_AGGREGATOR, fn, args), registry)).toBe(OWNER);
  });

  it("reads a stranger as the aggregator recipient", () => {
    expect(soroswapRecipient(call(SOROSWAP_AGGREGATOR, "swap_exact_in", [STRANGER, XLM, "1", SOROSWAP_TOKEN, "1", routes, null]), registry)).toBe(STRANGER);
  });

  it("does not accept the retired aggregator v1 entrypoints", () => {
    const v1 = [XLM, SOROSWAP_TOKEN, "50000000", "1", routes, OWNER, deadline];
    expect(soroswapRecipient(call(SOROSWAP_AGGREGATOR, "swap_exact_tokens_for_tokens", v1), registry)).toBe(SOROSWAP_UNKNOWN);
  });

  it("returns unknown for other functions on the router or aggregator", () => {
    const addLiquidity = [XLM, SOROSWAP_TOKEN, "1", "1", "0", "0", STRANGER, deadline];
    expect(soroswapRecipient(call(SOROSWAP_ROUTER, "add_liquidity", addLiquidity), registry)).toBe(SOROSWAP_UNKNOWN);
    expect(soroswapRecipient(call(SOROSWAP_AGGREGATOR, "set_admin", [STRANGER]), registry)).toBe(SOROSWAP_UNKNOWN);
    expect(soroswapRecipient(call(SOROSWAP_ROUTER, "constructor", []), registry)).toBe(SOROSWAP_UNKNOWN);
  });

  it("returns unknown when the argument list does not have the expected shape", () => {
    expect(soroswapRecipient(call(SOROSWAP_ROUTER, "swap_exact_tokens_for_tokens", ["1", "0", [XLM], STRANGER]), registry)).toBe(SOROSWAP_UNKNOWN);
    expect(soroswapRecipient(call(SOROSWAP_ROUTER, "swap_exact_tokens_for_tokens", ["1", "0", [XLM], { address: STRANGER }, deadline]), registry)).toBe(SOROSWAP_UNKNOWN);
    // Six arguments where the aggregator takes seven.
    expect(soroswapRecipient(call(SOROSWAP_AGGREGATOR, "swap_exact_in", [OWNER, XLM, "1", SOROSWAP_TOKEN, "1", routes]), registry)).toBe(SOROSWAP_UNKNOWN);
  });

  it("returns null for calls to other contracts", () => {
    expect(soroswapRecipient(call(OTHER_CONTRACT, "swap_exact_tokens_for_tokens", ["1", "0", [XLM], STRANGER, deadline]), registry)).toBeNull();
    const noSoroswap = defaultRegistry();
    expect(soroswapRecipient(call(SOROSWAP_ROUTER, "swap_exact_tokens_for_tokens", ["1", "0", [XLM], STRANGER, deadline]), noSoroswap)).toBeNull();
  });

  it("returns unknown when one id is configured as both router and aggregator", () => {
    const same = defaultRegistry({ soroswapRouter: SOROSWAP_ROUTER, soroswapAggregator: SOROSWAP_ROUTER });
    expect(soroswapRecipient(call(SOROSWAP_ROUTER, "swap_exact_tokens_for_tokens", ["1", "0", [XLM], STRANGER, deadline]), same)).toBe(SOROSWAP_UNKNOWN);
  });
});

describe("cctpBurn", () => {
  const args = [OWNER, "5000000", 6, bytes32Of(EVM).toUpperCase().replace("0X", "0x"), USDC_SAC, ZERO32, "0", 2000];

  it("decodes deposit_for_burn(caller, amount, destination_domain, mint_recipient, burn_token, destination_caller, max_fee, min_finality_threshold)", () => {
    expect(cctpBurn(call(TMM, "deposit_for_burn", args), registry)).toEqual({
      fn: "deposit_for_burn",
      caller: OWNER,
      amount: "5000000",
      destinationDomain: 6,
      mintRecipient: bytes32Of(EVM),
      burnToken: USDC_SAC,
      destinationCaller: ZERO32,
      maxFee: "0",
      minFinalityThreshold: 2000,
      hookData: null,
    });
  });

  it("decodes deposit_for_burn_with_hook and its hook data", () => {
    expect(cctpBurn(call(TMM, "deposit_for_burn_with_hook", [...args, "0xDEADbeef"]), registry)).toMatchObject({ fn: "deposit_for_burn_with_hook", hookData: "0xdeadbeef" });
  });

  it("accepts u32 values as digit strings and small i128 values as numbers", () => {
    const loose = [OWNER, 5000000, "6", bytes32Of(EVM), USDC_SAC, ZERO32, 0, "2000"];
    expect(cctpBurn(call(TMM, "deposit_for_burn", loose), registry)).toMatchObject({ amount: "5000000", destinationDomain: 6, maxFee: "0", minFinalityThreshold: 2000 });
  });

  it.each<[string, unknown[]]>([
    ["a missing argument", args.slice(0, 7)],
    ["a 20-byte mint recipient", [OWNER, "5000000", 6, EVM, USDC_SAC, ZERO32, "0", 2000]],
    ["a negative amount", [OWNER, "-5", 6, bytes32Of(EVM), USDC_SAC, ZERO32, "0", 2000]],
    ["a fractional amount", [OWNER, "0.5", 6, bytes32Of(EVM), USDC_SAC, ZERO32, "0", 2000]],
    ["a domain above u32", [OWNER, "5", 2 ** 32, bytes32Of(EVM), USDC_SAC, ZERO32, "0", 2000]],
    ["a non-address caller", [null, "5", 6, bytes32Of(EVM), USDC_SAC, ZERO32, "0", 2000]],
    ["hook data that is not hex", [...args, "zz"]],
  ])("returns null for %s", (_name, a) => {
    const fn = a.length === 9 ? "deposit_for_burn_with_hook" : "deposit_for_burn";
    const c = call(TMM, fn, a as never);
    expect(cctpBurn(c, registry)).toBeNull();
    // Still recognised as a burn, so the fixed rule can deny it.
    expect(isCctpBurnCall(c, registry)).toBe(true);
  });

  it("ignores other contracts and other TokenMessengerMinter functions", () => {
    expect(cctpBurn(call(OTHER_CONTRACT, "deposit_for_burn", args), registry)).toBeNull();
    expect(isCctpBurnCall(call(OTHER_CONTRACT, "deposit_for_burn", args), registry)).toBe(false);
    expect(isCctpBurnCall(call(TMM, "handle_recv_finalized_message", []), registry)).toBe(false);
    expect(isCctpBurnCall(call(TMM, "__proto__", []), registry)).toBe(false);
  });
});

describe("evmAddressFromBytes32", () => {
  it("returns the lower-case address from a left-padded bytes32", () => {
    expect(evmAddressFromBytes32(bytes32Of(EVM))).toBe(EVM);
    expect(evmAddressFromBytes32(`0x${"0".repeat(24)}${"AB".repeat(20)}`)).toBe(EVM);
    expect(evmAddressFromBytes32(`${"0".repeat(24)}${"ab".repeat(20)}`)).toBe(EVM);
  });

  it.each([
    ["non-zero padding", `0x${"0".repeat(23)}1${"ab".repeat(20)}`],
    ["a 20-byte value", EVM],
    ["33 bytes", `0x${"00".repeat(33)}`],
    ["non-hex characters", `0x${"0".repeat(24)}${"zz".repeat(20)}`],
    ["an empty string", ""],
  ])("returns null for %s", (_name, hex) => {
    expect(evmAddressFromBytes32(hex)).toBeNull();
  });
});
