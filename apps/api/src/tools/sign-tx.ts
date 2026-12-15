/**
 * Transaction envelopes the assistant brings to the sign tool. A bare envelope names no network, so
 * pera only ever signs its testnet hash; a signature already in it shows where it was made, and one
 * by a known account that does not verify on testnet means another network or a changed envelope.
 * Fee bumps: the owner signs the inner transaction (and the fee bump too when it pays the fee).
 */
import { NETWORK_PASSPHRASE } from "@pera/core/constants";
import { PeraError } from "@pera/core/errors";
import type { DecodedEffects } from "@pera/policy";
import { attachSignature, parseTxEnvelope, txHashHex, verifySignature } from "@pera/stellar";
import { FeeBumpTransaction, Keypair, extractBaseAddress, xdr, type Transaction } from "@stellar/stellar-sdk";
import { isUnsignedOwnerEntry } from "./sign-auth";
import { signTx, submitOutcome } from "./steps";
import type { BuiltStep, CardItem, StepOutcome, StepSigner, ToolContext } from "./types";

const SOROBAN_OPS = new Set(["invokeHostFunction", "extendFootprintTtl", "restoreFootprint"]);

export interface SignableTransaction {
  envelope: Transaction | FeeBumpTransaction;
  feeBump: FeeBumpTransaction | null;
  /** The transaction itself, or the fee bump's inner transaction. */
  inner: Transaction;
  /** G… that pays the fee (the fee bump's fee source, else the transaction source). */
  feeSource: string;
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));

/** The transaction source and every operation source (muxed accounts reduced to their G… base). */
function txSigners(tx: Transaction): string[] {
  const out = new Set<string>([extractBaseAddress(tx.source)]);
  for (const op of tx.operations) if (op.source) out.add(extractBaseAddress(op.source));
  return [...out];
}

/** True when one of `signatures` is account's valid signature over `hash`. */
export function hasValidSignature(signatures: readonly xdr.DecoratedSignature[], account: string, hash: Uint8Array): boolean {
  const hint = Keypair.fromPublicKey(account).signatureHint();
  return signatures.some((d) => sameBytes(d.hint.value, hint) && verifySignature(account, hash, d.signature.value));
}

/**
 * Every signature whose hint names one of `accounts` must verify over `hash` (testnet) for one of
 * them. Signatures by other keys (co-signers pera cannot know) are left alone.
 */
function checkSignatures(signatures: readonly xdr.DecoratedSignature[], accounts: readonly string[], hash: Uint8Array, what: string): void {
  for (const d of signatures) {
    const named = accounts.filter((a) => sameBytes(Keypair.fromPublicKey(a).signatureHint(), d.hint.value));
    if (named.length > 0 && !named.some((a) => verifySignature(a, hash, d.signature.value))) {
      throw new PeraError(
        "invalid_xdr",
        `The ${what} carries a signature by ${named.join(" or ")} that does not verify over its Stellar testnet hash: it was made for another network or the envelope was changed after signing.`,
        { details: { signer: named[0] } },
      );
    }
  }
}

/**
 * Parses the envelope on testnet (strict base64, PeraError("invalid_xdr")) and checks the signatures
 * it already carries: the inner ones against the inner hash, the fee bump's against its own hash.
 */
export function parseSignableTransaction(envelopeXdr: string): SignableTransaction {
  const envelope = parseTxEnvelope(envelopeXdr);
  const feeBump = envelope instanceof FeeBumpTransaction ? envelope : null;
  const inner = feeBump ? feeBump.innerTransaction : (envelope as Transaction);
  checkSignatures(inner.signatures, txSigners(inner), inner.hash(), feeBump ? "inner transaction" : "transaction");
  const feeSource = feeBump ? extractBaseAddress(feeBump.feeSource) : extractBaseAddress(inner.source);
  if (feeBump) checkSignatures(feeBump.signatures, [feeSource], feeBump.hash(), "fee bump");
  return { envelope, feeBump, inner, feeSource };
}

/** maxTime in Unix seconds; 0 when the transaction has no upper time bound. */
export const maxTimeOf = (tx: Transaction): number => Number(tx.timeBounds?.maxTime ?? "0");
export const minTimeOf = (tx: Transaction): number => Number(tx.timeBounds?.minTime ?? "0");

/** The transaction's Soroban resource data, or null (classic, or not assembled yet). */
export function sorobanDataOf(tx: Transaction): xdr.SorobanTransactionData | null {
  const ext = tx.tx.ext;
  return ext.type === "sorobanData" ? ext.sorobanData : null;
}

export const hasInvokeOp = (tx: Transaction): boolean => tx.operations.some((op) => op.type === "invokeHostFunction");
export const hasSorobanOp = (tx: Transaction): boolean => tx.operations.some((op) => SOROBAN_OPS.has(op.type));

/** Authorization entries in the transaction's contract calls that still need the owner's signature. */
function unsignedOwnerEntries(tx: Transaction, owner: string): number {
  return tx.operations.flatMap((op) => (op.type === "invokeHostFunction" ? (op.auth ?? []) : [])).filter((e) => isUnsignedOwnerEntry(e, owner)).length;
}

/**
 * Refusals that do not depend on the policy: an expired transaction, a Soroban transaction nobody
 * assembled (no resource data: the network refuses it and assembling changes the hash), one whose
 * authorization entries for the owner are not signed yet (the call would fail, and signing them
 * afterwards changes the hash), and a fee bump pera is asked to submit although its fee source's
 * signature cannot survive the owner's.
 */
export function checkSignable(tctx: ToolContext, t: SignableTransaction, submit: boolean): void {
  const maxTime = maxTimeOf(t.inner);
  if (maxTime > 0 && maxTime * 1000 < tctx.app.clock.now()) {
    throw new PeraError("tx_expired", `The transaction expired at ${new Date(maxTime * 1000).toISOString()}.`, { details: { maxTime } });
  }
  if (hasSorobanOp(t.inner) && sorobanDataOf(t.inner) === null) {
    throw new PeraError(
      "tx_not_assembled",
      "The Soroban transaction has no resource data: simulate it and assemble it (footprint, resource fee, authorizations) before asking pera to sign it.",
    );
  }
  const unsigned = unsignedOwnerEntries(t.inner, tctx.owner.address);
  if (unsigned > 0) {
    throw new PeraError(
      "tx_auth_unsigned",
      `The transaction carries ${unsigned} authorization ${unsigned === 1 ? "entry" : "entries"} for the owner without a signature, so the network would refuse the call. Sign each entry with kind "auth_entry" first, put the signed entries into the transaction, then ask pera to sign it.`,
      { details: { entries: unsigned } },
    );
  }
  if (t.feeBump && submit && t.feeSource !== tctx.owner.address && !feeSourceSignatureSurvives(tctx, t)) {
    throw new PeraError(
      "fee_bump_needs_fee_source",
      `The fee bump's fee source ${t.feeSource} must sign after the owner: call sign with submit false, have the fee source sign the returned envelope, then submit it.`,
      { details: { feeSource: t.feeSource } },
    );
  }
}

/**
 * The fee source's signature covers the inner envelope with its signatures, so it stays valid only when
 * the owner's (deterministic ed25519) signature is already inside and adding it changes nothing.
 */
function feeSourceSignatureSurvives(tctx: ToolContext, t: SignableTransaction): boolean {
  if (!t.feeBump) return true;
  return hasValidSignature(t.inner.signatures, tctx.owner.address, t.inner.hash()) && hasValidSignature(t.feeBump.signatures, t.feeSource, t.feeBump.hash());
}

/** Warnings specific to fee bumps whose fee another account pays. */
export function feeBumpWarnings(tctx: ToolContext, t: SignableTransaction, submit: boolean): string[] {
  if (!t.feeBump || t.feeSource === tctx.owner.address || submit || feeSourceSignatureSurvives(tctx, t)) return [];
  return [`The fee source ${t.feeSource} still has to sign the fee bump after you: pera returns it signed by you and does not submit it`];
}

/**
 * The fee bump around a new inner envelope, same fee, fee source and extension. Signatures over the old
 * fee-bump hash are void once the inner envelope changed, so they are kept only when it did not.
 */
function rewrapFeeBump(feeBump: FeeBumpTransaction, signedInnerXdr: string): FeeBumpTransaction {
  const inner = xdr.TransactionEnvelope.fromXDR(signedInnerXdr, "base64");
  const outer = feeBump.toEnvelope();
  if (inner.type !== "envelopeTypeTx" || outer.type !== "envelopeTypeTxFeeBump") {
    throw new PeraError("invalid_xdr", "expected a fee bump around a v1 transaction envelope");
  }
  const body = outer.feeBump.tx;
  const tx = new xdr.FeeBumpTransaction({ feeSource: body.feeSource, fee: body.fee, innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(inner.v1), ext: body.ext });
  const rebuilt = new FeeBumpTransaction(xdr.TransactionEnvelope.envelopeTypeTxFeeBump(new xdr.FeeBumpTransactionEnvelope({ tx, signatures: [] })), NETWORK_PASSPHRASE);
  if (sameBytes(rebuilt.hash(), feeBump.hash())) for (const d of feeBump.signatures) rebuilt.addDecoratedSignature(d);
  return rebuilt;
}

export interface FeeBumpStepParams {
  tctx: ToolContext;
  t: SignableTransaction & { feeBump: FeeBumpTransaction };
  submit: boolean;
  effects: DecodedEffects;
  staleAt: number | null;
  summary: CardItem[];
  warnings: string[];
}

/**
 * A fee bump: the owner signs the inner transaction (its testnet hash), then the fee bump when the
 * owner is its fee source. With submit, pera sends it (checkSignable made sure the fee source's
 * signature holds); without, the signed envelope goes back with both hashes.
 */
export function feeBumpStep(p: FeeBumpStepParams): BuiltStep {
  const { tctx, t } = p;
  const owner = tctx.owner.address;
  const maxTime = maxTimeOf(t.inner);
  return {
    label: "transaction",
    effects: p.effects,
    staleAt: p.staleAt,
    summary: p.summary,
    warnings: p.warnings,
    async execute(signer: StepSigner): Promise<StepOutcome> {
      const innerXdr = t.inner.toXDR();
      const innerHash = txHashHex(innerXdr);
      const signature = await signer.sign({ kind: "tx", xdr: innerXdr, hashHex: innerHash });
      let envelopeXdr = rewrapFeeBump(t.feeBump, attachSignature(innerXdr, owner, signature)).toXDR();
      if (t.feeSource === owner) envelopeXdr = (await signTx(tctx, signer, envelopeXdr)).xdr;
      const hash = txHashHex(envelopeXdr);
      if (p.submit) {
        const fb = parseTxEnvelope(envelopeXdr) as FeeBumpTransaction;
        if (!hasValidSignature(fb.signatures, t.feeSource, fb.hash())) {
          // Only reachable if the signer stopped producing deterministic signatures; never send it unsigned.
          throw new PeraError("fee_bump_unsigned", `The fee bump lost ${t.feeSource}'s signature when the owner signed the inner transaction.`);
        }
        return submitOutcome(await tctx.app.stellar.submit(envelopeXdr), "sign_tx");
      }
      return {
        status: "succeeded",
        chainTxs: [],
        result: { signed_xdr: envelopeXdr, hash, inner_hash: innerHash },
        unsubmitted: { kind: "tx", hash, validUntil: maxTime > 0 ? new Date(maxTime * 1000).toISOString() : null },
      };
    },
  };
}
