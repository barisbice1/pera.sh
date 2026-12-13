import { describe, expect, it } from "vitest";
import { contractSpecs } from "../fixtures/load";
import { SOROSWAP_SWAP_ENTRYPOINTS, findSwapEntrypoint } from "./soroswap-abi";

// The argument table must match the specs read from the deployed testnet contracts.
describe("SOROSWAP_SWAP_ENTRYPOINTS", () => {
  const specs = contractSpecs();

  it.each(SOROSWAP_SWAP_ENTRYPOINTS.map((e) => [`${e.kind}.${e.fn}`, e] as const))("%s matches the on-chain spec", (_, e) => {
    const fn = specs.contracts[e.kind].functions.find((f) => f.name === e.fn);
    if (!fn) throw new Error(`${e.fn} is not in the ${e.kind} spec`);
    expect(fn.inputs).toHaveLength(e.argCount);
    expect(fn.inputs[e.recipient.index]).toEqual({ name: e.recipient.name, type: "Address" });
    expect(fn.inputs[e.amountIn.index]).toEqual({ name: e.amountIn.name, type: "I128" });
    expect(fn.inputs[e.amountOut.index]).toEqual({ name: e.amountOut.name, type: "I128" });
    if (e.tokens.from === "path") {
      expect(fn.inputs[e.tokens.index]).toEqual({ name: "path", type: "Vec<Address>" });
    } else {
      expect(fn.inputs[e.tokens.tokenIn]).toEqual({ name: "token_in", type: "Address" });
      expect(fn.inputs[e.tokens.tokenOut]).toEqual({ name: "token_out", type: "Address" });
    }
  });

  it("covers every swap function the deployed contracts expose", () => {
    for (const kind of ["router", "aggregator"] as const) {
      const deployed = specs.contracts[kind].functions.map((f) => f.name).filter((n) => n.startsWith("swap"));
      expect(deployed.sort()).toEqual(SOROSWAP_SWAP_ENTRYPOINTS.filter((e) => e.kind === kind).map((e) => e.fn).sort());
    }
  });

  it("knows nothing of the pre-v3 aggregator ABI", () => {
    expect(findSwapEntrypoint("aggregator", "swap_exact_tokens_for_tokens")).toBeUndefined();
    expect(findSwapEntrypoint("router", "swap_exact_in")).toBeUndefined();
  });
});
