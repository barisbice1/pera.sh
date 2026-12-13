import { xdr } from "@stellar/stellar-sdk";
import { STELLAR_NETWORK } from "@pera/core/constants";
import { PeraError } from "@pera/core/errors";
import type { DecodedEffects } from "@pera/policy";
import { walkAuthEntry } from "./auth";
import { EffectsCollector } from "./collector";
import { checkedOwner } from "./owner";
import type { DecodeOptions } from "./types";

/**
 * Decodes a SorobanAuthorizationEntry (base64 XDR) the owner would sign on its own. Nothing is
 * simulated: flows are the token calls of its invocation tree that name the owner as sender.
 */
export function decodeAuthEntry(entryXdr: string, opts: DecodeOptions): DecodedEffects {
  const owner = checkedOwner(opts.owner);
  const entry = parseEntry(entryXdr);
  const c = new EffectsCollector(owner, opts.registry);
  // No transaction: source-account credentials name nobody, so their tree is nobody's.
  const signer = walkAuthEntry(entry, { source: { op: null, tx: null }, staticFlows: true }, c);
  if (signer.expiration === null) c.uncertain("the auth entry uses source-account credentials: it is only valid inside a transaction and names no signer");
  else c.authExpirations.push(signer.expiration);

  return {
    kind: "auth_entry",
    network: STELLAR_NETWORK,
    source: signer.expiration === null ? null : signer.address,
    feeSource: null,
    ops: [],
    soroban: false,
    hostFunction: null,
    declaredFee: null,
    simulatedFee: null,
    timeBounds: null,
    preconditions: [],
    simulated: false,
    message: null,
    ...c.finish(),
  };
}

function parseEntry(entryXdr: string): xdr.SorobanAuthorizationEntry {
  try {
    return xdr.SorobanAuthorizationEntry.fromXdr(entryXdr, "base64");
  } catch (cause) {
    throw new PeraError("invalid_xdr", "not a base64 SorobanAuthorizationEntry", { cause });
  }
}
