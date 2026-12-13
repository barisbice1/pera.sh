import { StrKey } from "@stellar/stellar-sdk";
import { PeraError } from "@pera/core/errors";

/** Flows are relative to the owner, so a malformed owner would silently decode to "no flows". */
export function checkedOwner(owner: string): string {
  if (!StrKey.isValidEd25519PublicKey(owner)) throw new PeraError("invalid_owner", "owner must be a Stellar account id (G…)");
  return owner;
}
