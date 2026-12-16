// Adapted from pera-wallet@09cf7f73:packages/cctp/src/pending.ts
// The resume logic without the JSON file or the user's Privy wallet: one idempotent step per burn
// that the relayer runs on each bridge_transfers row (plan 5.7) and a resume script can reuse.
import { CCTP } from "@pera/core/constants";
import { isPeraError } from "@pera/core/errors";
import type { Hex } from "viem";
import type { BaseMinter, MintResult } from "./evm";
import { isAttested, type IrisClient } from "./iris";
import { checkMessage, parseCctpMessage, type MessageExpectations, type MessageProblem } from "./message";

/** What the relayer stores once Iris has attested (bridge_transfers.nonce, message, attestation). */
export interface AttestedBurn {
  nonce: Hex;
  message: Hex;
  attestation: Hex;
}

export type RelayOutcome =
  /** Iris has not attested yet (irisStatus null: Iris has not seen the burn). */
  | { status: "waiting"; irisStatus: string | null }
  /** The attested message does not match the recorded burn; nothing was sent. */
  | { status: "rejected"; problems: MessageProblem[]; attested: AttestedBurn | null }
  /**
   * Minted. alreadyUsed: a transaction other than one this call sent used the nonce (an earlier send,
   * the owner, anyone). txHash: this call's mint, a sent mint whose receipt is a success, or the hash
   * Iris reports; null while none of them is known (never a copy that reverted or is pending).
   */
  | { status: "minted"; txHash: Hex | null; alreadyUsed: boolean; attested: AttestedBurn }
  /** Sent without a receipt yet; the next step reads usedNonces and this transaction's status. */
  | { status: "submitted"; txHash: Hex; attested: AttestedBurn }
  /** The last mint sent (txHash) is still pending, so no other copy was sent. */
  | { status: "in_flight"; txHash: Hex; attested: AttestedBurn }
  /** Reverted while the nonce reads as unused (or cannot be read). */
  | { status: "reverted"; txHash: Hex; attested: AttestedBurn };

type Minter = Pick<BaseMinter, "isNonceUsed" | "receiveMessage" | "transactionStatus">;

/** A message and attestation stored by an earlier step (a bridge_transfers row has these fields). */
export interface SavedAttestation {
  message: string | null;
  attestation: string | null;
}

/** The saved message as an attested burn, if it still parses and matches the recorded burn; null otherwise. */
export function savedBurn(saved: SavedAttestation | null | undefined, expect: MessageExpectations): AttestedBurn | null {
  if (!saved?.message || !saved.attestation) return null;
  try {
    const msg = parseCctpMessage(saved.message);
    if (!checkMessage(msg, expect).ok) return null;
    return { nonce: msg.nonce, message: saved.message as Hex, attestation: saved.attestation as Hex };
  } catch {
    return null;
  }
}

/** The newest of `sent` whose receipt is a success (that transaction is the mint), or null. A status that cannot be read counts as not known. */
export async function successfulMint(minter: Pick<BaseMinter, "transactionStatus">, sent: readonly Hex[]): Promise<Hex | null> {
  for (const txHash of [...sent].reverse()) {
    if ((await minter.transactionStatus(txHash).catch(() => null)) === "success") return txHash;
  }
  return null;
}

/** The mint hash Iris reports for this nonce, or null (none yet, another message, or Iris unreachable). */
async function irisMintTx(iris: Pick<IrisClient, "messages">, burnTxHash: string, nonce: Hex): Promise<Hex | null> {
  try {
    const messages = await iris.messages(CCTP.stellarDomain, burnTxHash);
    const m = messages.length === 1 ? messages[0] : undefined;
    if (!m?.message || parseCctpMessage(m.message).nonce !== nonce) return null;
    return m.destinationMintTxHash;
  } catch {
    return null;
  }
}

/**
 * The last mint sent, when it rules out another copy: still pending (in_flight) or a success
 * (minted, ahead of a lagging usedNonces read). Null when it reverted or left the pool. Throws when
 * its status cannot be read: nothing may be sent then.
 */
async function lastSend(minter: Minter, sent: readonly Hex[], attested: AttestedBurn): Promise<RelayOutcome | null> {
  const last = sent.at(-1);
  if (last === undefined) return null;
  const status = await minter.transactionStatus(last);
  if (status === "pending") return { status: "in_flight", txHash: last, attested };
  if (status === "success") return { status: "minted", txHash: last, alreadyUsed: true, attested };
  return null;
}

/**
 * Iris → message check → usedNonces → receiveMessage for one Stellar burn. Safe to repeat: a used
 * nonce is reported as minted and never sent again, and no copy goes out while the last one sent is
 * pending.
 *
 * - saved: the attested message an earlier step stored. When it still matches the burn, its nonce is
 *   read before Iris, so an Iris outage cannot hide a mint that landed (the hash then comes from a
 *   successful sent mint or Iris, else null).
 * - sent: receiveMessage hashes already sent for this burn, oldest first.
 * - onAttested: called with the attested burn as soon as it is known (saved or from Iris), so a
 *   caller can keep it when a later step throws.
 * - onSent: called with the hash of each receiveMessage sent, as receiveMessage's onBroadcast: right
 *   after the broadcast and before the receipt wait, so the caller can record it even if the process
 *   stops during that wait. A promise it returns is awaited before the step goes on; a throw is logged
 *   by the minter and does not fail the step. Add the hash to `sent`.
 * Nothing throws once a mint was sent.
 */
export async function relayBurn(p: {
  iris: Pick<IrisClient, "messages">;
  minter: Minter;
  burnTxHash: string;
  expect: MessageExpectations;
  saved?: SavedAttestation | null;
  sent?: readonly Hex[];
  onAttested?: (attested: AttestedBurn) => void;
  onSent?: (txHash: Hex) => void | Promise<void>;
}): Promise<RelayOutcome> {
  const sent = p.sent ?? [];
  const saved = savedBurn(p.saved, p.expect);
  if (saved) {
    p.onAttested?.(saved);
    if (await p.minter.isNonceUsed(saved.nonce)) {
      const txHash = (await successfulMint(p.minter, sent)) ?? (await irisMintTx(p.iris, p.burnTxHash, saved.nonce));
      return { status: "minted", txHash, alreadyUsed: true, attested: saved };
    }
    const held = await lastSend(p.minter, sent, saved);
    if (held) return held;
  }

  const messages = await p.iris.messages(CCTP.stellarDomain, p.burnTxHash);
  if (messages.length > 1) {
    // pera's burn transaction holds exactly one deposit_for_burn.
    return { status: "rejected", problems: [{ field: "messages", expected: "1", actual: String(messages.length) }], attested: null };
  }
  const m = messages[0];
  if (!m || !isAttested(m)) return { status: "waiting", irisStatus: m?.status ?? null };

  const msg = parseCctpMessage(m.message);
  const attested: AttestedBurn = { nonce: msg.nonce, message: m.message, attestation: m.attestation };
  const check = checkMessage(msg, p.expect);
  if (!check.ok) return { status: "rejected", problems: check.problems, attested };
  p.onAttested?.(attested);

  const usedBefore = async (): Promise<RelayOutcome> => ({
    status: "minted",
    txHash: m.destinationMintTxHash ?? (await successfulMint(p.minter, sent)),
    alreadyUsed: true,
    attested,
  });
  if (await p.minter.isNonceUsed(msg.nonce)) return usedBefore();
  if (!saved || saved.nonce !== msg.nonce) {
    const held = await lastSend(p.minter, sent, attested);
    if (held) return held;
  }

  let broadcast = null as Hex | null;
  const onBroadcast = async (txHash: Hex): Promise<void> => {
    broadcast = txHash;
    await p.onSent?.(txHash);
  };
  let result: MintResult;
  try {
    result = await p.minter.receiveMessage(m.message, m.attestation, onBroadcast);
  } catch (err) {
    // Someone minted between the usedNonces read and the simulation.
    if (isPeraError(err) && err.code === "cctp_nonce_used") return usedBefore();
    throw err;
  }
  // A minter that did not call onBroadcast: onSent still gets the hash before the outcome, and the
  // mint is out, so a throw from it is not the step's error.
  if (broadcast !== result.txHash) await onBroadcast(result.txHash).catch(() => undefined);
  if (result.status === "success") return { status: "minted", txHash: result.txHash, alreadyUsed: false, attested };
  if (result.status === "pending") return { status: "submitted", txHash: result.txHash, attested };
  // A copy reverts with "Nonce already used" when another mint landed first: a mint, not a failure.
  if (await p.minter.isNonceUsed(msg.nonce).catch(() => false)) return usedBefore();
  return { status: "reverted", txHash: result.txHash, attested };
}
