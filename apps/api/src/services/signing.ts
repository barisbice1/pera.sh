/**
 * pera's signer for auto mode (plan 5.3 step 8, 5.6 "Kullanım"). Every signature is a separate
 * decision: the request's hash is recomputed (G5), the wallet's signer list is read fresh from
 * Privy, and only then does raw_sign run with a per-hash idempotency key and a 30-second expiry. When
 * pera's signer is gone (the read shows it missing, or raw_sign refuses pera's authorization) the
 * active grant ends with signer_missing and the call is denied (signer_removed). Any other Privy
 * failure fails the call and leaves the grant alone.
 */
import { PeraError, errorMessage, isPeraError } from "@pera/core";
import { getActiveGrant } from "@pera/db";
import { SIGNER_REJECTION_CODES, classifyPrivyError, idempotencyKeyFor, requestExpiry, type PrivyWallet } from "@pera/privy";
import { normaliseSignature, verifySignature } from "@pera/stellar/pure";
import type { AppContext } from "../context";
import type { OwnerWallet, SigningRequest, StepSigner } from "../tools/types";
import { checkSigningRequest } from "./signing-request";
import type { EventsService, GrantsService, SigningService } from "./types";

/** The message the assistant sees with deny(signer_removed); the rule text explains the rest. */
const SIGNER_REMOVED = "The owner removed pera's signer from the wallet; auto mode has ended for this grant.";

function privyFailed(message: string, cause: unknown): PeraError {
  const details = isPeraError(cause) ? { privyCode: cause.code } : {};
  return new PeraError("privy_failed", message, { cause, details });
}

/** raw_sign refusals that mean pera's key no longer satisfies the wallet (classifyPrivyError, SIGNER_REJECTION_CODES). */
function isSignerRejection(err: PeraError): boolean {
  if (err.code === "signer_missing") return true;
  const privyCode = err.details?.["privyCode"];
  return typeof privyCode === "string" && SIGNER_REJECTION_CODES.has(privyCode);
}

export function createSigningService(ctx: AppContext, deps: { grants: GrantsService; events: EventsService }): SigningService {
  /** Ends the active grant (if any) as signer_missing; the grants service records it and emits grant.ended. */
  async function endGrantForMissingSigner(owner: OwnerWallet): Promise<void> {
    try {
      const grant = await getActiveGrant(ctx.db, owner.userId);
      if (grant) await deps.grants.end(owner.userId, grant.id, "signer_missing");
    } catch (e) {
      // The deny still stands: without the signer nothing can be signed anyway.
      ctx.log.error({ userId: owner.userId, err: errorMessage(e) }, "could not end the grant after pera's signer went missing");
    }
  }

  async function signerRemoved(owner: OwnerWallet, cause?: unknown): Promise<never> {
    await endGrantForMissingSigner(owner);
    throw new PeraError("signer_removed", SIGNER_REMOVED, cause === undefined ? {} : { cause });
  }

  async function readWallet(owner: OwnerWallet): Promise<PrivyWallet> {
    let wallet: PrivyWallet;
    try {
      wallet = await ctx.privy.getWallet(owner.privyWalletId);
    } catch (e) {
      // Reads carry no authorization signature: a failure here says nothing about pera's signer.
      throw privyFailed("Privy could not be asked for the wallet's signers; nothing was signed.", e);
    }
    if (wallet.address !== owner.address) {
      throw new PeraError("privy_failed", "Privy reports another address for this wallet; nothing was signed.", { details: { walletId: owner.privyWalletId } });
    }
    return wallet;
  }

  return {
    autoSigner(owner: OwnerWallet, operationId: string): StepSigner {
      return {
        mode: "auto",
        async sign(request: SigningRequest): Promise<Uint8Array> {
          const hashHex = checkSigningRequest(request);
          const wallet = await readWallet(owner);
          if (!wallet.additionalSigners.some((s) => s.signerId === ctx.privy.signerId)) return signerRemoved(owner);

          let signatureHex: string;
          try {
            ({ signatureHex } = await ctx.privy.rawSign(owner.privyWalletId, {
              hashHex,
              idempotencyKey: idempotencyKeyFor(operationId, hashHex),
              requestExpiryMs: requestExpiry(ctx.clock.now()),
            }));
          } catch (e) {
            const err = classifyPrivyError(e, "wallets.raw_sign", { walletId: owner.privyWalletId });
            if (isSignerRejection(err)) return signerRemoved(owner, err);
            throw privyFailed("Privy did not sign; nothing was submitted.", err);
          }

          let signature: Uint8Array;
          try {
            signature = normaliseSignature(signatureHex);
          } catch (e) {
            throw privyFailed("Privy returned something that is not a 64-byte signature; nothing was submitted.", e);
          }
          if (!verifySignature(owner.address, hashHex, signature)) {
            throw new PeraError("privy_failed", "Privy returned a signature that does not verify for the owner; nothing was submitted.");
          }
          return signature;
        },
      };
    },
  };
}
