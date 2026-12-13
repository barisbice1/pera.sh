import { HORIZON_URL, PeraError, RPC_URL, STELLAR_NETWORK, isGAddress } from "@pera/core";
import type { X402Offer } from "@pera/policy";
import { x402Client } from "@x402/core/client";
import { ExactStellarScheme, type ClientStellarSigner, type RpcConfig } from "@x402/stellar";
import { sameOffer, toX402Offer } from "./parse";

/** @internal State of the payment a client is running, shared by its hooks and payWithX402. */
export interface PaymentSlot {
  expected: X402Offer;
  /** First failure while building the payment (offer change, guard, signature, simulation). */
  failure: unknown;
}

const slots = new WeakMap<x402Client, PaymentSlot>();
const peraClients = new WeakSet<x402Client>();

const offerChanged = () =>
  new PeraError("x402_offer_changed", "The 402 offer is no longer the one on the card; nothing was signed.", { details: { stage: "payment" } });

export interface X402ClientOptions {
  signer: ClientStellarSigner;
  /** RPC and Horizon used to build the payment (default: Stellar testnet from @pera/core). */
  rpcConfig?: RpcConfig;
}

/**
 * x402 client for one signer: ExactStellarScheme on stellar:testnet, the library's $1 cap off (pera's
 * policy is the only cap; the default-asset filter stays), and hooks that only let the offer approved
 * for the running payWithX402 call through. Outside payWithX402 it refuses to build payments.
 */
export function createX402Client(opts: X402ClientOptions): x402Client {
  if (!isGAddress(opts.signer.address)) throw new PeraError("invalid_config", "The x402 signer address must be a G address.");
  const client = new x402Client();
  client.register(STELLAR_NETWORK, new ExactStellarScheme(opts.signer, opts.rpcConfig ?? { url: RPC_URL, horizonUrl: HORIZON_URL }));
  client.setSpendControls({ maxAmountPerPayment: false });
  client.registerPolicy((_version, requirements) => {
    const slot = slots.get(client);
    if (!slot) return [];
    const kept = requirements.filter((r) => sameOffer(toX402Offer(r), slot.expected));
    if (kept.length === 0) slot.failure ??= offerChanged();
    return kept;
  });
  client.onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements }) => {
    const slot = slots.get(client);
    if (!slot) return { abort: true, reason: "no payment is in progress" };
    if (paymentRequired.x402Version !== 2 || !sameOffer(toX402Offer(selectedRequirements), slot.expected)) {
      slot.failure ??= offerChanged();
      return { abort: true, reason: "the offer differs from the approved one" };
    }
    return undefined;
  });
  // @x402/fetch rethrows build errors as plain messages; keep the original for payWithX402.
  client.onPaymentCreationFailure(async ({ error }) => {
    const slot = slots.get(client);
    if (slot) slot.failure ??= error;
    return undefined;
  });
  peraClients.add(client);
  return client;
}

/** @internal */
export function beginPayment(client: x402Client, expected: X402Offer): PaymentSlot {
  if (!peraClients.has(client)) throw new PeraError("invalid_config", "payWithX402 needs a client from createX402Client.");
  if (slots.has(client)) throw new PeraError("x402_client_busy", "This x402 client is already running a payment.");
  const slot: PaymentSlot = { expected: { ...expected }, failure: undefined };
  slots.set(client, slot);
  return slot;
}

/** @internal */
export function endPayment(client: x402Client, slot: PaymentSlot): void {
  if (slots.get(client) === slot) slots.delete(client);
}
