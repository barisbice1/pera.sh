import { STELLAR_NETWORK } from "@pera/core/constants";
import type { DecodedEffects } from "@pera/policy";
import { checkedOwner } from "./owner";
import type { DecodeOptions } from "./types";

/** A SEP-53 message: no value moves; the policy denies the reserved "pera:" prefix. */
export function decodeMessage(message: string, opts: DecodeOptions): DecodedEffects {
  checkedOwner(opts.owner);
  return {
    kind: "message",
    network: STELLAR_NETWORK,
    // effects.ts: source is null for messages (the signer is the owner by construction).
    source: null,
    feeSource: null,
    ops: [],
    soroban: false,
    hostFunction: null,
    declaredFee: null,
    simulatedFee: null,
    timeBounds: null,
    preconditions: [],
    simulated: false,
    outflows: [],
    inflows: [],
    allowances: [],
    calls: [],
    authExpirations: [],
    dataWrites: [],
    message,
    contracts: [],
    fullyDecoded: true,
    notes: [],
  };
}
