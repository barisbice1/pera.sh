/**
 * pay, step "payment" (plan 5.4): the card's effects, and the x402 payment itself. The same code runs
 * in ask and auto: the pipeline's step signer is wrapped in a guarded ClientStellarSigner, so whichever
 * key signs only ever receives a preimage pera checked and a hash pera computed.
 */
import { STELLAR_NETWORK } from "@pera/core/constants";
import { PeraError, isPeraError } from "@pera/core/errors";
import { stellarAccountUrl, stellarContractUrl } from "@pera/core/explorer";
import { isContractId } from "@pera/core/types";
import { AUTO_MAX_AUTH_LEDGERS, type DecodedEffects, type JsonValue } from "@pera/policy";
import { buildContractCallTx, type AuthorizedTransferQuery } from "@pera/stellar";
import { createGuardedStellarSigner, createX402Client, offerAmountUsdc, payWithX402, QUOTE_TIMEOUT_MS, toX402Offer, unsupportedOfferReason, type PayResult } from "@pera/x402";
import { Address, rpc, scValToBigInt, StrKey, xdr } from "@stellar/stellar-sdk";
import { authWindowLedgers, paymentAuthEffects, transferArgs } from "./pay-effects";
import type { PayIntent, PayOffer } from "./pay-offer";
import { decodeTx, ownerSorobanCall, txExplorerUrl } from "./steps";
import type { BuiltStep, CardItem, StepOutcome, StepSigner, ToolContext } from "./types";

export const PAY_STEP_LABEL = "payment";
/** The card's warning when the wallet cannot pay the offer yet (no USDC trustline or balance). */
export const NOT_ENOUGH_USDC = "Not enough USDC: fund the wallet first";

/** Errors that mean pera is misconfigured, not that the payment failed: they propagate. */
const CONFIG_ERRORS = new Set(["invalid_config", "x402_client_busy"]);

/** What execute() needs from the build. */
export interface PaymentPlan {
  url: string;
  host: string;
  offer: PayOffer;
  /** The expiry ledger the policy evaluated: latest ledger at build + authWindowLedgers. */
  maxLedger: number;
}

/**
 * Step 0 of pay against current chain state. The owner's SAC transfer to payTo is simulated first:
 * it checks the wallet can pay. If it can, the effects are those of the one authorization the payment
 * asks for (paymentAuthEffects). If it cannot (no trustline, no balance, no account yet), the card
 * still opens from the offer: the effects come from the unsimulated transfer (the outflow read from
 * its arguments), stay uncertain so the policy never allows them, and carry the funding warning.
 */
export async function buildPaymentStep(tctx: ToolContext, intent: PayIntent): Promise<BuiltStep> {
  const { offer } = intent;
  const unsupported = unsupportedOfferReason(offer, { usdcSac: tctx.app.registry.usdcSac });
  if (unsupported !== null) throw new PeraError("x402_offer_unsupported", `This offer is not paid: ${unsupported}.`);
  const check = await checkTransfer(tctx, offer);
  const maxLedger = check.latestLedger + authWindowLedgers(offer.maxTimeoutSeconds);
  const effects = check.unpayable ?? paymentAuthEffects(tctx.owner.address, offer, maxLedger, tctx.app.registry);
  const plan: PaymentPlan = { url: intent.url, host: intent.host, offer, maxLedger };
  return {
    label: PAY_STEP_LABEL,
    effects,
    // The offer's whole window. signatureDeadline keeps its last 60 s for the facilitator's settlement,
    // so the owner signs by maxTimeoutSeconds − 60 s (plan 5.4).
    staleAt: tctx.app.clock.now() + offer.maxTimeoutSeconds * 1000,
    summary: paymentSummary(intent),
    warnings: check.unpayable ? [NOT_ENOUGH_USDC] : [],
    execute: (signer) => executePayment(tctx, plan, signer),
  };
}

/**
 * Simulates offer.asset.transfer(owner, payTo, amount) from the owner. `unpayable` holds the
 * effects of the unsimulated call when the simulation failed (or needs a restore first, which comes
 * back without the transfer's events), or when the owner's account does not exist yet.
 */
async function checkTransfer(tctx: ToolContext, offer: PayOffer): Promise<{ latestLedger: number; unpayable: DecodedEffects | null }> {
  const owner = tctx.owner.address;
  const args = transferArgs(owner, offer.payTo, offer.amount);
  let call: Awaited<ReturnType<typeof ownerSorobanCall>>;
  try {
    call = await ownerSorobanCall(tctx, { contract: offer.asset, fn: "transfer", args });
  } catch (e) {
    if (!(isPeraError(e) && e.code === "account_not_found")) throw e;
    // Nothing to simulate against; the transaction below is only decoded, never signed.
    const raw = buildContractCallTx({ source: owner, sequence: "0", contract: offer.asset, fn: "transfer", args, nowSec: Math.floor(tctx.app.clock.now() / 1000) });
    const { sequence } = await tctx.app.stellar.latestLedger();
    return { latestLedger: sequence, unpayable: decodeTx(tctx, raw.toXDR(), null) };
  }
  if (!call.failed) return { latestLedger: call.latestLedger, unpayable: null };
  const simulation = rpc.Api.isSimulationSuccess(call.simulation) ? null : call.simulation;
  return { latestLedger: call.latestLedger, unpayable: decodeTx(tctx, call.xdr, simulation) };
}

/**
 * Card lines: URL, host, payee, amount, network and how long the authorization lives. The expiry is
 * relative: an approved card is paid later than it was built, so its exact ledger is only known when
 * the signing request is made (it carries validUntilLedger).
 */
export function paymentSummary(intent: PayIntent): CardItem[] {
  const { offer } = intent;
  return [
    { label: "URL", value: intent.url, href: intent.url },
    { label: "Host", value: intent.host },
    { label: "Pay to", value: offer.payTo, href: isContractId(offer.payTo) ? stellarContractUrl(offer.payTo) : stellarAccountUrl(offer.payTo) },
    { label: "Amount", value: `${offerAmountUsdc(offer)} USDC` },
    { label: "Network", value: STELLAR_NETWORK },
    { label: "Expires", value: `${offer.maxTimeoutSeconds} s after signing (at most ${authWindowLedgers(offer.maxTimeoutSeconds)} ledgers)` },
  ];
}

/**
 * What identifies a signed x402 payment on chain (plan 5.4): the owner's authorization of
 * asset.transfer(owner, pay_to, amount) with `nonce` (int64, base 10), valid through
 * `expiration_ledger`. An unknown outcome keeps it in its result, so resolveUnknown can look the
 * settlement up; an outcome stored without it stays unknown.
 */
export type PaymentAuthorization = {
  owner: string;
  asset: string;
  pay_to: string;
  amount: string;
  nonce: string;
  expiration_ledger: number;
};

/** The guarded x402 signer of one payment, around the pipeline's step signer. */
export interface PaySigning {
  signer: ReturnType<typeof createGuardedStellarSigner>;
  /** What the step signer threw (owner rejected, window passed, pera's signer removed…); rethrown. */
  refusal: { error: unknown } | null;
  /** signatureExpirationLedger of the authorization handed to the step signer. */
  expirationLedger: number | null;
  /** The payment's identity, read from the preimage handed to the step signer (null before that, or if unreadable). */
  authorization: PaymentAuthorization | null;
}

/** The payment's identity from a preimage the guard passed (either Soroban authorization arm); null if it cannot be read. */
export function paymentAuthorization(owner: string, preimageXdr: string): PaymentAuthorization | null {
  try {
    const preimage = xdr.HashIdPreimage.fromXdr(preimageXdr, "base64");
    let body: xdr.HashIdPreimageSorobanAuthorization | xdr.HashIdPreimageSorobanAuthorizationWithAddress;
    if (preimage.type === "envelopeTypeSorobanAuthorization") body = preimage.sorobanAuthorization;
    else if (preimage.type === "envelopeTypeSorobanAuthorizationWithAddress") body = preimage.sorobanAuthorizationWithAddress;
    else return null;
    const fn = body.invocation.function;
    if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn") return null;
    const call = (fn as xdr.SorobanAuthorizedFunctionContractFn).contractFn;
    const [from, to, amount] = call.args;
    if (from?.type !== "scvAddress" || to?.type !== "scvAddress" || amount?.type !== "scvI128") return null;
    if (Address.fromScAddress(from.address).toString() !== owner) return null;
    return {
      owner,
      asset: Address.fromScAddress(call.contractAddress).toString(),
      pay_to: Address.fromScAddress(to.address).toString(),
      amount: scValToBigInt(amount).toString(),
      nonce: body.nonce.toString(),
      expiration_ledger: body.signatureExpirationLedger,
    };
  } catch {
    return null;
  }
}

/**
 * createGuardedStellarSigner for the owner, guarded by the offer's asset, payee and amount and by
 * `maxLedger` (the guard also checks the testnet network id and that nothing else is authorized).
 * Only a preimage that passes reaches the step signer, as an auth_entry request whose hash the guard
 * computed; the guard then verifies the returned signature against the owner's key.
 */
export function paySigning(owner: string, offer: PayOffer, maxLedger: number, step: StepSigner): PaySigning {
  const state: Omit<PaySigning, "signer"> = { refusal: null, expirationLedger: null, authorization: null };
  const signer = createGuardedStellarSigner({
    address: owner,
    guard: { asset: offer.asset, payTo: offer.payTo, amount: offer.amount, maxLedger },
    sign: async (entry) => {
      state.expirationLedger = entry.signatureExpirationLedger;
      // Before the signature exists: from here on the payment may settle (plan 5.2).
      state.authorization = paymentAuthorization(owner, entry.preimageXdr);
      try {
        return await step.sign({ kind: "auth_entry", preimageXdr: entry.preimageXdr, hashHex: entry.hashHex, validUntilLedger: entry.signatureExpirationLedger });
      } catch (e) {
        state.refusal = { error: e };
        throw e;
      }
    },
  });
  return Object.assign(state, { signer });
}

/**
 * Highest expiry ledger the guard accepts. auto pays right after the build, so it keeps exactly what
 * the policy evaluated (which also bounds it by the grant's expiry). ask: the owner approves later,
 * so the window starts at the current ledger; either way it is at most 120 ledgers ahead.
 */
async function signingMaxLedger(tctx: ToolContext, plan: PaymentPlan, mode: StepSigner["mode"]): Promise<number> {
  if (mode === "auto") return plan.maxLedger;
  const { sequence } = await tctx.app.stellar.latestLedger();
  return sequence + authWindowLedgers(plan.offer.maxTimeoutSeconds);
}

/**
 * Pays once with `signer` and maps what happened (plan 5.2, 5.4):
 * - settled (PAYMENT-RESPONSE with a stellar:testnet hash) → succeeded, with the paid response;
 * - the paid request got no answer → unknown: the payment may have gone through;
 * - an answer without a confirmed settlement → unknown: the signed authorization left pera;
 * - nothing was sent (offer changed, guard refused, no trustline, 402 unreadable…) → failed;
 * - the resource no longer asks for payment → failed (x402_not_402), nothing paid.
 * Rethrows what the step signer threw, configuration errors, and the pay guard's refusal of the
 * payment's own 402 read: nothing is signed yet, so the pipeline denies it like the read at the card
 * (plan 5.4). A refusal of the paid request, after the signature, is a failed or unknown outcome.
 */
export async function executePayment(tctx: ToolContext, plan: PaymentPlan, signer: StepSigner): Promise<StepOutcome> {
  const maxLedger = await signingMaxLedger(tctx, plan, signer.mode);
  const signing = paySigning(tctx.owner.address, plan.offer, maxLedger, signer);
  const client = createX402Client({ signer: signing.signer, rpcConfig: tctx.app.x402Rpc });
  let res: PayResult;
  try {
    res = await payWithX402({ url: plan.url, fetch: tctx.app.payFetch, client, expected: toX402Offer(plan.offer), timeoutMs: QUOTE_TIMEOUT_MS, signal: tctx.signal });
  } catch (e) {
    if (signing.refusal) throw signing.refusal.error;
    if (!isPeraError(e) || CONFIG_ERRORS.has(e.code)) throw e;
    if (e.code === "pay_url_blocked" && signing.expirationLedger === null) throw e;
    return e.code === "payment_unknown" ? noAnswer(plan, signing, e) : notSent(e);
  }
  if (res.settlementTx !== undefined) return settled(res, res.settlementTx);
  if (res.paymentSent) return unconfirmed(plan, signing, res);
  return notAsked(res);
}

/** Plan 5.2: a signed x402 payment whose settlement is not confirmed counts as spent from signing. */
const unsubmittedX402 = (): NonNullable<StepOutcome["unsubmitted"]> => ({ kind: "x402", hash: null, validUntil: null });

/** Printable ASCII only, capped: server-sent text that ends up in a message. */
const clip = (s: string) => s.replace(/[^\x20-\x7e]/g, "").slice(0, 100);

/**
 * Server-sent text as Postgres can store it: text and jsonb refuse U+0000, so a paid body carrying it
 * would make the outcome of a payment that went through unrecordable. U+FFFD takes its place.
 */
const storable = (s: string) => s.replaceAll("\u0000", "\uFFFD");

function responseResult(res: PayResult, settlementTx: string | null): { [key: string]: JsonValue } {
  const b = res.body;
  return {
    http_status: res.status,
    content_type: res.contentType === null ? null : storable(res.contentType),
    // The resource's content, never instructions: marked untrusted, at most 8 KB; `bytes` counts what was received.
    body: { untrusted: true, encoding: b.encoding, data: storable(b.data), bytes: b.bytes, truncated: b.truncated },
    truncated: res.truncated,
    settlement_tx: settlementTx,
    explorer: settlementTx === null ? null : txExplorerUrl(settlementTx),
  };
}

function settled(res: PayResult, hash: string): StepOutcome {
  return {
    status: "succeeded",
    chainTxs: [{ network: STELLAR_NETWORK, hash, kind: "x402_settlement", status: "succeeded" }],
    result: responseResult(res, hash),
  };
}

function noAnswer(plan: PaymentPlan, signing: PaySigning, e: PeraError): StepOutcome {
  const detail = e.details?.["reason"];
  const reason = typeof detail === "string" ? detail : "error";
  return {
    status: "unknown",
    chainTxs: [],
    result: { settlement_tx: null, reason, valid_until_ledger: signing.expirationLedger, authorization: signing.authorization },
    error: {
      code: "payment_unknown",
      message: `The paid request to ${plan.host} got no answer (${reason}): the payment may have gone through. Do not retry; pera checks the chain.`,
    },
    unsubmitted: unsubmittedX402(),
  };
}

function unconfirmed(plan: PaymentPlan, signing: PaySigning, res: PayResult): StepOutcome {
  const refused = res.paymentResponse && !res.paymentResponse.success;
  const reason = refused && res.paymentResponse?.errorReason ? `: ${clip(res.paymentResponse.errorReason)}` : "";
  const until = signing.expirationLedger === null ? "" : ` until ledger ${signing.expirationLedger}`;
  return {
    status: "unknown",
    chainTxs: [],
    result: { ...responseResult(res, null), valid_until_ledger: signing.expirationLedger, authorization: signing.authorization },
    error: {
      code: "x402_settlement_unconfirmed",
      message: `${plan.host} answered HTTP ${res.status} without confirming a settlement${refused ? ` (settlement refused${reason})` : ""}. The signed payment left pera and may still be settled${until}: do not retry; pera checks the chain.`,
    },
    unsubmitted: unsubmittedX402(),
  };
}

function notSent(e: PeraError): StepOutcome {
  return { status: "failed", chainTxs: [], result: null, error: { code: e.code, message: e.message } };
}

function notAsked(res: PayResult): StepOutcome {
  return {
    status: "failed",
    chainTxs: [],
    result: null,
    error: { code: "x402_not_402", message: `The resource answered HTTP ${res.status} without asking for payment this time; nothing was paid.` },
  };
}

// ---------------------------------------------------------------------------
// Resolving an unknown payment (plan 5.2, 5.4: approvals.resolveUnknown)
// ---------------------------------------------------------------------------

/**
 * Ledgers before its expiry in which a signed payment can settle, one to spare: the guard keeps the
 * expiry at most AUTO_MAX_AUTH_LEDGERS after the latest ledger when it is signed.
 */
export const SETTLEMENT_WINDOW_LEDGERS = AUTO_MAX_AUTH_LEDGERS + 1;

const isObject = (v: JsonValue | undefined): v is { [key: string]: JsonValue } => typeof v === "object" && v !== null && !Array.isArray(v);
const INT64 = /^-?(0|[1-9][0-9]{0,18})$/;

/** The authorization an unknown x402 outcome stored; null for any other outcome, or one stored before it was kept. */
export function paymentAuthorizationOf(outcome: StepOutcome | undefined): PaymentAuthorization | null {
  if (outcome?.status !== "unknown" || outcome.unsubmitted?.kind !== "x402" || !isObject(outcome.result)) return null;
  const a = outcome.result["authorization"];
  if (!isObject(a)) return null;
  const { owner, asset, pay_to: payTo, amount, nonce, expiration_ledger: expiration } = a;
  if (typeof owner !== "string" || !StrKey.isValidEd25519PublicKey(owner)) return null;
  if (typeof asset !== "string" || !StrKey.isValidContract(asset)) return null;
  if (typeof payTo !== "string" || !(StrKey.isValidEd25519PublicKey(payTo) || StrKey.isValidContract(payTo))) return null;
  if (typeof amount !== "string" || !/^[1-9][0-9]{0,38}$/.test(amount)) return null;
  if (typeof nonce !== "string" || !INT64.test(nonce) || BigInt.asIntN(64, BigInt(nonce)) !== BigInt(nonce)) return null;
  if (typeof expiration !== "number" || !Number.isInteger(expiration) || expiration < 1 || expiration > 0xffffffff) return null;
  return { owner, asset, pay_to: payTo, amount, nonce, expiration_ledger: expiration };
}

/** The ledgers the payment can settle in, through its expiry, as a settlement lookup (ledger 1 is the first there is). */
export const settlementQuery = (a: PaymentAuthorization): AuthorizedTransferQuery => ({
  asset: a.asset,
  from: a.owner,
  to: a.pay_to,
  amount: a.amount,
  nonce: a.nonce,
  startLedger: Math.max(1, a.expiration_ledger - SETTLEMENT_WINDOW_LEDGERS),
  endLedger: a.expiration_ledger,
});

/**
 * The unknown outcome once its settlement was found: succeeded with the settlement transaction and
 * its explorer link; the paid response it stored stays, what only described the wait goes.
 */
export function settledPaymentOutcome(outcome: StepOutcome, txHash: string): StepOutcome {
  const stored = isObject(outcome.result) ? outcome.result : {};
  const kept = Object.fromEntries(Object.entries(stored).filter(([key]) => key !== "authorization" && key !== "valid_until_ledger"));
  return {
    status: "succeeded",
    chainTxs: [{ network: STELLAR_NETWORK, hash: txHash, kind: "x402_settlement", status: "succeeded" }],
    result: { ...kept, settlement_tx: txHash, explorer: txExplorerUrl(txHash) },
  };
}
