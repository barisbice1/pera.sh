/**
 * Soroban authorization entries the owner signs, shared by sign (kind "auth_entry") and write (owner
 * address credentials a simulation asks for). The owner signs only sha256 of the testnet preimage
 * that authEntryPayload builds here; the signed entry comes from applyAuthEntrySignature, which
 * checks the signature before using it.
 */
import { PeraError } from "@pera/core/errors";
import { AUTO_MAX_AUTH_LEDGERS } from "@pera/policy";
import { applyAuthEntrySignature, authEntryAddress, authEntryPayload } from "@pera/stellar";
import { Address, xdr } from "@stellar/stellar-sdk";
import type { StepSigner, ToolContext } from "./types";

/**
 * Validity of a signature when the entry does not choose one: 60 ledgers, about 5 minutes, the same
 * window as a transaction's maxTime (policy rule 4 n) and well inside AUTO_MAX_AUTH_LEDGERS.
 */
export const AUTH_DEFAULT_LEDGERS = 60;

/** Who must authorize an entry, read from its credentials. */
export type EntryCredentials =
  | { kind: "source_account" }
  /** Address credentials (legacy or CAP-71 v2); delegated: CAP-71 delegate signatures are involved. */
  | { kind: "address"; address: string; expiration: number; delegated: boolean };

/** Strict parse (canonical base64, a whole SorobanAuthorizationEntry), else PeraError("invalid_xdr"). */
export function parseAuthEntry(entryXdr: string): xdr.SorobanAuthorizationEntry {
  authEntryAddress(entryXdr);
  return xdr.SorobanAuthorizationEntry.fromXDR(entryXdr, "base64");
}

/** Top-level address credentials (legacy, CAP-71 v2, with delegates); null for source-account credentials. */
function addressCredentialsOf(entry: xdr.SorobanAuthorizationEntry): xdr.SorobanAddressCredentials | null {
  const c = entry.credentials;
  switch (c.type) {
    case "sorobanCredentialsSourceAccount":
      return null;
    case "sorobanCredentialsAddress":
      return c.address;
    case "sorobanCredentialsAddressV2":
      return c.addressV2;
    case "sorobanCredentialsAddressWithDelegates":
      return c.addressWithDelegates.addressCredentials;
  }
}

/**
 * True when the entry needs `owner`'s own signature and carries none yet. Inside a transaction such an
 * entry makes the call fail on chain, and signing it later changes the transaction hash.
 */
export function isUnsignedOwnerEntry(entry: xdr.SorobanAuthorizationEntry, owner: string): boolean {
  const ac = addressCredentialsOf(entry);
  return ac !== null && ac.signature.type === "scvVoid" && Address.fromScAddress(ac.address).toString() === owner;
}

export function entryCredentials(entry: xdr.SorobanAuthorizationEntry): EntryCredentials {
  const ac = addressCredentialsOf(entry);
  if (ac === null) return { kind: "source_account" };
  return {
    kind: "address",
    address: Address.fromScAddress(ac.address).toString(),
    expiration: ac.signatureExpirationLedger,
    delegated: entry.credentials.type === "sorobanCredentialsAddressWithDelegates",
  };
}

/**
 * The owner's own address credentials, or a PeraError saying why pera cannot sign the entry:
 * source-account credentials have nothing to sign, delegated (CAP-71) signatures need other
 * signers pera does not have, and another address is not the owner's to authorize.
 */
export function requireOwnerEntry(entry: xdr.SorobanAuthorizationEntry, owner: string): { expiration: number } {
  const creds = entryCredentials(entry);
  if (creds.kind === "source_account") {
    throw new PeraError("auth_entry_source_account", "The entry uses source-account credentials: the transaction's signature authorizes it, there is nothing to sign.");
  }
  if (creds.delegated) {
    throw new PeraError("auth_entry_unsupported", "Entries with delegated signatures (CAP-71) are not supported.", { details: { address: creds.address } });
  }
  if (creds.address !== owner) {
    throw new PeraError("auth_entry_not_owner", `The entry must be authorized by ${creds.address}, not by the owner ${owner}.`, {
      details: { address: creds.address, owner },
    });
  }
  return { expiration: creds.expiration };
}

/**
 * The ledger the owner's signature expires at: the entry's own signatureExpirationLedger when it sets
 * one, else latest + AUTH_DEFAULT_LEDGERS, never beyond latest + AUTO_MAX_AUTH_LEDGERS. An entry whose
 * own expiration has passed can no longer be used: PeraError("auth_entry_expired").
 */
export function authValidUntil(entryExpiration: number, latestLedger: number): number {
  const cap = latestLedger + AUTO_MAX_AUTH_LEDGERS;
  if (entryExpiration === 0) return Math.min(latestLedger + AUTH_DEFAULT_LEDGERS, cap);
  if (entryExpiration <= latestLedger) {
    throw new PeraError("auth_entry_expired", `The entry expired at ledger ${entryExpiration}; the latest ledger is ${latestLedger}.`, {
      details: { expiration: entryExpiration, latestLedger },
    });
  }
  return Math.min(entryExpiration, cap);
}

/** A copy of the entry with signatureExpirationLedger set (address credentials only): what the decoder should see. */
export function withSignatureExpiration(entry: xdr.SorobanAuthorizationEntry, ledger: number): xdr.SorobanAuthorizationEntry {
  const c = entry.credentials;
  const set = (ac: xdr.SorobanAddressCredentials) =>
    new xdr.SorobanAddressCredentials({ address: ac.address, nonce: ac.nonce, signatureExpirationLedger: ledger, signature: ac.signature });
  let credentials: xdr.SorobanCredentials;
  if (c.type === "sorobanCredentialsAddress") credentials = xdr.SorobanCredentials.sorobanCredentialsAddress(set(c.address));
  else if (c.type === "sorobanCredentialsAddressV2") credentials = xdr.SorobanCredentials.sorobanCredentialsAddressV2(set(c.addressV2));
  else return entry;
  return new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: entry.rootInvocation });
}

/** Asks the signer for the owner's signature over the entry's testnet payload; returns the signed entry (base64). */
export async function signOwnerEntry(tctx: ToolContext, signer: StepSigner, entryXdr: string, validUntilLedger: number): Promise<string> {
  const { preimageXdr, hashHex } = authEntryPayload(entryXdr, validUntilLedger);
  const signature = await signer.sign({ kind: "auth_entry", preimageXdr, hashHex, validUntilLedger, entryXdr });
  return applyAuthEntrySignature(entryXdr, validUntilLedger, tctx.owner.address, signature);
}
