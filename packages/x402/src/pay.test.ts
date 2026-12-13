import { createHash } from "node:crypto";
import { XLM_SAC, isPeraError } from "@pera/core";
import type { X402Offer } from "@pera/policy";
import { Config, Keypair, xdr } from "@stellar/stellar-sdk";
import { x402Client } from "@x402/core/client";
import type { PaymentRequired } from "@x402/core/types";
import { ExactStellarScheme } from "@x402/stellar";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { FAKE_SETTLEMENT_TX, startFakeX402, type FakeX402Config, type FakeX402Server } from "../testing";
import { createX402Client } from "./client";
import { createGuardedFetch, type GuardedFetch } from "./guardedFetch";
import { PAID_BODY_MAX_BYTES, payWithX402 } from "./pay";
import { quoteX402 } from "./quote";
import { createOwnerStellarSigner, createPrivyStellarSigner, type SignerGuard } from "./signers";

// @x402/stellar builds the transfer with AssembledTransaction.build, which passes no allowHttp, so the
// SDK's global flag decides whether the plain-http fake RPC may be used. Test process only.
beforeAll(() => Config.setAllowHttp(true));
afterAll(() => Config.setDefault());

/** Stands in for the owner's Privy key; nothing in production holds a Stellar secret. */
const owner = Keypair.random();
const OWNER = owner.publicKey();

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

interface World {
  fake: FakeX402Server;
  fetch: GuardedFetch;
}

async function world(overrides: Partial<FakeX402Config> = {}, maxBodyBytes = 64 * 1024): Promise<World> {
  const fake = await startFakeX402(overrides);
  const fetch = createGuardedFetch({ timeoutMs: 5000, maxBodyBytes, allowHttpHost: fake.host });
  cleanup.push(() => fake.close(), () => fetch.close());
  return { fake, fetch };
}

async function quote(w: World): Promise<{ offer: X402Offer; paymentRequired: PaymentRequired }> {
  const q = await quoteX402({ url: w.fake.resourceUrl, fetch: w.fetch });
  if (!q.paywalled || q.offer === null) throw new Error(`expected a payable offer, got ${JSON.stringify(q)}`);
  return { offer: q.offer, paymentRequired: q.paymentRequired };
}

const guardOf = (w: World, offer: X402Offer): SignerGuard => ({
  payTo: offer.payTo,
  amount: offer.amount,
  asset: offer.asset,
  maxLedger: w.fake.config.latestLedger + 120,
});

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** Privy raw_sign stand-in: signs the 32-byte hash it is given, answers 0x + 128 hex like Privy. */
function privyStandIn(kp = owner) {
  const calls: string[] = [];
  return {
    calls,
    rawSign: async (hashHex: string) => {
      calls.push(hashHex);
      return `0x${hex(kp.sign(Buffer.from(hashHex, "hex")))}`;
    },
  };
}

function autoPay(w: World, offer: X402Offer, privy = privyStandIn()) {
  const signer = createPrivyStellarSigner({ address: OWNER, guard: guardOf(w, offer), rawSign: privy.rawSign });
  const client = createX402Client({ signer, rpcConfig: w.fake.rpcConfig });
  return payWithX402({ url: w.fake.resourceUrl, fetch: w.fetch, client, expected: offer, timeoutMs: 5000 });
}

async function failure(p: Promise<unknown>): Promise<{ code: string; details: Record<string, unknown> | undefined; cause: unknown }> {
  try {
    await p;
  } catch (e) {
    if (!isPeraError(e)) throw e;
    return { code: e.code, details: e.details, cause: (e as { cause?: unknown }).cause };
  }
  throw new Error("expected a PeraError");
}

describe("payWithX402, auto (Privy raw sign stand-in)", () => {
  it.each([["addressV2" as const], ["address" as const]])("pays the approved offer and returns the paid response (%s credentials)", async (credentials) => {
    const w = await world({ credentials });
    const { offer } = await quote(w);
    const privy = privyStandIn();
    const res = await autoPay(w, offer, privy);

    expect(res).toMatchObject({ status: 200, contentType: "application/json", truncated: false, paymentSent: true, settlementTx: FAKE_SETTLEMENT_TX });
    expect(res.paymentResponse).toMatchObject({ success: true, network: "stellar:testnet", payer: OWNER });
    expect(res.body).toMatchObject({ untrusted: true, encoding: "utf8", truncated: false });
    expect(JSON.parse(res.body.data)).toEqual({ city: "Ankara", tempC: 21 });

    // The facilitator verified exactly one transfer, signed by the owner over the preimage pera checked.
    expect(w.fake.payments).toHaveLength(1);
    const paid = w.fake.payments[0]!;
    expect(paid).toMatchObject({ owner: OWNER, payTo: offer.payTo, amount: offer.amount });
    expect(paid.credentials).toBe(credentials === "address" ? "sorobanCredentialsAddress" : "sorobanCredentialsAddressV2");
    expect(privy.calls).toEqual([paid.preimageHashHex]);
    // The expiry was fixed before signing: latest ledger + ceil(60 s / 5 s).
    expect(paid.expiration).toBe(w.fake.config.latestLedger + 12);
    // One 402 read for the quote, one in payWithX402, one paid request.
    expect(w.fake.stats).toMatchObject({ unpaid: 2, paid: 1 });
  });

  it("pays 2 USDC: the library's $1 cap is off, while a stock x402Client refuses the same 402", async () => {
    const w = await world({ amount: "20000000" });
    const { offer, paymentRequired } = await quote(w);
    expect((await autoPay(w, offer)).settlementTx).toBe(FAKE_SETTLEMENT_TX);

    const signer = createPrivyStellarSigner({ address: OWNER, guard: guardOf(w, offer), rawSign: privyStandIn().rawSign });
    const stock = new x402Client().register("stellar:testnet", new ExactStellarScheme(signer, w.fake.rpcConfig));
    await expect(stock.createPaymentPayload(paymentRequired)).rejects.toThrow(/spendControls\.maxAmountPerPayment/);
  });

  it.each<[string, Partial<FakeX402Config>]>([
    ["a higher amount", { amount: "100001" }],
    ["another payee", { payTo: Keypair.random().publicKey() }],
    ["a longer window", { maxTimeoutSeconds: 120 }],
  ])("refuses when the server now asks for %s; nothing is signed or sent", async (_name, change) => {
    const w = await world();
    const { offer } = await quote(w);
    Object.assign(w.fake.config, change);
    const privy = privyStandIn();
    expect((await failure(autoPay(w, offer, privy))).code).toBe("x402_offer_changed");
    expect(privy.calls).toHaveLength(0);
    expect(w.fake.stats.paid).toBe(0);
  });

  it.each<[string, Partial<FakeX402Config>, string]>([
    [
      "a sub-invocation",
      { tamper: (inv) => new xdr.SorobanAuthorizedInvocation({ function: inv.function, subInvocations: [inv] }) },
      "sub_invocations",
    ],
    [
      "another function",
      {
        tamper: (inv) => {
          const call = (inv.function as xdr.SorobanAuthorizedFunctionContractFn).contractFn;
          const approve = new xdr.InvokeContractArgs({ contractAddress: call.contractAddress, functionName: "approve", args: call.args });
          return new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(approve), subInvocations: [] });
        },
      },
      "function_name",
    ],
    // Horizon claims 1 s ledgers, so the client asks for latest + 60 ledgers; the guard allows + 30.
    ["an expiry past the guard's ledger", { ledgerSeconds: 1, maxTimeoutSeconds: 60 }, "expiration"],
  ])("refuses an authorization with %s before raw sign", async (_name, overrides, check) => {
    const w = await world(overrides);
    const { offer } = await quote(w);
    const privy = privyStandIn();
    const signer = createPrivyStellarSigner({ address: OWNER, guard: { ...guardOf(w, offer), maxLedger: w.fake.config.latestLedger + 30 }, rawSign: privy.rawSign });
    const client = createX402Client({ signer, rpcConfig: w.fake.rpcConfig });
    const f = await failure(payWithX402({ url: w.fake.resourceUrl, fetch: w.fetch, client, expected: offer, timeoutMs: 5000 }));
    expect(f).toMatchObject({ code: "x402_guard", details: { check } });
    expect(privy.calls).toHaveLength(0);
    expect(w.fake.stats.paid).toBe(0);
  });

  it("refuses a signature that does not verify against the owner", async () => {
    const w = await world();
    const { offer } = await quote(w);
    const f = await failure(autoPay(w, offer, privyStandIn(Keypair.random())));
    expect(f.code).toBe("x402_signature_invalid");
    expect(w.fake.stats.paid).toBe(0);
  });

  it("maps a missing USDC trustline to x402_trustline_missing (the card still opens from the offer)", async () => {
    const w = await world({ simulationError: "trustline" });
    const { offer } = await quote(w);
    const privy = privyStandIn();
    const f = await failure(autoPay(w, offer, privy));
    expect(f).toMatchObject({ code: "x402_trustline_missing", details: { account: OWNER } });
    expect(privy.calls).toHaveLength(0);
  });
});

describe("payWithX402, the paid request", () => {
  it("times out after min(maxTimeoutSeconds, 90) s with payment_unknown", async () => {
    const w = await world({ maxTimeoutSeconds: 1, paidDelayMs: 3000 });
    const { offer } = await quote(w);
    const started = Date.now();
    const f = await failure(autoPay(w, offer));
    expect(f).toMatchObject({ code: "payment_unknown", details: { reason: "pay_timeout" } });
    expect(Date.now() - started).toBeLessThan(2900);
    // The resource did receive the signed authorization.
    expect(w.fake.payments).toHaveLength(1);
  });

  it("does not follow a redirect; the outcome is unknown", async () => {
    const w = await world({ paidRedirect: true });
    const { offer } = await quote(w);
    const f = await failure(autoPay(w, offer));
    expect(f).toMatchObject({ code: "payment_unknown", details: { reason: "pay_url_blocked" } });
    expect(isPeraError(f.cause) && f.cause.details).toMatchObject({ stage: "response", reason: "redirect", status: 302 });
    expect(w.fake.stats.paid).toBe(1);
  });

  it("cuts a large paid body at the read cap and returns 8 KB, without failing the payment", async () => {
    const w = await world({ paidBody: "é".repeat(60_000), paidContentType: "text/plain; charset=utf-8" }, PAID_BODY_MAX_BYTES);
    const { offer } = await quote(w);
    const res = await autoPay(w, offer);
    expect(res).toMatchObject({ status: 200, truncated: true, settlementTx: FAKE_SETTLEMENT_TX });
    expect(res.body.encoding).toBe("utf8");
    expect(res.body.bytes).toBeLessThanOrEqual(8192);
    expect(res.body.bytes).toBeGreaterThan(8190);
    // Cut on a character boundary.
    expect(res.body.data).toBe("é".repeat(res.body.bytes / 2));
  });

  it("returns base64 for binary content", async () => {
    const w = await world({ paidBody: Uint8Array.from([0, 1, 2, 255]), paidContentType: "application/octet-stream" });
    const { offer } = await quote(w);
    const res = await autoPay(w, offer);
    expect(res.body).toMatchObject({ encoding: "base64", data: "AAEC/w==", bytes: 4, truncated: false });
  });

  it("reports a refused payment: 402 again, no settlement hash, the authorization did leave pera", async () => {
    const w = await world({ rejectPayment: true });
    const { offer } = await quote(w);
    const res = await autoPay(w, offer);
    expect(res).toMatchObject({ status: 402, paymentSent: true, paymentResponse: { success: false, errorReason: "rejected" } });
    expect(res.settlementTx).toBeUndefined();
  });

  it("ignores a settlement hash that is not a successful stellar:testnet one", async () => {
    const w = await world({ settlementTx: "not-a-hash" });
    const { offer } = await quote(w);
    const res = await autoPay(w, offer);
    expect(res.paymentResponse?.transaction).toBe("not-a-hash");
    expect(res.settlementTx).toBeUndefined();
  });
});

describe("payWithX402, ask (owner signs in the browser)", () => {
  it("parks the preimage for the owner and resumes the payment with the owner's signature", async () => {
    const w = await world();
    const { offer } = await quote(w);
    const signer = createOwnerStellarSigner({ address: OWNER, guard: guardOf(w, offer), signatureTimeoutMs: 30_000 });
    const client = createX402Client({ signer, rpcConfig: w.fake.rpcConfig });
    const paying = payWithX402({ url: w.fake.resourceUrl, fetch: w.fetch, client, expected: offer, timeoutMs: 5000 });

    const req = await signer.nextSigningRequest();
    expect(w.fake.stats.paid).toBe(0);
    // The browser recomputes the hash from the preimage and signs only on a match.
    const browserHash = createHash("sha256").update(Buffer.from(req.preimageXdr, "base64")).digest("hex");
    expect(browserHash).toBe(req.hashHex);
    expect(req.signatureExpirationLedger).toBe(w.fake.config.latestLedger + 12);
    signer.provideSignature(`0x${hex(owner.sign(Buffer.from(browserHash, "hex")))}`);

    const res = await paying;
    expect(res).toMatchObject({ status: 200, paymentSent: true, settlementTx: FAKE_SETTLEMENT_TX });
    expect(w.fake.payments[0]).toMatchObject({ owner: OWNER, preimageHashHex: req.hashHex });
  });

  it("sends nothing when the owner rejects or the window passes", async () => {
    const w = await world();
    const { offer } = await quote(w);

    const rejected = createOwnerStellarSigner({ address: OWNER, guard: guardOf(w, offer) });
    const p1 = payWithX402({ url: w.fake.resourceUrl, fetch: w.fetch, client: createX402Client({ signer: rejected, rpcConfig: w.fake.rpcConfig }), expected: offer, timeoutMs: 5000 });
    await rejected.nextSigningRequest();
    rejected.cancel();
    expect((await failure(p1)).code).toBe("signature_cancelled");

    const late = createOwnerStellarSigner({ address: OWNER, guard: guardOf(w, offer), signatureTimeoutMs: 50 });
    const p2 = payWithX402({ url: w.fake.resourceUrl, fetch: w.fetch, client: createX402Client({ signer: late, rpcConfig: w.fake.rpcConfig }), expected: offer, timeoutMs: 5000 });
    expect((await failure(p2)).code).toBe("signature_timeout");
    expect(w.fake.stats.paid).toBe(0);
  });
});

describe("payWithX402, preconditions (nothing is sent)", () => {
  it("needs the guarded fetch, a pera client and a supported offer", async () => {
    const w = await world();
    const { offer } = await quote(w);
    const signer = createPrivyStellarSigner({ address: OWNER, guard: guardOf(w, offer), rawSign: privyStandIn().rawSign });
    const client = createX402Client({ signer, rpcConfig: w.fake.rpcConfig });
    const base = { url: w.fake.resourceUrl, fetch: w.fetch, client, expected: offer, timeoutMs: 5000 };
    const before = w.fake.stats.unpaid;

    expect((await failure(payWithX402({ ...base, fetch: globalThis.fetch as never }))).code).toBe("invalid_config");
    expect((await failure(payWithX402({ ...base, client: new x402Client() }))).code).toBe("invalid_config");
    for (const bad of [{ maxTimeoutSeconds: 86400 }, { maxTimeoutSeconds: 301 }, { asset: XLM_SAC }, { network: "stellar:pubnet" }, { scheme: "upto" }]) {
      expect((await failure(payWithX402({ ...base, expected: { ...offer, ...bad } }))).code).toBe("x402_offer_unsupported");
    }
    expect(w.fake.stats.unpaid).toBe(before);
  });

  it("runs one payment per client and builds nothing outside payWithX402", async () => {
    const w = await world({ paidDelayMs: 200 });
    const { offer, paymentRequired } = await quote(w);
    const signer = createPrivyStellarSigner({ address: OWNER, guard: guardOf(w, offer), rawSign: privyStandIn().rawSign });
    const client = createX402Client({ signer, rpcConfig: w.fake.rpcConfig });
    await expect(client.createPaymentPayload(paymentRequired)).rejects.toThrow(/filtered out by policies/);

    const args = { url: w.fake.resourceUrl, fetch: w.fetch, client, expected: offer, timeoutMs: 5000 };
    const first = payWithX402(args);
    expect((await failure(payWithX402(args))).code).toBe("x402_client_busy");
    expect((await first).settlementTx).toBe(FAKE_SETTLEMENT_TX);
    // The signer is spent: a second payment with it is refused before anything is sent.
    expect((await failure(payWithX402(args))).code).toBe("x402_signature_limit");
    expect(w.fake.stats.paid).toBe(1);
  });
});
