import type { xdr } from "@stellar/stellar-sdk";
import type { JsonValue } from "@pera/policy";
import type { EffectsCollector } from "./collector";
import { authorizedCall } from "./host-function";
import { scAddressToString, scValsToJson } from "./scval";
import { tokenCallEffect } from "./token-calls";

/** Who signs an auth entry. */
export interface EntrySigner {
  credentials: "sourceAccount" | "address" | "addressV2" | "addressWithDelegates";
  /** The credential address; for source-account credentials the operation's source account (null if unknown). */
  address: string | null;
  /** The owner's signature authorizes the tree. */
  ownerSigns: boolean;
  /** The owner signs only as a delegate (CAP-71) of the credential address. */
  ownerIsDelegate: boolean;
  /** signatureExpirationLedger of address credentials (0 until the entry is signed); null for source-account credentials. */
  expiration: number | null;
}

/** Accounts whose transaction signature stands behind source-account credentials. */
export interface SourceAccounts {
  /** The operation's source, else the transaction's: the account the credentials name. */
  op: string | null;
  /**
   * The transaction source. It signs the same envelope, so a tree under source-account
   * credentials counts as owner-authorized when either is the owner (more calls then face the
   * policy's allowlists, never fewer).
   */
  tx: string | null;
}

export interface WalkOptions {
  source: SourceAccounts;
  /**
   * true: token calls in owner-authorized trees become flows (no simulation to read events from).
   * false: they must match the simulation's events (EffectsCollector.settleExpected).
   */
  staticFlows: boolean;
}

/**
 * Walks one auth entry: every invocation becomes a DecodedCall; owner-authorized calls whose
 * arguments cannot be converted make the effects uncertain.
 */
export function walkAuthEntry(entry: xdr.SorobanAuthorizationEntry, opts: WalkOptions, c: EffectsCollector): EntrySigner {
  const signer = entrySigner(entry.credentials, opts.source, c.owner);
  if (signer.ownerIsDelegate) {
    // The owner's signature vouches for another account's tree; its value effects are that account's.
    c.uncertain(`the owner signs as a delegate of ${signer.address ?? "another address"}: that authorization is not decoded`);
  }
  if (signer.ownerSigns && signer.expiration === 0) c.note("an owner auth entry has no signature expiration yet (0): it is set when the entry is signed");
  walk(entry.rootInvocation, 0, signer.ownerSigns, opts.staticFlows, c);
  return signer;
}

/** Short JSON summary of an operation's own auth entries, for op details. */
export function authSummary(entries: readonly xdr.SorobanAuthorizationEntry[], source: SourceAccounts, owner: string): JsonValue[] {
  return entries.map((entry) => {
    const s = entrySigner(entry.credentials, source, owner);
    return { credentials: s.credentials, address: s.address, signatureExpirationLedger: s.expiration };
  });
}

export function entrySigner(cred: xdr.SorobanCredentials, source: SourceAccounts, owner: string): EntrySigner {
  switch (cred.type) {
    case "sorobanCredentialsSourceAccount": {
      const ownerSigns = source.op === owner || source.tx === owner;
      return { credentials: "sourceAccount", address: source.op, ownerSigns, ownerIsDelegate: false, expiration: null };
    }
    case "sorobanCredentialsAddress":
      return addressSigner("address", cred.address, owner, false);
    case "sorobanCredentialsAddressV2":
      return addressSigner("addressV2", cred.addressV2, owner, false);
    case "sorobanCredentialsAddressWithDelegates": {
      const { addressCredentials, delegates } = cred.addressWithDelegates;
      return addressSigner("addressWithDelegates", addressCredentials, owner, hasDelegate(delegates, owner));
    }
  }
}

function walk(inv: xdr.SorobanAuthorizedInvocation, depth: number, byOwner: boolean, staticFlows: boolean, c: EffectsCollector): void {
  const call = authorizedCall(inv.function);
  const { json, lossless } = scValsToJson(call.args);
  c.calls.push({ contract: call.contract, fn: call.fn, args: json, root: false, authorizedByOwner: byOwner, depth });
  c.touch(call.contract);
  if (byOwner) {
    if (!lossless) c.uncertain(`the owner would authorize ${call.contract}.${call.fn} with arguments that cannot be decoded`);
    const effect = tokenCallEffect(call.contract, call.fn, call.args, c);
    if (effect) {
      if (staticFlows) c.apply(effect);
      else c.expect(effect);
    }
  }
  for (const sub of inv.subInvocations) walk(sub, depth + 1, byOwner, staticFlows, c);
}

function addressSigner(credentials: EntrySigner["credentials"], ac: xdr.SorobanAddressCredentials, owner: string, delegate: boolean): EntrySigner {
  const address = scAddressToString(ac.address);
  const isOwner = address === owner;
  return { credentials, address, ownerSigns: isOwner || delegate, ownerIsDelegate: !isOwner && delegate, expiration: ac.signatureExpirationLedger };
}

function hasDelegate(delegates: readonly xdr.SorobanDelegateSignature[], owner: string): boolean {
  return delegates.some((d) => scAddressToString(d.address) === owner || hasDelegate(d.nestedDelegates, owner));
}
