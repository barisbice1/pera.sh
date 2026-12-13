// Transaction preconditions read from the XDR itself. The SDK's Transaction#minAccountSequence getter
// drops a minSeqNum of 0 (it tests the bigint for truthiness), and minSeqNum 0 is the dangerous case:
// such a transaction stays valid at any account sequence below its own, so the kill bump cannot void it.
import { FeeBumpTransaction, type Transaction } from "@stellar/stellar-sdk";
import { parseTxEnvelope } from "./sign";

export interface TxPreconditions {
  /** Sequence number of the (inner) transaction. */
  seqNum: string;
  timeBounds: { minTime: string; maxTime: string } | null;
  /** null when absent or { 0, 0 } (no bound). */
  ledgerBounds: { minLedger: number; maxLedger: number } | null;
  /** CAP-21 minimum account sequence; null when absent. "0" is a real (and maximal) relaxation. */
  minSeqNum: string | null;
  /** Seconds; "0" when absent. */
  minSeqAge: string;
  /** Ledgers; 0 when absent. */
  minSeqLedgerGap: number;
  /** Number of extra signer keys the transaction requires. */
  extraSigners: number;
}

/** Preconditions of a transaction (the inner one for a fee bump). Accepts a parsed transaction or base64 XDR. */
export function txPreconditions(input: Transaction | FeeBumpTransaction | string): TxPreconditions {
  const parsed = typeof input === "string" ? parseTxEnvelope(input) : input;
  const tx = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
  const out: TxPreconditions = {
    seqNum: tx.sequence,
    timeBounds: tx.timeBounds ? { ...tx.timeBounds } : null,
    ledgerBounds: null,
    minSeqNum: null,
    minSeqAge: "0",
    minSeqLedgerGap: 0,
    extraSigners: 0,
  };
  const env = tx.toEnvelope();
  // v0 envelopes carry at most timebounds.
  if (env.type !== "envelopeTypeTx") return out;
  const cond = env.v1.tx.cond;
  if (cond.type !== "precondV2") return out;
  const v2 = cond.v2;
  if (v2.ledgerBounds && (v2.ledgerBounds.minLedger !== 0 || v2.ledgerBounds.maxLedger !== 0)) {
    out.ledgerBounds = { minLedger: v2.ledgerBounds.minLedger, maxLedger: v2.ledgerBounds.maxLedger };
  }
  out.minSeqNum = v2.minSeqNum === null ? null : v2.minSeqNum.toString();
  out.minSeqAge = v2.minSeqAge.toString();
  out.minSeqLedgerGap = v2.minSeqLedgerGap;
  out.extraSigners = v2.extraSigners.length;
  return out;
}

/** Names of the preconditions beyond timebounds that the transaction sets; empty for a plain transaction. */
export function extraPreconditions(p: TxPreconditions): string[] {
  const found: string[] = [];
  if (p.ledgerBounds) found.push("ledgerBounds");
  if (p.minSeqNum !== null) found.push("minSeqNum");
  if (p.minSeqAge !== "0") found.push("minSeqAge");
  if (p.minSeqLedgerGap !== 0) found.push("minSeqLedgerGap");
  if (p.extraSigners > 0) found.push("extraSigners");
  return found;
}
