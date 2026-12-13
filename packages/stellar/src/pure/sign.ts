// Signing helpers (plan 5.3, 5.5). pera holds no key: these compute what the owner's Privy wallet
// signs (always hashes computed here for Stellar testnet, never a hash handed in by a caller) and
// check and attach the 64-byte ed25519 signatures it returns.
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  Address,
  FeeBumpTransaction,
  Keypair,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE } from "@pera/core/constants";
import { PeraError, errorMessage, isPeraError } from "@pera/core/errors";
import { bytesEqual, fromBase64, fromHex, toBase64, toHex } from "./encoding";
import { assertLedger } from "./validate";

/** A 64-byte ed25519 signature: raw bytes, base64, "0x" + 128 hex (Privy raw sign) or bare hex. */
export type SignatureInput = Uint8Array | string;

/** Signs a 32-byte hash and returns the signature, e.g. a Privy raw-sign call. */
export type HashSigner = (hash: Uint8Array) => Promise<SignatureInput>;

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

/** Parses a transaction envelope (base64 XDR). The network is always Stellar testnet. */
export function parseTxEnvelope(envelopeXdr: string): Transaction | FeeBumpTransaction {
  const bytes = typeof envelopeXdr === "string" ? fromBase64(envelopeXdr) : null;
  if (!bytes || bytes.length === 0) throw new PeraError("invalid_xdr", "expected a base64 transaction envelope");
  try {
    return TransactionBuilder.fromXdr(xdr.TransactionEnvelope.fromXdr(bytes), NETWORK_PASSPHRASE);
  } catch (e) {
    throw new PeraError("invalid_xdr", `not a transaction envelope: ${errorMessage(e)}`, { cause: e });
  }
}

/** Testnet hash of the envelope's transaction; for a fee bump, the fee-bump hash (what its fee source signs). */
export const txHash = (envelopeXdr: string): Uint8Array => parseTxEnvelope(envelopeXdr).hash();

export const txHashHex = (envelopeXdr: string): string => toHex(txHash(envelopeXdr));

/** Testnet hash of the inner transaction (equal to txHashHex unless the envelope is a fee bump). */
export function innerTxHashHex(envelopeXdr: string): string {
  const tx = parseTxEnvelope(envelopeXdr);
  return toHex(tx instanceof FeeBumpTransaction ? tx.innerTransaction.hash() : tx.hash());
}

// ---------------------------------------------------------------------------
// Signatures
// ---------------------------------------------------------------------------

/** Accepts every encoding a signer may return and yields the raw 64 bytes, or throws bad_signature. */
export function normaliseSignature(input: SignatureInput): Uint8Array {
  let bytes: Uint8Array | null = null;
  if (input instanceof Uint8Array) {
    bytes = Uint8Array.from(input);
  } else if (typeof input === "string") {
    // Hex is tried before base64: 128 hex characters are never the base64 of 64 bytes (88 characters).
    if (/^0x/i.test(input) || /^[0-9a-fA-F]{128}$/.test(input)) bytes = fromHex(input);
    else bytes = fromBase64(input);
  }
  if (!bytes || bytes.length !== 64) {
    throw new PeraError("bad_signature", "expected a 64-byte ed25519 signature (base64, 0x-hex or hex)");
  }
  return bytes;
}

function assertPublicKey(publicKey: unknown): asserts publicKey is string {
  if (typeof publicKey !== "string" || !StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new PeraError("invalid_public_key", "expected a Stellar account id (G…)");
  }
}

function hashBytes(hash: Uint8Array | string): Uint8Array {
  const bytes = typeof hash === "string" ? fromHex(hash) : hash;
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) throw new PeraError("invalid_hash", "expected a 32-byte hash");
  return bytes;
}

/**
 * True when `signature` is publicKey's ed25519 signature over the 32-byte `hash` (bytes or hex).
 * A malformed signature is simply false; a malformed key or hash is a caller bug and throws.
 */
export function verifySignature(publicKey: string, hash: Uint8Array | string, signature: SignatureInput): boolean {
  assertPublicKey(publicKey);
  const h = hashBytes(hash);
  let sig: Uint8Array;
  try {
    sig = normaliseSignature(signature);
  } catch {
    return false;
  }
  try {
    return Keypair.fromPublicKey(publicKey).verify(h, sig);
  } catch {
    return false;
  }
}

/**
 * Adds publicKey's signature to the envelope and returns the new base64 XDR. The signature must verify
 * over the envelope's testnet hash (the fee-bump hash for a fee bump), else bad_signature. Attaching an
 * identical signature twice is a no-op, since a duplicate would fail the transaction with tx_bad_auth_extra.
 */
export function attachSignature(envelopeXdr: string, publicKey: string, signature: SignatureInput): string {
  assertPublicKey(publicKey);
  const tx = parseTxEnvelope(envelopeXdr);
  const sig = normaliseSignature(signature);
  const kp = Keypair.fromPublicKey(publicKey);
  // Verified here as well as in addSignature so a matching signature already in the envelope is never trusted unchecked.
  if (!kp.verify(tx.hash(), sig)) {
    throw new PeraError("bad_signature", `signature does not verify for ${publicKey} over this transaction's testnet hash`);
  }
  const hint = kp.signatureHint();
  const present = tx.signatures.some((d) => bytesEqual(d.hint.value, hint) && bytesEqual(d.signature.value, sig));
  if (!present) {
    try {
      tx.addSignature(publicKey, toBase64(sig));
    } catch (e) {
      throw new PeraError("bad_signature", `signature rejected: ${errorMessage(e)}`, { cause: e });
    }
  }
  return tx.toXdr();
}

// ---------------------------------------------------------------------------
// Soroban authorization entries
// ---------------------------------------------------------------------------

function parseAuthEntry(entryXdr: string): xdr.SorobanAuthorizationEntry {
  const bytes = typeof entryXdr === "string" ? fromBase64(entryXdr) : null;
  if (!bytes || bytes.length === 0) throw new PeraError("invalid_xdr", "expected a base64 SorobanAuthorizationEntry");
  try {
    return xdr.SorobanAuthorizationEntry.fromXdr(bytes);
  } catch (e) {
    throw new PeraError("invalid_xdr", `not a SorobanAuthorizationEntry: ${errorMessage(e)}`, { cause: e });
  }
}

// Top-level address credentials of every signable variant (legacy, CAP-71 v2, with delegates).
function addressCredentials(entry: xdr.SorobanAuthorizationEntry): xdr.SorobanAddressCredentials | null {
  const c = entry.credentials;
  switch (c.type) {
    case "sorobanCredentialsAddress":
      return c.address;
    case "sorobanCredentialsAddressV2":
      return c.addressV2;
    case "sorobanCredentialsAddressWithDelegates":
      return c.addressWithDelegates.addressCredentials;
    default:
      return null;
  }
}

function requireAddressCredentials(entry: xdr.SorobanAuthorizationEntry): xdr.SorobanAddressCredentials {
  const creds = addressCredentials(entry);
  if (!creds) {
    throw new PeraError(
      "auth_entry_source_account",
      "the entry uses source-account credentials: the transaction signature authorises it, there is no entry to sign",
    );
  }
  return creds;
}

/** The G… account whose ed25519 signature the entry needs. */
function entrySigner(entry: xdr.SorobanAuthorizationEntry): string {
  const address = Address.fromScAddress(requireAddressCredentials(entry).address).toString();
  if (!StrKey.isValidEd25519PublicKey(address)) {
    throw new PeraError("auth_entry_not_account", `the entry must be authorised by ${address}, which is not a G… account`, {
      details: { address },
    });
  }
  return address;
}

/** Address (G… or C…) that must authorise the entry; null for source-account credentials. */
export function authEntryAddress(entryXdr: string): string | null {
  const creds = addressCredentials(parseAuthEntry(entryXdr));
  return creds ? Address.fromScAddress(creds.address).toString() : null;
}

export interface AuthEntryPayload {
  /** base64 XDR of the HashIdPreimage (testnet network id, nonce, expiration, invocation). */
  preimageXdr: string;
  /** sha256 of the preimage: the 32 bytes the owner signs. */
  hashHex: string;
}

/** What signing the entry until validUntilLedger means, built exactly as the SDK's authorizeEntry builds it (testnet). */
export function authEntryPayload(entryXdr: string, validUntilLedger: number): AuthEntryPayload {
  const entry = parseAuthEntry(entryXdr);
  assertLedger(validUntilLedger, "validUntilLedger");
  requireAddressCredentials(entry);
  const preimage = buildAuthorizationEntryPreimage(entry, validUntilLedger, NETWORK_PASSPHRASE).toXdr();
  return { preimageXdr: toBase64(preimage), hashHex: toHex(sha256(preimage)) };
}

export interface AuthPreimageInfo {
  hashHex: string;
  signatureExpirationLedger: number;
  /** Bound address for CAP-71 preimages; null for the legacy preimage, which carries none. */
  address: string | null;
}

/**
 * Browser-side check of a signing request's preimage (plan 5.5): it must be a Soroban authorization
 * preimage for testnet. Returns its sha256 so the caller can compare it with the hash it is asked to sign.
 */
export function inspectAuthPreimage(preimageXdr: string): AuthPreimageInfo {
  const bytes = typeof preimageXdr === "string" ? fromBase64(preimageXdr) : null;
  if (!bytes || bytes.length === 0) throw new PeraError("invalid_xdr", "expected a base64 HashIdPreimage");
  let preimage: xdr.HashIdPreimage;
  try {
    preimage = xdr.HashIdPreimage.fromXdr(bytes);
  } catch (e) {
    throw new PeraError("invalid_xdr", `not a HashIdPreimage: ${errorMessage(e)}`, { cause: e });
  }
  let body: { networkId: xdr.Hash; signatureExpirationLedger: number };
  let address: string | null = null;
  if (preimage.type === "envelopeTypeSorobanAuthorization") {
    body = preimage.sorobanAuthorization;
  } else if (preimage.type === "envelopeTypeSorobanAuthorizationWithAddress") {
    body = preimage.sorobanAuthorizationWithAddress;
    address = Address.fromScAddress(preimage.sorobanAuthorizationWithAddress.address).toString();
  } else {
    throw new PeraError("invalid_preimage", `not a Soroban authorization preimage (${preimage.type})`);
  }
  if (!bytesEqual(body.networkId.value, sha256(utf8ToBytes(NETWORK_PASSPHRASE)))) {
    throw new PeraError("wrong_network", "the preimage is not for Stellar testnet");
  }
  return { hashHex: toHex(sha256(bytes)), signatureExpirationLedger: body.signatureExpirationLedger, address };
}

/**
 * Adds publicKey's signature (over authEntryPayload(...).hashHex) to the entry and sets its expiration,
 * through the SDK's authorizeEntry, so the signature ScVal is exactly what the SDK produces. Returns the
 * signed entry as base64 XDR.
 */
export async function applyAuthEntrySignature(
  entryXdr: string,
  validUntilLedger: number,
  publicKey: string,
  signature: SignatureInput,
): Promise<string> {
  const entry = parseAuthEntry(entryXdr);
  assertLedger(validUntilLedger, "validUntilLedger");
  assertPublicKey(publicKey);
  const signer = entrySigner(entry);
  if (signer !== publicKey) {
    throw new PeraError("auth_entry_wrong_signer", `the entry must be signed by ${signer}, not ${publicKey}`, {
      details: { expected: signer, got: publicKey },
    });
  }
  const sig = normaliseSignature(signature);
  try {
    const signed = await authorizeEntry(entry, async () => ({ signature: sig, publicKey }), validUntilLedger, NETWORK_PASSPHRASE);
    return signed.toXdr("base64");
  } catch (e) {
    throw new PeraError("bad_signature", `signature does not match the entry's testnet payload: ${errorMessage(e)}`, { cause: e });
  }
}

/**
 * Signs the entry with an external signer (the owner's Privy wallet) through the SDK's authorizeEntry
 * callback. The signer receives only the payload hash computed here. Errors thrown by the signer
 * propagate unchanged; a signature that does not verify is bad_signature. Pass `publicKey` to insist
 * the entry is the owner's.
 */
export async function signAuthEntry(
  entryXdr: string,
  validUntilLedger: number,
  signer: HashSigner,
  opts: { publicKey?: string } = {},
): Promise<string> {
  const entry = parseAuthEntry(entryXdr);
  assertLedger(validUntilLedger, "validUntilLedger");
  const address = entrySigner(entry);
  if (opts.publicKey !== undefined && opts.publicKey !== address) {
    throw new PeraError("auth_entry_wrong_signer", `the entry must be signed by ${address}, not ${opts.publicKey}`, {
      details: { expected: address, got: opts.publicKey },
    });
  }
  let signerFailed = false;
  let signerError: unknown;
  try {
    const signed = await authorizeEntry(
      entry,
      async (_preimage, payload) => {
        let raw: SignatureInput;
        try {
          raw = await signer(Uint8Array.from(payload));
        } catch (e) {
          signerFailed = true;
          signerError = e;
          throw e;
        }
        return { signature: normaliseSignature(raw), publicKey: address };
      },
      validUntilLedger,
      NETWORK_PASSPHRASE,
    );
    return signed.toXdr("base64");
  } catch (e) {
    if (signerFailed) throw signerError;
    if (isPeraError(e)) throw e;
    throw new PeraError("bad_signature", `signature does not match the entry's testnet payload: ${errorMessage(e)}`, { cause: e });
  }
}

// ---------------------------------------------------------------------------
// SEP-53 signed messages
// ---------------------------------------------------------------------------

const SEP53_PREFIX = utf8ToBytes("Stellar Signed Message:\n");

/** SEP-53 message hash: sha256("Stellar Signed Message:\n" + message bytes); strings are UTF-8 encoded. */
export function sep53Hash(message: string | Uint8Array): Uint8Array {
  const body = typeof message === "string" ? utf8ToBytes(message) : message;
  return sha256(concatBytes(SEP53_PREFIX, body));
}

export const sep53HashHex = (message: string | Uint8Array): string => toHex(sep53Hash(message));

/** True when `signature` is address's SEP-53 signature of `message`. */
export const verifySep53 = (address: string, message: string | Uint8Array, signature: SignatureInput): boolean =>
  verifySignature(address, sep53Hash(message), signature);
