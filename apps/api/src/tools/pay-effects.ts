/**
 * What an x402 payment asks of the owner (plan 5.4): one Soroban authorization of
 * asset.transfer(owner, payTo, amount), signed by the owner and submitted by the facilitator, which
 * also pays the network fee. These helpers build that authorization as pera expects it, so the
 * policy and the card see exactly what the signer's guard will let through.
 */
import { LEDGER_SECONDS } from "@pera/core/constants";
import { AUTO_MAX_AUTH_LEDGERS, type ContractRegistry, type DecodedEffects } from "@pera/policy";
import { decodeAuthEntry } from "@pera/stellar";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { PayOffer } from "./pay-offer";

/**
 * Ledgers of slack on top of the window @x402/stellar asks for (maxTimeoutSeconds at its estimated
 * ledger time): covers ledgers closing between build and payment and a faster ledger estimate.
 */
export const AUTH_SLACK_LEDGERS = 12;

/** How long a payment authorization may live, in ledgers: ceil(maxTimeoutSeconds / 5) + 12, at most 120. */
export function authWindowLedgers(maxTimeoutSeconds: number): number {
  return Math.min(AUTO_MAX_AUTH_LEDGERS, Math.ceil(maxTimeoutSeconds / LEDGER_SECONDS) + AUTH_SLACK_LEDGERS);
}

/** SEP-41 transfer(from, to, amount) arguments. */
export function transferArgs(owner: string, payTo: string, amount: string): xdr.ScVal[] {
  return [new Address(owner).toScVal(), new Address(payTo).toScVal(), nativeToScVal(BigInt(amount), { type: "i128" })];
}

/**
 * The unsigned authorization entry the payment needs: address credentials of the owner, expiring at
 * `expirationLedger`, rooted at offer.asset.transfer(owner, payTo, amount) with no sub-invocations.
 * The nonce and signature are placeholders (the payment library fills both); neither changes the effects.
 */
export function expectedAuthEntry(owner: string, offer: PayOffer, expirationLedger: number): string {
  const call = new xdr.InvokeContractArgs({
    contractAddress: new Address(offer.asset).toScAddress(),
    functionName: "transfer",
    args: transferArgs(owner, offer.payTo, offer.amount),
  });
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(owner).toScAddress(),
        nonce: 0n,
        signatureExpirationLedger: expirationLedger,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
      subInvocations: [],
    }),
  });
  return entry.toXdr("base64");
}

/**
 * Effects of the payment for the card and the policy, decoded from expectedAuthEntry: the outflow
 * to payTo, the transfer call and the expiry ledger. No transaction, no operation and no fee: the
 * facilitator submits and pays for it.
 */
export function paymentAuthEffects(owner: string, offer: PayOffer, expirationLedger: number, registry: ContractRegistry): DecodedEffects {
  return decodeAuthEntry(expectedAuthEntry(owner, offer, expirationLedger), { owner, registry });
}
