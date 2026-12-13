import type { xdr } from "@stellar/stellar-sdk";
import type { Allowance, Flow } from "@pera/policy";
import { isRegistrySac } from "./assets";
import type { EffectsCollector } from "./collector";
import { scValAddress, scValAmount, scValU32 } from "./scval";

/** The value effect a token call has on the owner, read from its arguments. */
export type TokenCallEffect = { outflow: Flow; allowance?: never } | { allowance: Allowance; outflow?: never };

const TOKEN_FNS = new Set(["transfer", "burn", "approve"]);

/**
 * Reads a token-interface call that names the owner as sender (auth trees carry no events):
 * transfer(from, to, amount) and burn(from, amount) are outflows, approve(from, spender, amount,
 * live_until_ledger) is an allowance. Returns null for other calls; a call that names the owner
 * as `from` but does not fit the interface makes the effects uncertain.
 */
export function tokenCallEffect(contract: string, fn: string, args: readonly xdr.ScVal[], c: EffectsCollector): TokenCallEffect | null {
  if (!TOKEN_FNS.has(fn) || scValAddress(args[0]) !== c.owner) return null;
  const verifiedSac = isRegistrySac(c.registry, contract);
  const amount = scValAmount(args[fn === "burn" ? 1 : 2]);
  if (fn === "transfer") {
    const to = scValAddress(args[1]);
    if (args.length === 3 && to !== null && amount !== null) return { outflow: { asset: contract, amount, counterparty: to, source: "auth_tree", verifiedSac } };
  } else if (fn === "burn") {
    if (args.length === 2 && amount !== null) return { outflow: { asset: contract, amount, counterparty: "burn", source: "auth_tree", verifiedSac } };
  } else {
    const spender = scValAddress(args[1]);
    const expirationLedger = scValU32(args[3]);
    if (args.length === 4 && spender !== null && amount !== null && expirationLedger !== null) {
      return { allowance: { asset: contract, spender, amount, expirationLedger, source: "auth_tree", verifiedSac } };
    }
  }
  c.uncertain(`${contract}.${fn} names the owner as sender but its arguments do not match the token interface`);
  return null;
}
