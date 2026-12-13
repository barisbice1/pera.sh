import { NETWORK_PASSPHRASE, errorMessage } from "@pera/core";
import { Address, FeeBumpTransaction, type Transaction, TransactionBuilder, scValToNative, type xdr } from "@stellar/stellar-sdk";

export interface ValidationProblem<C extends string = string> {
  code: C;
  message: string;
}

/** What the owner signs, computed here from the checked bytes: a caller never supplies the hash. */
export interface SigningFacts {
  /** Testnet transaction hash, hex. */
  hashHex: string;
  /** Unix seconds after which the network rejects the tx; null when unbounded. */
  maxTime: number | null;
}

export type ValidationResult<C extends string = string> = ({ ok: true } & SigningFacts) | { ok: false; problems: ValidationProblem<C>[] };

export function signingFacts(tx: Transaction): SigningFacts {
  const max = tx.timeBounds ? Number(tx.timeBounds.maxTime) : 0;
  return { hashHex: Buffer.from(tx.hash()).toString("hex"), maxTime: max > 0 ? max : null };
}

/**
 * Decodes an unsigned transaction for the owner to sign. Always with the testnet passphrase (pera
 * never hashes for another network). Fee bumps are refused: a swap XDR is the owner's own
 * transaction, and a fee source other than the owner has no place in it.
 */
export function decodeTransaction(txXdr: string): { tx: Transaction } | { problem: ValidationProblem<"invalid_xdr" | "fee_bump"> } {
  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(txXdr, NETWORK_PASSPHRASE);
  } catch (e) {
    return { problem: { code: "invalid_xdr", message: `not a transaction envelope: ${errorMessage(e)}` } };
  }
  if (parsed instanceof FeeBumpTransaction) {
    return { problem: { code: "fee_bump", message: "fee-bump envelopes are not accepted" } };
  }
  return { tx: parsed };
}

/** G…/C…/M… string of an ScAddress, or null when it cannot be rendered. */
export function addressOf(a: xdr.ScAddress): string | null {
  try {
    return Address.fromScAddress(a).toString();
  } catch {
    return null;
  }
}

export const scvAddress = (v: xdr.ScVal | undefined): string | null => (v?.type === "scvAddress" ? addressOf(v.address) : null);

export function scvI128(v: xdr.ScVal | undefined): bigint | null {
  if (v?.type !== "scvI128") return null;
  const n: unknown = scValToNative(v);
  return typeof n === "bigint" ? n : null;
}

export function scvAddressVec(v: xdr.ScVal | undefined): string[] | null {
  if (v?.type !== "scvVec" || v.vec === null) return null;
  const out: string[] = [];
  for (const item of v.vec) {
    const a = scvAddress(item);
    if (a === null) return null;
    out.push(a);
  }
  return out;
}
