/**
 * The Soroswap swap entrypoints pera accepts and where each one keeps its arguments.
 *
 * Verified against the on-chain specs of the testnet router and aggregator v3
 * (fixtures/soroswap-contract-specs.testnet.json, read 2026-12-13), soroswap/core
 * contracts/router/src/lib.rs (`to.require_auth()`, then `path[0].transfer(to, pair, amount)`) and
 * the aggregator v3 reference ("There is no separate recipient: both entrypoints pay user").
 * In every entrypoint the recipient also pays: it signs, gives token_in and receives token_out.
 *
 * @pera/policy keeps a parallel table for its fixed rule (the router/aggregator recipient must be the
 * owner in every tool). The duplication is deliberate so the packages stay independent; change both
 * together and re-check the fixture.
 */

export type SoroswapContractKind = "router" | "aggregator";

export interface SwapEntrypoint {
  kind: SoroswapContractKind;
  fn: string;
  tradeType: "EXACT_IN" | "EXACT_OUT";
  argCount: number;
  /** Pays token_in and receives token_out: `to` on the router, `user` on the aggregator. */
  recipient: { index: number; name: "to" | "user" };
  /** EXACT_IN: the exact input. EXACT_OUT: the input ceiling. */
  amountIn: { index: number; name: string };
  /** EXACT_IN: the minimum output. EXACT_OUT: the exact output. */
  amountOut: { index: number; name: string };
  /** token_in/token_out: ends of the router's `path`, or the aggregator's own arguments. */
  tokens: { from: "path"; index: number; name: "path" } | { from: "args"; tokenIn: number; tokenOut: number };
  /** Who receives the owner's token_in transfer authorized under the call: a pair contract or the aggregator itself. */
  pullsTo: "pair" | "self";
}

export const SOROSWAP_SWAP_ENTRYPOINTS: readonly SwapEntrypoint[] = [
  {
    kind: "router",
    fn: "swap_exact_tokens_for_tokens",
    tradeType: "EXACT_IN",
    argCount: 5,
    recipient: { index: 3, name: "to" },
    amountIn: { index: 0, name: "amount_in" },
    amountOut: { index: 1, name: "amount_out_min" },
    tokens: { from: "path", index: 2, name: "path" },
    pullsTo: "pair",
  },
  {
    kind: "router",
    fn: "swap_tokens_for_exact_tokens",
    tradeType: "EXACT_OUT",
    argCount: 5,
    recipient: { index: 3, name: "to" },
    amountIn: { index: 1, name: "amount_in_max" },
    amountOut: { index: 0, name: "amount_out" },
    tokens: { from: "path", index: 2, name: "path" },
    pullsTo: "pair",
  },
  {
    kind: "aggregator",
    fn: "swap_exact_in",
    tradeType: "EXACT_IN",
    argCount: 7,
    recipient: { index: 0, name: "user" },
    amountIn: { index: 2, name: "amount_in" },
    amountOut: { index: 4, name: "min_out" },
    tokens: { from: "args", tokenIn: 1, tokenOut: 3 },
    pullsTo: "self",
  },
  {
    kind: "aggregator",
    fn: "swap_exact_out",
    tradeType: "EXACT_OUT",
    argCount: 7,
    recipient: { index: 0, name: "user" },
    amountIn: { index: 2, name: "max_in" },
    amountOut: { index: 4, name: "amount_out" },
    tokens: { from: "args", tokenIn: 1, tokenOut: 3 },
    pullsTo: "self",
  },
];

export const findSwapEntrypoint = (kind: SoroswapContractKind, fn: string): SwapEntrypoint | undefined =>
  SOROSWAP_SWAP_ENTRYPOINTS.find((e) => e.kind === kind && e.fn === fn);
