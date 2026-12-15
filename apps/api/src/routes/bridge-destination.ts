/**
 * Bridge destination registration (D2.5, D1.8g): the only EVM address bridge output may reach.
 *
 * POST /v1/bridge-destination issues a pera: message naming the owner's account and the address; the
 * owner signs it with SEP-53 in the browser (Privy signRawHash over its hash), and POST /confirm
 * checks that signature against the stored message. Agents can never produce this signature: the
 * policy denies signing any message that starts with "pera:" (isPeraMessage).
 */
import { randomBytes } from "node:crypto";
import { PeraError } from "@pera/core";
import { CCTP } from "@pera/core/constants";
import { confirmBridgeDestination, createBridgeDestination, getPendingBridgeDestination } from "@pera/db";
import { isPeraMessage } from "@pera/policy";
import { normaliseSignature, sep53HashHex, verifySep53 } from "@pera/stellar/pure";
import { requireWallet } from "../http/auth";
import { BridgeDestinationBody, BridgeDestinationConfirmBody } from "../http/schemas";
import type { RegisterRoutes } from "../http/types";
import { clockDate } from "./route-helpers";

/** First line of the registration message; the "pera:" prefix keeps agents from ever signing it. */
export const BRIDGE_DESTINATION_ACTION = "pera:bridge-destination";

/**
 * The text the owner signs. It names the action, both addresses, the network and CCTP domain, a
 * one-time nonce and the issue time, so a signature authorises exactly this registration.
 */
export function bridgeDestinationMessage(p: { owner: string; evmAddress: string; nonce: string; issuedAt: Date }): string {
  const message = [
    BRIDGE_DESTINATION_ACTION,
    "Register this EVM address as the only destination for USDC bridged out of my pera wallet.",
    `Stellar account: ${p.owner}`,
    `EVM address: ${p.evmAddress}`,
    `Network: Base Sepolia (CCTP domain ${CCTP.baseSepoliaDomain})`,
    `Nonce: ${p.nonce}`,
    `Issued at: ${p.issuedAt.toISOString()}`,
  ].join("\n");
  // The deny rule is what protects this message; never issue one it would not catch.
  if (!isPeraMessage(message)) throw new PeraError("internal", "bridge destination message lost its pera: prefix");
  return message;
}

export interface BridgeDestinationChallenge {
  /** Sign with SEP-53: sha256("Stellar Signed Message:\n" + message). */
  message: string;
  evmAddress: string;
  /** That SEP-53 hash, hex: what signRawHash takes. */
  hashHex: string;
}

export const registerBridgeDestinationRoutes: RegisterRoutes = (app, { ctx, auth }) => {
  app.post("/v1/bridge-destination", async (req): Promise<BridgeDestinationChallenge> => {
    const owner = requireWallet(await auth.dashboard(req));
    const { address } = BridgeDestinationBody.parse(req.body);
    const now = clockDate(ctx);
    const message = bridgeDestinationMessage({ owner: owner.address, evmAddress: address, nonce: randomBytes(16).toString("hex"), issuedAt: now });
    await createBridgeDestination(ctx.db, { userId: owner.userId, evmAddress: address, message, now });
    return { message, evmAddress: address, hashHex: sep53HashHex(message) };
  });

  app.post("/v1/bridge-destination/confirm", async (req): Promise<{ evmAddress: string; confirmedAt: string }> => {
    const owner = requireWallet(await auth.dashboard(req));
    const { address, signature } = BridgeDestinationConfirmBody.parse(req.body);
    // The newest unconfirmed message for this address; an older one cannot be confirmed any more.
    const pending = await getPendingBridgeDestination(ctx.db, owner.userId, address);
    if (!pending) {
      throw new PeraError("bridge_destination_not_found", "No pending registration for this address: request a new message with POST /v1/bridge-destination.");
    }
    if (!verifySep53(owner.address, pending.message, signature)) {
      throw new PeraError("bad_signature", "The signature is not your wallet's SEP-53 signature of the latest registration message for this address.");
    }
    const confirmed = await confirmBridgeDestination(ctx.db, {
      id: pending.id,
      userId: owner.userId,
      // Stored in one encoding (base64 of the 64 bytes), whatever the browser sent.
      signature: Buffer.from(normaliseSignature(signature)).toString("base64"),
      now: clockDate(ctx),
    });
    if (!confirmed?.confirmedAt) throw new PeraError("conflict", "This registration was just confirmed by another request.");
    return { evmAddress: confirmed.evmAddress, confirmedAt: confirmed.confirmedAt };
  });
};
