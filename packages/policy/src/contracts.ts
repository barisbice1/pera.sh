import type { EvmAddress } from "@pera/core/types";
import type { DecodedCall, JsonValue } from "./effects";
import type { ContractRegistry } from "./registry";

/** What these readers need from a decoded call (args follow the JsonValue conventions in effects.ts). */
export type CallLike = Pick<DecodedCall, "contract" | "fn" | "args">;

/** soroswapRecipient() result for a router/aggregator call whose recipient cannot be read. */
export const SOROSWAP_UNKNOWN = "unknown" as const;

interface ArgSpec {
  /** Position of the `to` argument. */
  to: number;
  arity: number;
}

// soroswap/core contracts/router/src/lib.rs (main@2adfed2e):
//   swap_exact_tokens_for_tokens(amount_in, amount_out_min, path, to, deadline)
//   swap_tokens_for_exact_tokens(amount_out, amount_in_max, path, to, deadline)
const ROUTER_SWAPS = new Map<string, ArgSpec>([
  ["swap_exact_tokens_for_tokens", { to: 3, arity: 5 }],
  ["swap_tokens_for_exact_tokens", { to: 3, arity: 5 }],
]);

// Soroswap aggregator v3, read from the testnet deployment's on-chain spec (CAFVGNF7…MXZ2, 2026-12-13;
// @pera/swap fixtures/soroswap-contract-specs.testnet.json keeps the same table, change both together):
//   swap_exact_in(user, token_in, amount_in, token_out, min_out, routes, partner)
//   swap_exact_out(user, token_in, max_in, token_out, amount_out, routes, partner)
// There is no separate recipient: `user` pays token_in and receives token_out.
const AGGREGATOR_SWAPS = new Map<string, ArgSpec>([
  ["swap_exact_in", { to: 0, arity: 7 }],
  ["swap_exact_out", { to: 0, arity: 7 }],
]);

/**
 * Recipient of a Soroswap swap: the router's `to` or the aggregator's `user` argument (an address
 * string). null when the call is not to registry.soroswapRouter / soroswapAggregator;
 * SOROSWAP_UNKNOWN for any other function on those contracts or an unreadable argument list.
 */
export function soroswapRecipient(call: CallLike, registry: ContractRegistry): string | typeof SOROSWAP_UNKNOWN | null {
  const isRouter = registry.soroswapRouter !== null && call.contract === registry.soroswapRouter;
  const isAggregator = registry.soroswapAggregator !== null && call.contract === registry.soroswapAggregator;
  if (!isRouter && !isAggregator) return null;
  // One id configured as both: the argument layout is ambiguous.
  if (isRouter && isAggregator) return SOROSWAP_UNKNOWN;
  const spec = (isRouter ? ROUTER_SWAPS : AGGREGATOR_SWAPS).get(call.fn);
  if (!spec || call.args.length !== spec.arity) return SOROSWAP_UNKNOWN;
  const to = call.args[spec.to];
  return typeof to === "string" && to.length > 0 ? to : SOROSWAP_UNKNOWN;
}

/** A decoded TokenMessengerMinter burn (CCTP V2). */
export interface CctpBurn {
  fn: "deposit_for_burn" | "deposit_for_burn_with_hook";
  /** The burning account (G…/C…); the contract requires its auth. */
  caller: string;
  /** i128, smallest unit (7 decimals for Stellar USDC). */
  amount: string;
  destinationDomain: number;
  /** 0x + 64 lower-case hex. */
  mintRecipient: string;
  burnToken: string;
  /** 0x + 64 lower-case hex; all zeros lets anyone relay the mint. */
  destinationCaller: string;
  maxFee: string;
  minFinalityThreshold: number;
  /** deposit_for_burn_with_hook only: 0x-hex hook data. */
  hookData: string | null;
}

// circlefin/stellar-cctp packages/cctp-interfaces/src/token_messenger.rs (master@45746f2c):
//   deposit_for_burn(caller, amount, destination_domain, mint_recipient, burn_token,
//                    destination_caller, max_fee, min_finality_threshold)
//   deposit_for_burn_with_hook(…the same…, hook_data)
const BURN_ARITY = new Map<string, number>([
  ["deposit_for_burn", 8],
  ["deposit_for_burn_with_hook", 9],
]);

/** True for any call to a TokenMessengerMinter burn function, whether or not its arguments decode. */
export function isCctpBurnCall(call: CallLike, registry: ContractRegistry): boolean {
  return call.contract === registry.cctpTokenMessengerMinter && BURN_ARITY.has(call.fn);
}

const address = (v: JsonValue | undefined): string | null => (typeof v === "string" && v.length > 0 ? v : null);

function nonNegativeInt(v: JsonValue | undefined): string | null {
  if (typeof v === "string") return /^\d{1,40}$/.test(v) ? BigInt(v).toString() : null;
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? String(v) : null;
  return null;
}

function u32(v: JsonValue | undefined): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{1,10}$/.test(v) ? Number(v) : Number.NaN;
  return Number.isInteger(n) && n >= 0 && n <= 0xffffffff ? n : null;
}

function bytes32(v: JsonValue | undefined): string | null {
  return typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v) ? v.toLowerCase() : null;
}

function bytes(v: JsonValue | undefined): string | null {
  return typeof v === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(v) ? v.toLowerCase() : null;
}

/** Arguments of a TokenMessengerMinter burn call; null if the call is not one or an argument does not decode. */
export function cctpBurn(call: CallLike, registry: ContractRegistry): CctpBurn | null {
  if (!isCctpBurnCall(call, registry) || call.args.length !== BURN_ARITY.get(call.fn)) return null;
  const fn = call.fn as CctpBurn["fn"];
  const [caller, amount, domain, recipient, token, destCaller, maxFee, finality, hook] = call.args;
  const burn = {
    caller: address(caller),
    amount: nonNegativeInt(amount),
    destinationDomain: u32(domain),
    mintRecipient: bytes32(recipient),
    burnToken: address(token),
    destinationCaller: bytes32(destCaller),
    maxFee: nonNegativeInt(maxFee),
    minFinalityThreshold: u32(finality),
  };
  const hookData = fn === "deposit_for_burn_with_hook" ? bytes(hook) : null;
  if (Object.values(burn).some((v) => v === null) || (fn === "deposit_for_burn_with_hook" && hookData === null)) return null;
  return { fn, ...(burn as { [K in keyof typeof burn]: NonNullable<(typeof burn)[K]> }), hookData };
}

/** The EVM address in a CCTP bytes32 (left-padded with 12 zero bytes); null if the input is not 32 bytes of hex or the padding is not zero. */
export function evmAddressFromBytes32(hex: string): EvmAddress | null {
  const m = /^(?:0x)?([0-9a-fA-F]{64})$/.exec(hex);
  if (!m) return null;
  const h = m[1]!.toLowerCase();
  if (!/^0{24}$/.test(h.slice(0, 24))) return null;
  return `0x${h.slice(24)}`;
}
