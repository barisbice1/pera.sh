import { PeraError, childLogger, isGAddress } from "@pera/core";
import { Keypair } from "@stellar/stellar-sdk";
import type { ClientStellarSigner } from "@x402/stellar";
import { guardAuthEntryPreimage, type AuthEntryExpectation, type GuardedAuthEntry } from "./guard";

const log = childLogger("x402.signer");

/** The guard of one payment; the owner comes from the signer's address. */
export type SignerGuard = Omit<AuthEntryExpectation, "owner">;

type SignAuthEntry = ClientStellarSigner["signAuthEntry"];
type SignAuthEntryResult = Awaited<ReturnType<SignAuthEntry>>;

/** 64-byte ed25519 signature from hex (0x optional) or bytes. */
function parseSignature(sig: string | Uint8Array): Uint8Array {
  if (sig instanceof Uint8Array) {
    if (sig.byteLength !== 64) throw new PeraError("x402_signature_invalid", "The signature is not 64 bytes.");
    return sig;
  }
  const hex = sig.startsWith("0x") || sig.startsWith("0X") ? sig.slice(2) : sig;
  if (!/^[0-9a-fA-F]{128}$/.test(hex)) throw new PeraError("x402_signature_invalid", "The signature is not 64 bytes of hex.");
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

function verifySignature(address: string, entry: GuardedAuthEntry, sig: Uint8Array): void {
  if (!Keypair.fromPublicKey(address).verify(entry.hash, sig)) {
    throw new PeraError("x402_signature_invalid", "The signature does not verify against the owner's key for this authorization.");
  }
}

function checkSigner(address: string, guard: SignerGuard): void {
  if (!isGAddress(address)) throw new PeraError("invalid_config", "The signer address must be a G address.");
  if (typeof guard !== "object" || guard === null) throw new PeraError("invalid_config", "A signing guard is required.");
}

function guardFor(address: string, guard: SignerGuard, authEntry: string, opts?: { address?: string }): GuardedAuthEntry {
  if (opts?.address !== undefined && opts.address !== address) {
    throw new PeraError("x402_guard", "Refusing to sign the x402 authorization: it is requested for another address.", { details: { check: "signer_address" } });
  }
  // Owner last: a stray owner field in the guard cannot redirect the check.
  return guardAuthEntryPreimage(authEntry, { ...guard, owner: address });
}

const toResult = (address: string, sig: Uint8Array): SignAuthEntryResult => ({
  signedAuthEntry: Buffer.from(sig).toString("base64"),
  signerAddress: address,
});

export interface GuardedStellarSignerOptions {
  /** The owner's Privy Stellar wallet address (G…). */
  address: string;
  guard: SignerGuard;
  /**
   * Signs the checked authorization: receives the guarded entry (preimage, sha256 hash computed here,
   * expiration) and returns the owner's 64-byte signature of entry.hash as hex (0x optional) or bytes.
   * The API passes its step signer here, so ask (owner's browser) and auto (Privy raw_sign) share one path.
   */
  sign: (entry: GuardedAuthEntry) => Promise<string | Uint8Array>;
}

/**
 * ClientStellarSigner that checks the preimage with the guard, hashes it itself (no outside hash is
 * ever signed), hands the checked entry to `sign` once and verifies the returned signature against the
 * owner's key. One authorization per signer: a signed auth entry counts as spent.
 */
export function createGuardedStellarSigner(opts: GuardedStellarSignerOptions): ClientStellarSigner {
  checkSigner(opts.address, opts.guard);
  const { address, guard, sign } = opts;
  let used = false;
  const signAuthEntry: SignAuthEntry = async (authEntry, signOpts) => {
    const entry = guardFor(address, guard, authEntry, signOpts);
    if (used) throw new PeraError("x402_signature_limit", "This signer has already signed its one authorization.");
    used = true;
    const sig = parseSignature(await sign(entry));
    verifySignature(address, entry, sig);
    log.info({ owner: address, expiration: entry.signatureExpirationLedger, arm: entry.arm }, "x402 authorization signed");
    return toResult(address, sig);
  };
  return { address, signAuthEntry };
}

export interface PrivyStellarSignerOptions {
  /** The owner's Privy Stellar wallet address (G…). */
  address: string;
  guard: SignerGuard;
  /**
   * Privy raw sign through pera's authorization key (packages/privy). Receives sha256 of the checked
   * preimage as 64 lower-case hex characters without 0x; returns the 64-byte signature as hex
   * (0x optional) or bytes.
   */
  rawSign: (hashHex: string) => Promise<string | Uint8Array>;
}

/**
 * auto (plan 5.4): ClientStellarSigner over Privy raw_sign. signAuthEntry checks the preimage with
 * the guard, hashes it itself (no outside hash is ever signed), signs once and verifies the signature
 * against the owner's key before returning it. One authorization per signer: a signed auth entry
 * counts as spent, so a second request is refused.
 */
export function createPrivyStellarSigner(opts: PrivyStellarSignerOptions): ClientStellarSigner {
  const { rawSign } = opts;
  return createGuardedStellarSigner({ address: opts.address, guard: opts.guard, sign: (entry) => rawSign(entry.hashHex) });
}

/** What the dashboard signs in the ask flow (plan 5.5: {kind, preimage, hash}). */
export interface OwnerSigningRequest {
  kind: "auth_entry";
  /** HashIdPreimage, base64 XDR; the browser recomputes the hash and refuses on mismatch. */
  preimageXdr: string;
  /** sha256(preimage), 64 lower-case hex characters, no 0x. */
  hashHex: string;
  signatureExpirationLedger: number;
  nonce: string;
}

export interface OwnerStellarSigner extends ClientStellarSigner {
  /** Resolves when the payment reaches signing; rejects if the signer is cancelled first. */
  nextSigningRequest(): Promise<OwnerSigningRequest>;
  /**
   * The owner's signature for the pending request. Throws x402_signature_invalid (and keeps
   * waiting) when it does not verify, x402_no_pending_signature when nothing is waiting.
   */
  provideSignature(signature: string | Uint8Array): void;
  /** Ends the wait: pending and future requests fail (signature_cancelled unless a PeraError is given). */
  cancel(reason?: unknown): void;
}

export interface OwnerStellarSignerOptions {
  address: string;
  guard: SignerGuard;
  /**
   * Browser signing window from the moment the request is parked (plan: maxTimeoutSeconds − 60 s).
   * When it passes the payment fails with signature_timeout and prepare starts over.
   */
  signatureTimeoutMs?: number;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Callers may never await a cancelled request; that must not crash the process.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

/**
 * ask (plan 5.4/5.5): signAuthEntry checks the preimage, parks it and waits for the owner's browser
 * signature; prepare returns nextSigningRequest() as the approval's signing request. The server
 * signing path is never used here.
 */
export function createOwnerStellarSigner(opts: OwnerStellarSignerOptions): OwnerStellarSigner {
  checkSigner(opts.address, opts.guard);
  if (opts.signatureTimeoutMs !== undefined && !(Number.isFinite(opts.signatureTimeoutMs) && opts.signatureTimeoutMs > 0)) {
    throw new PeraError("invalid_config", "signatureTimeoutMs must be positive.");
  }
  const { address, guard } = opts;
  const request = deferred<OwnerSigningRequest>();
  let state: "idle" | "waiting" | "signed" | "closed" = "idle";
  let pending: { entry: GuardedAuthEntry; done: Deferred<Uint8Array>; timer: ReturnType<typeof setTimeout> | null } | null = null;

  const close = (err: unknown) => {
    state = "closed";
    request.reject(err);
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.done.reject(err);
      pending = null;
    }
  };

  const signAuthEntry: SignAuthEntry = async (authEntry, signOpts) => {
    if (state === "closed") throw new PeraError("signature_cancelled", "The signing request was cancelled.");
    if (state !== "idle") throw new PeraError("x402_signature_limit", "This signer has already handled its one authorization.");
    let entry: GuardedAuthEntry;
    try {
      entry = guardFor(address, guard, authEntry, signOpts);
    } catch (e) {
      // Nothing will be signed: whoever waits for the request learns why right away.
      close(e);
      throw e;
    }
    state = "waiting";
    const done = deferred<Uint8Array>();
    pending = { entry, done, timer: null };
    if (opts.signatureTimeoutMs !== undefined) {
      const t = setTimeout(() => {
        close(new PeraError("signature_timeout", "The owner did not sign within the signing window.", { details: { timeoutMs: opts.signatureTimeoutMs } }));
      }, opts.signatureTimeoutMs);
      t.unref?.();
      pending.timer = t;
    }
    request.resolve({
      kind: "auth_entry",
      preimageXdr: entry.preimageXdr,
      hashHex: entry.hashHex,
      signatureExpirationLedger: entry.signatureExpirationLedger,
      nonce: entry.nonce.toString(),
    });
    const sig = await done.promise;
    log.info({ owner: address, expiration: entry.signatureExpirationLedger, arm: entry.arm }, "x402 authorization signed (owner)");
    return toResult(address, sig);
  };

  return {
    address,
    signAuthEntry,
    nextSigningRequest: () => request.promise,
    provideSignature(signature) {
      if (state !== "waiting" || !pending) throw new PeraError("x402_no_pending_signature", "No authorization is waiting for a signature.");
      const sig = parseSignature(signature);
      verifySignature(address, pending.entry, sig);
      if (pending.timer) clearTimeout(pending.timer);
      state = "signed";
      const { done } = pending;
      pending = null;
      done.resolve(sig);
    },
    cancel(reason) {
      if (state === "signed" || state === "closed") return;
      close(reason instanceof PeraError ? reason : new PeraError("signature_cancelled", "The signing request was cancelled.", { cause: reason }));
    },
  };
}
