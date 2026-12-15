/**
 * Card lines shared by the sign and write tools (plan 5.5: amount and asset, recipient, fee,
 * validity). Everything shown comes from the decoded effects, never from what the assistant says.
 */
import { stellarAccountUrl, stellarContractUrl } from "@pera/core/explorer";
import { formatAmount, type ContractRegistry, type DecodedEffects } from "@pera/policy";
import { StrKey } from "@stellar/stellar-sdk";
import type { CardItem } from "./types";

/** "CDEA…BEEF": enough to recognise a contract or account in a card title. */
export const shortId = (id: string): string => (id.length > 12 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id);

/** Explorer link of a G… account or C… contract; none for anything else ("burn", B… balances). */
export function addressHref(address: string): string | undefined {
  if (StrKey.isValidEd25519PublicKey(address)) return stellarAccountUrl(address);
  if (StrKey.isValidContract(address)) return stellarContractUrl(address);
  return undefined;
}

export function cardItem(label: string, value: string, href?: string): CardItem {
  return href === undefined ? { label, value } : { label, value, href };
}

const amountText = (asset: string, amount: string, registry: ContractRegistry): string => formatAmount(asset, BigInt(amount), registry);

/** One line per value movement: what leaves the owner, what the owner approves, what reaches the owner. */
export function flowItems(effects: DecodedEffects, registry: ContractRegistry): CardItem[] {
  return [
    ...effects.outflows.map((f) => cardItem("Sends", `${amountText(f.asset, f.amount, registry)} to ${f.counterparty}`, addressHref(f.counterparty))),
    ...effects.allowances.map((a) =>
      cardItem("Approves", `${amountText(a.asset, a.amount, registry)} for ${a.spender} until ledger ${a.expirationLedger}`, addressHref(a.spender)),
    ),
    ...effects.inflows.map((f) => cardItem("Receives", `${amountText(f.asset, f.amount, registry)} from ${f.counterparty}`, addressHref(f.counterparty))),
  ];
}

/** The most the envelope lets the network charge, and who pays it when that is not the owner. */
export function feeItem(effects: DecodedEffects, owner: string, registry: ContractRegistry): CardItem[] {
  if (effects.declaredFee === null) return [];
  const payer = effects.feeSource !== null && effects.feeSource !== owner ? `, paid by ${effects.feeSource}` : "";
  return [cardItem("Fee", `up to ${amountText(registry.xlmSac, effects.declaredFee, registry)}${payer}`)];
}

/** A transaction's maxTime (Unix seconds; 0 = none) as the card shows it. */
export function validityItem(maxTime: number): CardItem {
  return cardItem("Valid until", maxTime > 0 ? new Date(maxTime * 1000).toISOString() : "no expiry");
}

/** The owner should know when pera could not read every value movement (the policy then never allows). */
export function decodeWarnings(effects: DecodedEffects): string[] {
  return effects.fullyDecoded ? [] : [`Not every effect could be decoded: ${effects.notes.join(" ")}`];
}
