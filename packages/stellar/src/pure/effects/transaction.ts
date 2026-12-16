import { extractBaseAddress, FeeBumpTransaction, TransactionBuilder } from "@stellar/stellar-sdk";
import type { Transaction } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE, STELLAR_NETWORK } from "@pera/core/constants";
import { PeraError } from "@pera/core/errors";
import type { DecodedEffects, DecodedOp } from "@pera/policy";
import { extraPreconditions, txPreconditions } from "../preconditions";
import { decodeClassicOp } from "./classic";
import { EffectsCollector } from "./collector";
import { checkedOwner } from "./owner";
import { decodeInvokeHostFunction, type SorobanOpResult, touchLedgerKey } from "./soroban";
import type { DecodeTransactionOptions } from "./types";

/** Decodes a transaction envelope (base64 XDR, testnet; fee bumps unwrap to the inner transaction). */
export function decodeTransaction(envelopeXdr: string, opts: DecodeTransactionOptions): DecodedEffects {
  const owner = checkedOwner(opts.owner);
  const envelope = parseEnvelope(envelopeXdr);
  const feeBump = envelope instanceof FeeBumpTransaction ? envelope : null;
  const tx: Transaction = feeBump ? feeBump.innerTransaction : (envelope as Transaction);
  const source = extractBaseAddress(tx.source);
  const feeSource = feeBump ? extractBaseAddress(feeBump.feeSource) : source;
  const c = new EffectsCollector(owner, opts.registry);
  if (feeBump) c.note(`fee bump: ${feeSource} pays up to ${feeBump.fee} stroops (the inner transaction declares ${tx.fee})`);

  const simulation = opts.simulation ?? null;
  const invokeCount = tx.operations.filter((op) => op.type === "invokeHostFunction").length;
  if (invokeCount > 0 && tx.operations.length > 1) c.uncertain("a Soroban transaction must contain exactly one operation");
  if (invokeCount === 0 && simulation !== null) c.note("the simulation was ignored: the transaction has no invokeHostFunction operation");

  // Read once: the getter re-encodes and re-parses the whole transaction on every access.
  const body = tx.tx;
  const ops: DecodedOp[] = [];
  let soroban: SorobanOpResult | null = null;
  for (const [index, rec] of tx.operations.entries()) {
    // DecodedOp.type is the xdr OperationType name (the SDK splits revokeSponsorship into several record types).
    const xdrType = body.operations[index]?.body.type ?? rec.type;
    if (rec.type !== "invokeHostFunction") {
      ops.push(decodeClassicOp(rec, xdrType, index, source, tx, c));
      continue;
    }
    // The simulation describes the transaction's (only valid) invokeHostFunction op.
    const result = decodeInvokeHostFunction(rec, xdrType, index, source, soroban === null ? simulation : null, c);
    ops.push(result.op);
    soroban ??= result;
  }

  const ext = body.ext;
  if (ext.type === "sorobanData") {
    const { readOnly, readWrite } = ext.sorobanData.resources.footprint;
    for (const key of [...readOnly, ...readWrite]) touchLedgerKey(key, c);
  }

  return {
    kind: "transaction",
    network: STELLAR_NETWORK,
    source,
    feeSource,
    ops,
    soroban: invokeCount > 0,
    hostFunction: soroban?.hostFunction ?? null,
    declaredFee: envelope.fee,
    // The inner transaction is valid on its own: whoever holds it can submit it without the bump.
    ...(feeBump ? { innerFee: tx.fee } : {}),
    simulatedFee: soroban?.simulatedFee ?? null,
    timeBounds: tx.timeBounds ? { minTime: Number(tx.timeBounds.minTime), maxTime: Number(tx.timeBounds.maxTime) } : null,
    preconditions: extraPreconditions(txPreconditions(tx)),
    simulated: soroban?.simulated ?? false,
    message: null,
    ...c.finish(),
  };
}

function parseEnvelope(envelopeXdr: string): Transaction | FeeBumpTransaction {
  try {
    return TransactionBuilder.fromXdr(envelopeXdr, NETWORK_PASSPHRASE);
  } catch (cause) {
    throw new PeraError("invalid_xdr", "not a base64 Stellar transaction envelope", { cause });
  }
}
