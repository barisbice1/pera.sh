// Adapted from pera-wallet@09cf7f73:packages/cctp/src/pending.ts
// The resume logic without the JSON file or the user's Privy wallet: one idempotent step per burn
// that the relayer runs on each bridge_transfers row (plan 5.7) and a resume script can reuse.
import { CCTP } from "@pera/core/constants";
import { isPeraError } from "@pera/core/errors";
import type { Hex } from "viem";
import type { BaseMinter } from "./evm";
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
  /** Minted. alreadyUsed: the nonce was used before this call (an earlier attempt, the owner, anyone); txHash from Iris if known. */
  | { status: "minted"; txHash: Hex | null; alreadyUsed: boolean; attested: AttestedBurn }
  /** Sent without a receipt yet; the next step reads usedNonces. */
  | { status: "submitted"; txHash: Hex; attested: AttestedBurn }
  | { status: "reverted"; txHash: Hex; attested: AttestedBurn };

/**
 * Iris → message check → usedNonces → receiveMessage for one Stellar burn. Safe to repeat: a used
 * nonce is reported as minted and never sent twice.
 */
export async function relayBurn(p: {
  iris: Pick<IrisClient, "messages">;
  minter: Pick<BaseMinter, "isNonceUsed" | "receiveMessage">;
  burnTxHash: string;
  expect: MessageExpectations;
}): Promise<RelayOutcome> {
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

  if (await p.minter.isNonceUsed(msg.nonce)) return { status: "minted", txHash: m.destinationMintTxHash, alreadyUsed: true, attested };
  try {
    const sent = await p.minter.receiveMessage(m.message, m.attestation);
    if (sent.status === "success") return { status: "minted", txHash: sent.txHash, alreadyUsed: false, attested };
    if (sent.status === "pending") return { status: "submitted", txHash: sent.txHash, attested };
    return { status: "reverted", txHash: sent.txHash, attested };
  } catch (err) {
    // Someone minted between the usedNonces read and the simulation.
    if (isPeraError(err) && err.code === "cctp_nonce_used") return { status: "minted", txHash: m.destinationMintTxHash, alreadyUsed: true, attested };
    throw err;
  }
}
