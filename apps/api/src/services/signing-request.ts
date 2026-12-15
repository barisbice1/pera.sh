/**
 * G5 (plan 2, 5.3): pera never signs a hash it did not compute. Every signing request a tool hands
 * to a signer carries the artefact and a hashHex; before either signer (ask or auto) lets the owner's
 * key near it, the hash is computed again here from the artefact, always for Stellar testnet, and a
 * mismatch is refused. raw_sign is network-agnostic, so a hash taken on trust could be a mainnet
 * transaction for the same G… address.
 */
import { PeraError, errorMessage } from "@pera/core";
import { authEntryPayload, inspectAuthPreimage, sep53HashHex, txHashHex } from "@pera/stellar/pure";
import type { SigningRequest } from "../tools/types";

const HASH_HEX = /^[0-9a-fA-F]{64}$/;

function mismatch(kind: string, message: string, cause?: unknown): PeraError {
  return new PeraError("signing_request_mismatch", message, { details: { kind }, ...(cause === undefined ? {} : { cause }) });
}

/** The testnet hash of the artefact itself (lower-case hex); throws whatever the parser throws. */
function recompute(req: SigningRequest): string {
  switch (req.kind) {
    case "tx":
      return txHashHex(req.xdr);
    case "auth_entry": {
      const info = inspectAuthPreimage(req.preimageXdr);
      // The browser shows the expiry it signs; it must be the one the preimage really commits to.
      if (info.signatureExpirationLedger !== req.validUntilLedger) {
        throw mismatch(req.kind, "the preimage expires at another ledger than the request says");
      }
      // When pera holds the entry, the preimage must be exactly the one built from it.
      if (req.entryXdr !== undefined && authEntryPayload(req.entryXdr, req.validUntilLedger).hashHex !== info.hashHex) {
        throw mismatch(req.kind, "the preimage is not the testnet payload of the entry");
      }
      return info.hashHex;
    }
    case "message":
      if (typeof req.message !== "string") throw mismatch(req.kind, "a message request needs the message text");
      return sep53HashHex(req.message);
    default:
      throw mismatch(String((req as { kind?: unknown }).kind), "unknown signing request kind");
  }
}

/**
 * Recomputes request.hashHex from the artefact (tx: testnet transaction hash; auth_entry: sha256 of
 * the testnet preimage XDR bytes; message: SEP-53 hash) and returns it in lower case. Anything that
 * does not parse, or a hash that differs, is PeraError("signing_request_mismatch"): nothing is signed.
 */
export function checkSigningRequest(req: SigningRequest): string {
  const kind = typeof req === "object" && req !== null ? String((req as { kind?: unknown }).kind) : "none";
  if (typeof req !== "object" || req === null) throw mismatch(kind, "a signing request must be an object");
  if (typeof req.hashHex !== "string" || !HASH_HEX.test(req.hashHex)) throw mismatch(kind, "hashHex must be 64 hex characters");
  let computed: string;
  try {
    computed = recompute(req);
  } catch (e) {
    if (e instanceof PeraError && e.code === "signing_request_mismatch") throw e;
    throw mismatch(kind, `the artefact does not parse as a testnet ${kind}: ${errorMessage(e)}`, e);
  }
  if (computed !== req.hashHex.toLowerCase()) throw mismatch(kind, "hashHex is not the testnet hash of the artefact");
  return computed;
}
