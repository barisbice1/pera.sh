import { createHash } from "node:crypto";
import { PeraError, USDC, XLM_SAC, isPeraError } from "@pera/core";
import { signatureDeadline } from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { evaluate, type Decision, type Policy, type RequestDecision, type RequestFacts } from "@pera/policy";
import type { Resolver } from "@pera/x402";
import { FAKE_PAY_TO, FAKE_SETTLEMENT_TX, startFakeX402, type FakeX402Config, type FakeX402Server } from "@pera/x402/testing";
import { Address, Config, Networks, StrKey, buildAuthorizationEntryPreimage, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { deploymentDefaultPolicy, loadGrantState, loadPolicy, loadUsage, readChainState } from "../services/loaders";
import { activateTestGrant, buildTestContext, TEST_DEMO_HOST, type TestContext, type TestOwner } from "../testing";
import { payTool } from "./pay";
import { authWindowLedgers, expectedAuthEntry } from "./pay-effects";
import type { PayIntent, PayOffer } from "./pay-offer";
import { NOT_ENOUGH_USDC, paySigning } from "./pay-step";
import { txExplorerUrl } from "./steps";
import type { BuiltStep, SigningRequest, StepOutcome, StepSigner, ToolContext } from "./types";

// @x402/stellar builds the payment with AssembledTransaction.build, which passes no allowHttp: the SDK's
// global flag decides whether the fake's plain-http RPC may be used. Test process only.
let tc: TestContext;
let owner: TestOwner;
let ops = 0;
const cleanup: Array<() => Promise<void> | void> = [];

beforeAll(async () => {
  Config.setAllowHttp(true);
  tc = await buildTestContext();
  owner = await tc.createOwner({ usdc: "1000000000" });
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  Config.setDefault();
  await tc?.close();
});

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const loopback: Resolver = async () => [{ address: "127.0.0.1", family: 4 }];
const OTHER_PAYEE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9));
const BASE_OFFER = {
  scheme: "exact",
  network: "eip155:84532" as const,
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  amount: "10000",
  payTo: "0x1111111111111111111111111111111111111111",
  maxTimeoutSeconds: 60,
  extra: {},
};

function toolContext(who: TestOwner = owner, policy?: Policy, signal?: AbortSignal): ToolContext {
  ops += 1;
  return { app: tc.ctx, owner: who.wallet, operationId: `op-pay-${ops}`, policy: policy ?? deploymentDefaultPolicy(tc.ctx), signal: signal ?? new AbortController().signal };
}

interface World {
  fake: FakeX402Server;
  /** The fake resource as the demo host: http://demo.pera.test:<port>/weather?city=Ankara */
  url: string;
  tctx: ToolContext;
}

/** The fake x402 resource + facilitator + RPC, reached as the demo host through the guarded fetch. */
async function world(overrides: Partial<FakeX402Config> = {}, o: { who?: TestOwner; policy?: Policy; signal?: AbortSignal } = {}): Promise<World> {
  const fake = await startFakeX402({ latestLedger: tc.chain.currentLedger().sequence, ...overrides });
  const host = `${TEST_DEMO_HOST}:${fake.host.split(":")[1]}`;
  const payFetch = tc.usePayFetch({ allowHttpHost: host, transport: null, lookup: loopback });
  tc.ctx.x402Rpc = fake.rpcConfig;
  cleanup.push(() => fake.close(), () => payFetch.close());
  return { fake, url: `http://${host}/weather?city=Ankara`, tctx: toolContext(o.who, o.policy, o.signal) };
}

/** A transport that answers every pay request itself and records the URLs (no socket). */
function transport(respond: (url: URL) => Response = () => new Response("unexpected", { status: 500 })): string[] {
  const calls: string[] = [];
  const payFetch = tc.usePayFetch({
    transport: async (url) => {
      calls.push(url.href);
      return respond(url);
    },
  });
  cleanup.push(() => payFetch.close());
  return calls;
}

const response402 = (paymentRequired: unknown) =>
  new Response(JSON.stringify({ error: "payment required" }), {
    status: 402,
    headers: { "content-type": "application/json", "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(paymentRequired)).toString("base64") },
  });

const input = (url: string) => payTool.input.parse({ url, reason: "Weather for the user's trip" });

async function card(w: World): Promise<{ intent: PayIntent; facts: RequestFacts; step: BuiltStep }> {
  const { intent, facts } = await payTool.resolve(input(w.url), w.tctx);
  const step = await payTool.build(intent, 0, [], w.tctx);
  return { intent, facts, step };
}

function requestDecision(tctx: ToolContext, facts: RequestFacts): RequestDecision {
  return evaluate({
    phase: "request",
    tool: "pay",
    facts,
    owner: tctx.owner.address,
    policy: tctx.policy,
    grant: null,
    chain: null,
    caller: "0".repeat(64),
    usage: {},
    now: tc.clock.now(),
    registry: tc.ctx.registry,
  });
}

function effectsDecision(tctx: ToolContext, facts: RequestFacts, step: BuiltStep): Decision {
  return evaluate({
    phase: "effects",
    tool: "pay",
    facts,
    steps: [{ effects: step.effects }],
    owner: tctx.owner.address,
    policy: tctx.policy,
    grant: null,
    chain: null,
    caller: "0".repeat(64),
    usage: {},
    now: tc.clock.now(),
    registry: tc.ctx.registry,
  });
}

/** pera's auto signer as the pipeline would pass it; the owner's key stands in for Privy raw_sign. */
function autoSigner(who: TestOwner = owner): StepSigner & { requests: SigningRequest[] } {
  const inner = who.signer();
  return { mode: "auto", requests: inner.requests, sign: (r) => inner.sign(r) };
}

async function rejection(p: Promise<unknown>): Promise<{ code: string; details: Record<string, unknown> | undefined; message: string }> {
  try {
    await p;
  } catch (e) {
    if (!isPeraError(e)) throw e;
    return { code: e.code, details: e.details, message: e.message };
  }
  throw new Error("expected a PeraError");
}

/** Moves the clock (and so the FakeChain ledger) and the fake RPC's ledger together. */
function advanceLedgers(w: World, ledgers: number): void {
  tc.clock.advance(ledgers * 5_000);
  w.fake.config.latestLedger = tc.chain.currentLedger().sequence;
}

describe("pay input and request facts", () => {
  it("takes an absolute http(s) URL of at most 2048 characters and the reason", () => {
    const ok = (url: unknown, reason: unknown = "why") => payTool.input.safeParse({ url, reason }).success;
    expect(ok("https://demo.pera.test/api/stellar/weather")).toBe(true);
    expect(ok("http://demo.pera.test:4021/weather")).toBe(true);
    expect(ok("  https://demo.pera.test/w  ")).toBe(true);
    expect(ok(`https://demo.pera.test/${"a".repeat(2000)}`)).toBe(true);
    expect(ok(`https://demo.pera.test/${"a".repeat(2048)}`)).toBe(false);
    for (const bad of ["ftp://demo.pera.test/w", "demo.pera.test/w", "not a url", "", "javascript:alert(1)", 42]) expect(ok(bad)).toBe(false);
    expect(ok("https://demo.pera.test/w", "")).toBe(false);
    expect(payTool.input.safeParse({ url: "https://demo.pera.test/w" }).success).toBe(false);
  });

  it("advertises the URL to agents as a uri of at most 2048 characters", () => {
    const schema = z.toJSONSchema(payTool.input, { io: "input", target: "draft-2020-12", unrepresentable: "any" }) as { properties: Record<string, unknown>; required: string[] };
    expect(schema.properties["url"]).toEqual({ type: "string", format: "uri", maxLength: 2048 });
    expect(schema.required).toEqual(expect.arrayContaining(["url", "reason"]));
  });

  it("builds the request facts from the URL alone: lower-case punycode host, no offer, no request", () => {
    const calls = transport();
    expect(payTool.requestFacts(input("https://DEMO.Pera.TEST:8443/w?city=Ankara"), toolContext())).toEqual({
      tool: "pay",
      url: "https://demo.pera.test:8443/w?city=Ankara",
      host: "demo.pera.test",
      offer: null,
    });
    expect(payTool.requestFacts(input("https://bücher.example/a"), toolContext())).toMatchObject({ host: "xn--bcher-kva.example" });
    expect(calls).toHaveLength(0);
  });

  it("throws invalid_url for anything but an absolute http(s) URL", () => {
    const codeOf = (url: string): string | null => {
      try {
        payTool.requestFacts({ url, reason: "r" }, toolContext());
        return null;
      } catch (e) {
        return isPeraError(e) ? e.code : String(e);
      }
    };
    for (const url of ["notaurl", "ftp://demo.pera.test/w", "file:///etc/passwd", `https://demo.pera.test/${"a".repeat(2050)}`]) expect(codeOf(url)).toBe("invalid_url");
  });

  it("denies hosts outside payDomains in the request phase, before any request is sent", () => {
    const calls = transport();
    const tctx = toolContext();
    expect(tctx.policy.payDomains).toEqual([TEST_DEMO_HOST]);
    expect(tctx.policy.payPayees).toEqual([]);
    for (const url of ["https://evil.example/weather", "https://evildemo.pera.test/weather", "https://sub.demo.pera.test/weather", "https://demo.pera.test.evil.example/w"]) {
      const decision = requestDecision(tctx, payTool.requestFacts(input(url), tctx));
      expect(decision).toMatchObject({ verdict: "deny", rule: "pay_allowlist" });
    }
    expect(requestDecision(tctx, payTool.requestFacts(input("https://demo.pera.test/weather"), tctx))).toEqual({ verdict: "continue" });
    expect(calls).toHaveLength(0);
  });

  it("names the step and titles the card with the amount in USDC and the host", () => {
    const offer: PayOffer = { scheme: "exact", network: "stellar:testnet", asset: USDC.sac, amount: "100000", payTo: FAKE_PAY_TO, maxTimeoutSeconds: 60 };
    const intent: PayIntent = { url: "https://demo.pera.test/w", host: "demo.pera.test", offer, resource: null };
    expect(payTool.steps(intent)).toEqual(["payment"]);
    expect(payTool.cardTitle(intent)).toBe("Pay 0.01 USDC to demo.pera.test");
  });

  it("sizes the authorization window from maxTimeoutSeconds, never past 120 ledgers", () => {
    expect(authWindowLedgers(1)).toBe(13);
    expect(authWindowLedgers(60)).toBe(24);
    expect(authWindowLedgers(300)).toBe(72);
    expect(authWindowLedgers(86_400)).toBe(120);
  });
});

describe("pay resolve: one 402 read", () => {
  it("reads the exact stellar:testnet USDC offer into the intent and the facts", async () => {
    const w = await world();
    const { intent, facts } = await payTool.resolve(input(w.url), w.tctx);
    const offer = { scheme: "exact", network: "stellar:testnet", asset: USDC.sac, amount: "100000", payTo: FAKE_PAY_TO, maxTimeoutSeconds: 60 };
    expect(intent).toEqual({
      url: w.url,
      host: TEST_DEMO_HOST,
      offer,
      resource: { url: `${w.fake.base}/weather`, description: "Weather in Ankara", mimeType: "application/json" },
    });
    expect(facts).toEqual({ tool: "pay", url: w.url, host: TEST_DEMO_HOST, offer });
    expect(requestDecision(w.tctx, facts)).toEqual({ verdict: "continue" });
    expect(w.fake.stats).toMatchObject({ unpaid: 1, paid: 0 });
  });

  it("picks the first offer pera can pay when offers it cannot pay come first", async () => {
    const xlmOffer = { scheme: "exact", network: "stellar:testnet" as const, asset: XLM_SAC, amount: "5", payTo: OTHER_PAYEE, maxTimeoutSeconds: 60, extra: { areFeesSponsored: true } };
    const w = await world({ extraAccepts: [BASE_OFFER, xlmOffer] });
    const { intent } = await payTool.resolve(input(w.url), w.tctx);
    expect(intent.offer).toMatchObject({ network: "stellar:testnet", asset: USDC.sac, payTo: FAKE_PAY_TO });
  });

  it.each<[string, () => Promise<{ url: string; tctx: ToolContext; paid: () => number }>, string]>([
    [
      "another network",
      async () => {
        transport(() => response402({ x402Version: 2, resource: { url: "https://demo.pera.test/weather" }, accepts: [BASE_OFFER] }));
        return { url: "https://demo.pera.test/weather", tctx: toolContext(), paid: () => 0 };
      },
      "Network: eip155:84532.",
    ],
    [
      "another asset",
      async () => {
        const w = await world({ asset: XLM_SAC });
        return { url: w.url, tctx: w.tctx, paid: () => w.fake.stats.paid };
      },
      `Asset: ${XLM_SAC}.`,
    ],
    [
      "maxTimeoutSeconds 86400",
      async () => {
        const w = await world({ maxTimeoutSeconds: 86_400 });
        return { url: w.url, tctx: w.tctx, paid: () => w.fake.stats.paid };
      },
      "maxTimeoutSeconds: 86400.",
    ],
  ])("hands an offer on %s to the policy, which denies it (x402_offer_unsupported)", async (_name, setup, detail) => {
    const { url, tctx, paid } = await setup();
    const { intent, facts } = await payTool.resolve(input(url), tctx);
    const decision = requestDecision(tctx, facts);
    expect(decision).toMatchObject({ verdict: "deny", rule: "x402_offer_unsupported" });
    expect(decision.verdict === "deny" && decision.reason).toContain(detail);
    // Never built either, should anything get that far.
    expect((await rejection(payTool.build(intent, 0, [], tctx))).code).toBe("x402_offer_unsupported");
    expect(paid()).toBe(0);
  });

  it("fails with x402_not_402 and the status when the resource does not ask for payment", async () => {
    const w = await world({ free: true });
    expect(await rejection(payTool.resolve(input(w.url), w.tctx))).toMatchObject({ code: "x402_not_402", details: { status: 200 } });
    transport(() => new Response("gone", { status: 404 }));
    expect(await rejection(payTool.resolve(input("https://demo.pera.test/weather"), toolContext()))).toMatchObject({ code: "x402_not_402", details: { status: 404 } });
  });

  it.each<[string, (() => Promise<World>) | Response, string]>([
    ["no PAYMENT-REQUIRED header", () => world({ omitHeader: true }), "no_payment_required_header"],
    ["a header that is not base64 JSON", new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": "%%% not base64 %%%" } }), "invalid_payment_required"],
    ["x402 version 1", response402({ x402Version: 1, accepts: [] }), "unsupported_version"],
    ["no readable requirement", response402({ x402Version: 2, accepts: [{ scheme: "exact" }, "junk", { ...BASE_OFFER, amount: 10_000 }] }), "no_offers"],
    ["an empty accepts list", response402({ x402Version: 2, accepts: [] }), "no_offers"],
  ])("fails with x402_no_offer on %s", async (_name, answer, reason) => {
    let url = "https://demo.pera.test/weather";
    let tctx = toolContext();
    if (answer instanceof Response) {
      transport(() => answer);
    } else {
      const w = await answer();
      url = w.url;
      tctx = w.tctx;
    }
    expect(await rejection(payTool.resolve(input(url), tctx))).toMatchObject({ code: "x402_no_offer", details: { reason } });
  });

  it("fails with x402_fees_not_sponsored when the facilitator leaves the fee to the payer", async () => {
    const w = await world({ areFeesSponsored: false });
    expect((await rejection(payTool.resolve(input(w.url), w.tctx))).code).toBe("x402_fees_not_sponsored");
  });

  it("blocks a listed host that resolves to a private address; nothing is sent", async () => {
    const calls: string[] = [];
    const payFetch = tc.usePayFetch({
      allowHttpHost: null,
      lookup: async () => [{ address: "10.1.2.3", family: 4 }],
      transport: async (url) => {
        calls.push(url.href);
        return new Response(null, { status: 402 });
      },
    });
    cleanup.push(() => payFetch.close());
    const tctx = toolContext();
    const facts = payTool.requestFacts(input("https://demo.pera.test/weather"), tctx);
    expect(requestDecision(tctx, facts)).toEqual({ verdict: "continue" });
    expect(await rejection(payTool.resolve(input("https://demo.pera.test/weather"), tctx))).toMatchObject({ code: "pay_url_blocked", details: { stage: "connect" } });
    expect(calls).toHaveLength(0);
  });
});

describe("pay build: the card", () => {
  it("opens the card from the offer: one auth entry's effects, the summary and staleAt", async () => {
    const w = await world({ maxTimeoutSeconds: 300 });
    const ledger = tc.chain.currentLedger().sequence;
    const before = tc.chain.simulations.length;
    const { intent, step } = await card(w);
    const o = owner.wallet.address;

    expect(step.label).toBe("payment");
    expect(step.warnings).toEqual([]);
    // The offer's whole window; signatureDeadline keeps its last 60 s for the settlement.
    expect(step.staleAt).toBe(tc.clock.now() + 300_000);
    expect(step.effects).toMatchObject({
      kind: "auth_entry",
      network: "stellar:testnet",
      source: o,
      feeSource: null,
      declaredFee: null,
      ops: [],
      authExpirations: [ledger + 72],
      fullyDecoded: true,
      outflows: [{ asset: USDC.sac, amount: "100000", counterparty: FAKE_PAY_TO, source: "auth_tree" }],
      calls: [{ contract: USDC.sac, fn: "transfer", authorizedByOwner: true, depth: 0 }],
    });
    expect(step.effects.allowances).toEqual([]);
    expect(step.summary).toEqual([
      { label: "URL", value: w.url, href: w.url },
      { label: "Host", value: TEST_DEMO_HOST },
      { label: "Pay to", value: FAKE_PAY_TO, href: `https://stellar.expert/explorer/testnet/account/${FAKE_PAY_TO}` },
      { label: "Amount", value: "0.01 USDC" },
      { label: "Network", value: "stellar:testnet" },
      { label: "Expires", value: "300 s after signing (at most 72 ledgers)" },
    ]);
    expect(payTool.cardTitle(intent)).toBe("Pay 0.01 USDC to demo.pera.test");

    // The wallet check simulated the owner's own transfer to the payee.
    expect(tc.chain.simulations).toHaveLength(before + 1);
    const op = tc.chain.simulations.at(-1)!.tx.operations[0]!;
    expect(op.type).toBe("invokeHostFunction");
    const call = op.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeInvokeContract" ? op.func.invokeContract : null;
    expect(call && Address.fromScAddress(call.contractAddress).toString()).toBe(USDC.sac);
    expect(call?.functionName.toStringStrict()).toBe("transfer");
    expect(call?.args.map((a) => (a.type === "scvAddress" ? Address.fromScAddress(a.address).toString() : a.type))).toEqual([o, FAKE_PAY_TO, "scvI128"]);
    // Nothing was signed while building.
    expect(w.fake.stats.paid).toBe(0);
  });

  it("gives the owner maxTimeoutSeconds − 60 s to sign: staleAt is the offer's window, the signing margin comes off once", async () => {
    const w = await world({ maxTimeoutSeconds: 120 });
    const { step } = await card(w);
    const now = tc.clock.now();
    expect(step.staleAt).toBe(now + 120_000);
    expect(signatureDeadline(new Date(now), new Date(step.staleAt!)).getTime()).toBe(now + 60_000);
  });

  it("decodes the expected authorization back to exactly the offer's transfer", () => {
    const offer: PayOffer = { scheme: "exact", network: "stellar:testnet", asset: USDC.sac, amount: "123", payTo: OTHER_PAYEE, maxTimeoutSeconds: 60 };
    const entry = xdr.SorobanAuthorizationEntry.fromXdr(expectedAuthEntry(owner.wallet.address, offer, 4242), "base64");
    expect(entry.credentials.type).toBe("sorobanCredentialsAddress");
    expect(entry.rootInvocation.subInvocations).toHaveLength(0);
  });

  it("still opens the card when the wallet cannot pay: outflow read from the call, funding warning, never allowed", async () => {
    const w = await world();
    cleanup.push(tc.chain.simulateCall(USDC.sac, "transfer", { error: "HostError: Error(Contract, #13)" }));
    const { facts, step } = await card(w);
    expect(step.warnings).toEqual([NOT_ENOUGH_USDC]);
    expect(step.effects).toMatchObject({ kind: "transaction", soroban: true, simulated: false, fullyDecoded: false, source: owner.wallet.address });
    expect(step.effects.outflows).toContainEqual(expect.objectContaining({ asset: USDC.sac, amount: "100000", counterparty: FAKE_PAY_TO }));
    expect(step.effects.notes.join(" ")).toContain("the simulation failed: HostError: Error(Contract, #13)");
    expect(step.summary).toContainEqual({ label: "Amount", value: "0.01 USDC" });
    expect(effectsDecision(w.tctx, facts, step).verdict).toBe("ask");
  });

  it("opens the same card for an owner whose account does not exist yet", async () => {
    const unfunded = await tc.createOwner({ fund: false });
    const w = await world({}, { who: unfunded });
    const { step } = await card(w);
    expect(step.warnings).toEqual([NOT_ENOUGH_USDC]);
    expect(step.effects).toMatchObject({ kind: "transaction", simulated: false, fullyDecoded: false, source: unfunded.wallet.address });
    expect(step.effects.outflows).toContainEqual(expect.objectContaining({ asset: USDC.sac, amount: "100000", counterparty: FAKE_PAY_TO }));
    expect(step.effects.notes.join(" ")).toContain("not simulated");
  });

  it("refuses to build an offer pera does not pay, or a step other than 0", async () => {
    const tctx = toolContext();
    const offer: PayOffer = { scheme: "exact", network: "stellar:testnet", asset: USDC.sac, amount: "100000", payTo: FAKE_PAY_TO, maxTimeoutSeconds: 60 };
    const intent: PayIntent = { url: "https://demo.pera.test/w", host: TEST_DEMO_HOST, offer, resource: null };
    // The policy only checks that a payee is there; the builder needs a real address.
    for (const bad of [{ payTo: "merchant" }, { maxTimeoutSeconds: 0.5 }, { asset: XLM_SAC }, { amount: "0" }]) {
      expect((await rejection(payTool.build({ ...intent, offer: { ...offer, ...bad } }, 0, [], tctx))).code).toBe("x402_offer_unsupported");
    }
    expect((await rejection(payTool.build(intent, 1, [], tctx))).code).toBe("invalid_step");
  });
});

describe("pay and the policy", () => {
  it("case 2: 0.01 USDC against a 0.001 USDC per-call cap is denied in both phases; nothing is signed", async () => {
    const base = deploymentDefaultPolicy(tc.ctx);
    const policy: Policy = { ...base, perCall: { ...base.perCall, [USDC.sac]: "10000" } };
    const w = await world({ amount: "100000" }, { policy });
    const { facts, step } = await card(w);
    expect(requestDecision(w.tctx, facts)).toMatchObject({ verdict: "deny", rule: "cap.per_call" });
    expect(effectsDecision(w.tctx, facts, step)).toMatchObject({ verdict: "deny", rule: "cap.per_call" });
    expect(w.fake.stats.paid).toBe(0);
  });

  describe("inside an active auto grant", () => {
    let granted: TestOwner;
    let caller: string;

    beforeAll(async () => {
      granted = await tc.createOwner({ usdc: "1000000000" });
      const agent = await tc.createAgent(granted.userId);
      caller = agent.caller.tokenHash;
      await activateTestGrant(tc, granted, { autoTools: ["pay"], agentTokenHashes: [caller] });
    });

    async function autoDecision(tctx: ToolContext, facts: RequestFacts, step: BuiltStep): Promise<Decision> {
      const [grant, chain, usage] = await Promise.all([loadGrantState(tc.ctx, granted.userId), readChainState(tc.ctx, granted.wallet), loadUsage(tc.ctx, granted.userId)]);
      return evaluate({ phase: "effects", tool: "pay", facts, steps: [{ effects: step.effects }], owner: granted.wallet.address, policy: tctx.policy, grant, chain, caller, usage, now: tc.clock.now(), registry: tc.ctx.registry });
    }

    it("allows the payment to the demo host (grant_allow)", async () => {
      const w = await world({}, { who: granted, policy: await loadPolicy(tc.ctx, granted.userId) });
      const { facts, step } = await card(w);
      expect(await autoDecision(w.tctx, facts, step)).toMatchObject({ verdict: "allow", rule: "grant_allow" });
    });

    it("asks instead when the wallet cannot pay (simulation_failed)", async () => {
      const w = await world({}, { who: granted, policy: await loadPolicy(tc.ctx, granted.userId) });
      cleanup.push(tc.chain.simulateCall(USDC.sac, "transfer", { error: "HostError: Error(Contract, #10)" }));
      const { facts, step } = await card(w);
      expect(await autoDecision(w.tctx, facts, step)).toMatchObject({ verdict: "ask", rule: "simulation_failed" });
    });
  });
});

describe("pay execute: the payment", () => {
  it("pays through the owner's signer: one auth entry signed, the settlement recorded, the body marked untrusted", async () => {
    const w = await world();
    const ledger = w.fake.config.latestLedger;
    const { intent, step } = await card(w);
    const signer = owner.signer();
    const outcome = await step.execute(signer);
    const data = JSON.stringify({ city: "Ankara", tempC: 21 });

    expect(outcome).toEqual({
      status: "succeeded",
      chainTxs: [{ network: "stellar:testnet", hash: FAKE_SETTLEMENT_TX, kind: "x402_settlement", status: "succeeded" }],
      result: {
        http_status: 200,
        content_type: "application/json",
        body: { untrusted: true, encoding: "utf8", data, bytes: Buffer.byteLength(data), truncated: false },
        truncated: false,
        settlement_tx: FAKE_SETTLEMENT_TX,
        explorer: txExplorerUrl(FAKE_SETTLEMENT_TX),
      },
    } satisfies StepOutcome);

    // One signature, over the hash of the preimage, which is the hash the browser recomputes.
    expect(signer.requests).toHaveLength(1);
    const req = signer.requests[0]!;
    if (req.kind !== "auth_entry") throw new Error("expected an auth_entry request");
    expect(req.entryXdr).toBeUndefined();
    expect(req.hashHex).toBe(createHash("sha256").update(Buffer.from(req.preimageXdr, "base64")).digest("hex"));
    expect(req.validUntilLedger).toBe(ledger + 12);
    expect(w.fake.payments).toEqual([expect.objectContaining({ owner: owner.wallet.address, payTo: FAKE_PAY_TO, amount: "100000", preimageHashHex: req.hashHex, expiration: ledger + 12 })]);
    expect(w.fake.stats).toMatchObject({ unpaid: 2, paid: 1 });

    expect(payTool.finish(intent, [outcome], w.tctx)).toEqual({ status: "succeeded", result: outcome.result });
  });

  it("keeps a paid body with NUL characters storable: U+0000 becomes U+FFFD in the stored text", async () => {
    const paid = "sunny\u0000day";
    const w = await world({ paidBody: paid, paidContentType: "text/plain" });
    const { step } = await card(w);
    const outcome = await step.execute(owner.signer());
    expect(outcome).toMatchObject({
      status: "succeeded",
      result: { content_type: "text/plain", body: { untrusted: true, encoding: "utf8", data: "sunny\uFFFDday", bytes: Buffer.byteLength(paid), truncated: false } },
    });
    // Postgres jsonb refuses \u0000: the outcome as the tool returns it goes in as it is.
    const [row] = await tc.db.query<{ data: string }>("select ($1::jsonb #>> '{body,data}') as data", [JSON.stringify(outcome.result)]);
    expect(row?.data).toBe("sunny\uFFFDday");
  });

  it("auto never signs past the expiry the policy evaluated at build", async () => {
    const w = await world();
    const first = await card(w);
    advanceLedgers(w, 6);
    expect((await first.step.execute(autoSigner())).status).toBe("succeeded");

    const second = await card(w);
    advanceLedgers(w, 13);
    const signer = autoSigner();
    const outcome = await second.step.execute(signer);
    expect(outcome).toMatchObject({ status: "failed", chainTxs: [], error: { code: "x402_guard" } });
    expect(outcome.error?.message).toContain("expires at ledger");
    expect(signer.requests).toHaveLength(0);
    expect(w.fake.stats.paid).toBe(1);
  });

  it("ask starts the window at the current ledger, so a card approved minutes later still pays", async () => {
    const w = await world();
    const { step } = await card(w);
    advanceLedgers(w, 24);
    const signer = owner.signer();
    expect((await step.execute(signer)).status).toBe("succeeded");
    expect(signer.requests[0]).toMatchObject({ kind: "auth_entry", validUntilLedger: w.fake.config.latestLedger + 12 });
  });

  it.each<[string, Partial<FakeX402Config>]>([
    ["a higher amount", { amount: "100001" }],
    ["another payee", { payTo: OTHER_PAYEE }],
    ["a longer window", { maxTimeoutSeconds: 120 }],
  ])("fails when the offer changed to %s between card and payment; nothing is signed or sent", async (_name, change) => {
    const w = await world();
    const { step } = await card(w);
    Object.assign(w.fake.config, change);
    const signer = owner.signer();
    expect(await step.execute(signer)).toMatchObject({ status: "failed", chainTxs: [], result: null, error: { code: "x402_offer_changed" } });
    expect(signer.requests).toHaveLength(0);
    expect(w.fake.stats.paid).toBe(0);
  });

  it.each<[string, (inv: xdr.SorobanAuthorizedInvocation) => xdr.SorobanAuthorizedInvocation, string]>([
    ["another amount", (inv) => withArgs(inv, (args) => [args[0]!, args[1]!, nativeToScVal(100001n, { type: "i128" })]), "transfer amount differs from the offer"],
    ["another payee", (inv) => withArgs(inv, (args) => [args[0]!, new Address(OTHER_PAYEE).toScVal(), args[2]!]), "transfer is not to the offer's payee"],
    ["a sub-invocation", (inv) => new xdr.SorobanAuthorizedInvocation({ function: inv.function, subInvocations: [inv] }), "the authorization covers further calls"],
  ])("refuses an authorization for %s: no signature, nothing sent", async (_name, tamper, message) => {
    const w = await world({ tamper });
    const { step } = await card(w);
    const signer = owner.signer();
    const outcome = await step.execute(signer);
    expect(outcome).toMatchObject({ status: "failed", chainTxs: [], error: { code: "x402_guard" } });
    expect(outcome.error?.message).toContain(message);
    expect(signer.requests).toHaveLength(0);
    expect(w.fake.stats.paid).toBe(0);
  });

  it("the guard refuses a preimage for another network, amount or payee before the step signer sees it", async () => {
    const offer: PayOffer = { scheme: "exact", network: "stellar:testnet", asset: USDC.sac, amount: "100000", payTo: FAKE_PAY_TO, maxTimeoutSeconds: 60 };
    const o = owner.wallet.address;
    const signer = owner.signer();
    const preimage = (over: Partial<PayOffer>, passphrase: string) =>
      buildAuthorizationEntryPreimage(xdr.SorobanAuthorizationEntry.fromXdr(expectedAuthEntry(o, { ...offer, ...over }, 1010), "base64"), 1010, passphrase).toXdr("base64");

    for (const [over, passphrase, check] of [
      [{}, Networks.PUBLIC, "network"],
      [{ amount: "100001" }, Networks.TESTNET, "amount"],
      [{ payTo: OTHER_PAYEE }, Networks.TESTNET, "to"],
    ] as const) {
      const signing = paySigning(o, offer, 1100, signer);
      expect(await rejection(signing.signer.signAuthEntry(preimage(over, passphrase)))).toMatchObject({ code: "x402_guard", details: { check } });
      expect(signing.refusal).toBeNull();
    }
    expect(signer.requests).toHaveLength(0);

    // The exact transfer on testnet passes, reaches the step signer once and comes back verified.
    const signing = paySigning(o, offer, 1100, signer);
    const signed = await signing.signer.signAuthEntry(preimage({}, Networks.TESTNET));
    expect(signed.signerAddress).toBe(o);
    expect(signer.requests).toEqual([expect.objectContaining({ kind: "auth_entry", validUntilLedger: 1010 })]);
    expect(signing.expirationLedger).toBe(1010);
  });

  it("returns unknown when the paid request gets no answer: the payment may have gone through", async () => {
    const w = await world({ maxTimeoutSeconds: 1, paidDelayMs: 3_000 });
    const { step } = await card(w);
    const signer = owner.signer();
    const outcome = await step.execute(signer);
    const expiration = w.fake.config.latestLedger + 1;
    expect(outcome).toMatchObject({
      status: "unknown",
      chainTxs: [],
      result: { settlement_tx: null, reason: "pay_timeout", valid_until_ledger: expiration, authorization: signedAuthorization(signer.requests[0], expiration) },
      error: { code: "payment_unknown" },
      unsubmitted: { kind: "x402", hash: null, validUntil: null },
    });
    expect(outcome.error?.message).toContain("may have gone through");
    expect(outcome.error?.message).toContain("pera checks the chain");
    // The resource did receive the signed authorization.
    expect(w.fake.payments).toHaveLength(1);
  });

  it.each(["addressV2", "address"] as const)("returns unknown, not failed, when the settlement is refused after the authorization left pera (%s credentials)", async (credentials) => {
    const w = await world({ rejectPayment: true, credentials });
    const { step } = await card(w);
    const signer = owner.signer();
    const outcome = await step.execute(signer);
    const expiration = w.fake.config.latestLedger + 12;
    expect(outcome).toMatchObject({
      status: "unknown",
      chainTxs: [],
      // What identifies the payment on chain, as the owner's signer saw it: resolveUnknown looks the settlement up by it.
      result: { http_status: 402, settlement_tx: null, explorer: null, body: { untrusted: true }, valid_until_ledger: expiration, authorization: signedAuthorization(signer.requests[0], expiration) },
      error: { code: "x402_settlement_unconfirmed" },
      unsubmitted: { kind: "x402", hash: null, validUntil: null },
    });
    expect(outcome.error?.message).toContain("settlement refused: rejected");
    expect(w.fake.stats.paid).toBe(1);
  });

  it("rethrows the guard's refusal of the payment's own 402 read (pay_url_blocked): nothing is signed, so the pipeline denies it", async () => {
    const url = "https://demo.pera.test/weather";
    const offer = { scheme: "exact", network: "stellar:testnet", asset: USDC.sac, amount: "100000", payTo: FAKE_PAY_TO, maxTimeoutSeconds: 60, extra: { areFeesSponsored: true } };
    let reads = 0;
    // The card's read gets the 402; the payment's own read, a redirect.
    const calls = transport(() => (++reads >= 2 ? new Response(null, { status: 302, headers: { location: "http://10.0.0.8/" } }) : response402({ x402Version: 2, resource: { url }, accepts: [offer] })));
    const tctx = toolContext();
    const { intent } = await payTool.resolve(input(url), tctx);
    const step = await payTool.build(intent, 0, [], tctx);
    const signer = owner.signer();
    expect(await rejection(step.execute(signer))).toMatchObject({ code: "pay_url_blocked", details: { stage: "response", reason: "redirect" } });
    expect(signer.requests).toHaveLength(0);
    expect(calls).toHaveLength(2);
  });

  it("returns unknown when the paid request is answered with a redirect: the authorization already left pera", async () => {
    const w = await world({ paidRedirect: true });
    const { step } = await card(w);
    const signer = owner.signer();
    const outcome = await step.execute(signer);
    expect(outcome).toMatchObject({
      status: "unknown",
      result: { settlement_tx: null, authorization: signedAuthorization(signer.requests[0], w.fake.config.latestLedger + 12) },
      error: { code: "payment_unknown" },
      unsubmitted: { kind: "x402", hash: null, validUntil: null },
    });
    expect(w.fake.payments).toHaveLength(1);
  });

  it("fails with x402_not_402 when the resource stops asking for payment; nothing is signed", async () => {
    const w = await world();
    const { step } = await card(w);
    w.fake.config.free = true;
    const signer = owner.signer();
    expect(await step.execute(signer)).toMatchObject({ status: "failed", chainTxs: [], error: { code: "x402_not_402" } });
    expect(signer.requests).toHaveLength(0);
  });

  it("fails with x402_trustline_missing when the payment cannot be built; nothing is signed", async () => {
    const w = await world({ simulationError: "trustline" });
    const { step } = await card(w);
    const signer = owner.signer();
    expect(await step.execute(signer)).toMatchObject({ status: "failed", error: { code: "x402_trustline_missing" } });
    expect(signer.requests).toHaveLength(0);
    expect(w.fake.stats.paid).toBe(0);
  });

  it("rethrows the step signer's refusal; nothing is sent", async () => {
    const w = await world();
    const { step } = await card(w);
    const refusing: StepSigner = {
      mode: "ask",
      sign: async () => {
        throw new PeraError("signature_cancelled", "The owner rejected the signing request.");
      },
    };
    expect((await rejection(step.execute(refusing))).code).toBe("signature_cancelled");
    expect(w.fake.stats.paid).toBe(0);
  });

  it("sends nothing once the operation is abandoned", async () => {
    const abort = new AbortController();
    const w = await world({}, { signal: abort.signal });
    const { step } = await card(w);
    abort.abort();
    const signer = owner.signer();
    expect(await step.execute(signer)).toMatchObject({ status: "failed", error: { code: "pay_aborted" } });
    expect(signer.requests).toHaveLength(0);
    expect(w.fake.stats).toMatchObject({ unpaid: 1, paid: 0 });
  });
});

/** The authorization an unknown outcome should keep: the owner's transfer of the fake's offer, with the nonce of the preimage `req` carried. */
function signedAuthorization(req: SigningRequest | undefined, expiration: number) {
  if (req?.kind !== "auth_entry") throw new Error("expected an auth_entry request");
  const preimage = xdr.HashIdPreimage.fromXdr(req.preimageXdr, "base64");
  let body: xdr.HashIdPreimageSorobanAuthorization | xdr.HashIdPreimageSorobanAuthorizationWithAddress;
  if (preimage.type === "envelopeTypeSorobanAuthorizationWithAddress") body = preimage.sorobanAuthorizationWithAddress;
  else if (preimage.type === "envelopeTypeSorobanAuthorization") body = preimage.sorobanAuthorization;
  else throw new Error(`unexpected preimage ${preimage.type}`);
  expect(body.signatureExpirationLedger).toBe(expiration);
  return { owner: owner.wallet.address, asset: USDC.sac, pay_to: FAKE_PAY_TO, amount: "100000", nonce: body.nonce.toString(), expiration_ledger: expiration };
}

function withArgs(inv: xdr.SorobanAuthorizedInvocation, change: (args: xdr.ScVal[]) => xdr.ScVal[]): xdr.SorobanAuthorizedInvocation {
  const call = (inv.function as xdr.SorobanAuthorizedFunctionContractFn).contractFn;
  const changed = new xdr.InvokeContractArgs({ contractAddress: call.contractAddress, functionName: call.functionName, args: change([...call.args]) });
  return new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(changed), subInvocations: inv.subInvocations });
}
