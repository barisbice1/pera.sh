import { xdr } from "@stellar/stellar-sdk";

/**
 * The most pera bids for a place in the ledger on a Soroswap swap, in stroops: 100 times the base
 * fee. The network charges no more than it needs, and the resource fee is not part of it.
 */
export const SOROSWAP_MAX_INCLUSION_FEE = 10_000n;

/**
 * Soroswap writes its inclusion bid from the network's recent bids, which on testnet reach 1 XLM:
 * many times what the swap costs, so the owner's card shows a fee that is not the price, and the
 * auto rules (condition p) refuse it every time. This lowers that bid and changes nothing else: the
 * operation, its resources and the resource fee stay as Soroswap built them, and the bid is never
 * raised. Call it before validateSoroswapXdr, so what is checked is still exactly what gets signed.
 *
 * Anything that is not an unsigned Soroban transaction comes back untouched, for the validator to judge.
 */
export function capInclusionFee(txXdr: string, maxInclusion: bigint = SOROSWAP_MAX_INCLUSION_FEE): string {
  let envelope: xdr.TransactionEnvelope;
  try {
    envelope = xdr.TransactionEnvelope.fromXDR(txXdr, "base64");
  } catch {
    return txXdr;
  }
  if (envelope.type !== "envelopeTypeTx" || envelope.v1.signatures.length > 0) return txXdr;
  const { tx } = envelope.v1;
  if (tx.ext.type !== "sorobanData") return txXdr;
  const most = tx.ext.sorobanData.resourceFee + maxInclusion;
  if (BigInt(tx.fee) <= most) return txXdr;
  const { sourceAccount, seqNum, cond, memo, operations, ext } = tx;
  const lowered = new xdr.Transaction({ sourceAccount, fee: Number(most), seqNum, cond, memo, operations, ext });
  return xdr.TransactionEnvelope.envelopeTypeTx(new xdr.TransactionV1Envelope({ tx: lowered, signatures: [] })).toXDR("base64");
}
