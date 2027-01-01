import { PeraError, USDC, XLM_SAC, fromStroops } from "@pera/core";
import { stellarTxUrl } from "@pera/core/explorer";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { defaultPolicy, evaluate, type GrantRules, type RequestFacts } from "@pera/policy";
import { assemble, attachSignature, txHashHex } from "@pera/stellar";
import { computeDestMin, createRequestQueue, createSoroswapClient, SOROSWAP_MAX_INCLUSION_FEE, type FetchFn } from "@pera/swap";
import {
  OTHER_CONTRACT,
  PAIR,
  STRANGER,
  addressVal,
  classicTx,
  contractCall,
  i128Val,
  invocation,
  quoteRouterBody,
  swapArgs,
  type FakeReply,
} from "@pera/swap/testing";
import { Account, Asset, Networks, Operation, StrKey, TransactionBuilder, scValToNative, xdr, type Transaction } from "@stellar/stellar-sdk";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  TESTNET_USDC,
  TEST_SOROSWAP_AGGREGATOR,
  TEST_SOROSWAP_ROUTER,
  activateTestGrant,
  buildSimulation,
  buildTestContext,
  sacTransferEvent,
  sep41TransferEvent,
  type PathPaymentRequest,
  type TestContext,
  type TestOwner,
} from "../testing";
import { swapTool } from "./swap";
import type { ClassicIntent, SoroswapIntent, SwapIntent } from "./swap-intent";
import type { AgentCaller, BuiltStep, SigningRequest, StepOutcome, StepSigner, ToolContext } from "./types";

/** Soroswap's testnet USDC: a SEP-41 token with no classic form (only Soroswap pools trade it). */
const SUSDC = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";
const ROUTER_FN = "swap_exact_tokens_for_tokens";
const AGGREGATOR_FN = "swap_exact_in";
/** minResourceFee of the fake Soroswap simulations (assembled into the XDR and returned by the read-only one). */
const RESOURCE_FEE = 60_000n;
const ONE_XLM = 10_000_000n;
/** The recorded router quote: 1 XLM → 0.1226363 Soroswap USDC. */
const rate = (amountIn: bigint): bigint => (amountIn * 1_226_363n) / ONE_XLM;
/** 1 XLM → 2.3752475 Circle USDC (the recorded strict-send rate), for Soroswap pools of Circle USDC too. */
const usdcRate = (amountIn: bigint): bigint => (amountIn * 23_752_475n) / ONE_XLM;
/** 1 XLM → 2.3752475 Circle USDC on the SDEX (the recorded strict-send rate). */
const XLM_USDC_PATH = { sourceAsset: Asset.native(), sourceAmount: "10000000", destAsset: TESTNET_USDC, destinationAmount: "23752475", path: [] as Asset[] };

let tc: TestContext;
let opSeq = 0;
const cleanups: (() => void)[] = [];

beforeAll(async () => {
  tc = await buildTestContext();
  // Pool liquidity the fake router hands out.
  tc.chain.setTokenBalance(SUSDC, PAIR, 10n ** 15n);
  tc.chain.setTokenBalance(SUSDC, TEST_SOROSWAP_AGGREGATOR, 10n ** 15n);
  tc.chain.setTokenBalance(USDC.sac, PAIR, 10n ** 15n);
  tc.chain.setTokenBalance(XLM_SAC, PAIR, 10n ** 15n);
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => tc?.close());
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  tc.useSoroswap(false);
  tc.chain.setStrictSendPaths([]);
});

const nowSec = (): number => Math.floor(tc.clock.now() / 1000);

function toolContext(owner: TestOwner, signal: AbortSignal = new AbortController().signal): ToolContext {
  return { app: tc.ctx, owner: owner.wallet, operationId: `op-swap-${++opSeq}`, policy: defaultPolicy(), signal };
}

const input = (fields: Record<string, unknown>) => swapTool.input.parse({ reason: "rebalance for the demo", ...fields });

function soroswap(intent: SwapIntent): SoroswapIntent {
  if (intent.route !== "soroswap") throw new Error(`expected the soroswap route, got ${intent.route}`);
  return intent;
}

function classic(intent: SwapIntent): ClassicIntent {
  if (intent.route !== "classic") throw new Error(`expected the classic route, got ${intent.route}`);
  return intent;
}

async function rejection(p: Promise<unknown>): Promise<PeraError> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  if (!(e instanceof PeraError)) throw new Error(`expected a PeraError, got ${String(e)}`);
  return e;
}

// ── Fake Soroswap API ─────────────────────────────────────────────────────

type QuoteBody = { assetIn: string; assetOut: string; amount: string; slippageBps: number };
type BuildBody = { quote: { assetIn: string; assetOut: string; amountIn: string; otherAmountThreshold: string; platform: string }; from: string };

/** POST /quote answer for any request: amountOut from `out`, otherAmountThreshold at exactly the requested slippage. */
function quoteReply(body: unknown, out: (amountIn: bigint) => bigint = rate, platform: "router" | "aggregator" = "router"): FakeReply {
  const b = body as QuoteBody;
  const amountOut = out(BigInt(b.amount));
  const minOut = computeDestMin(amountOut, b.slippageBps).toString();
  const path = [b.assetIn, b.assetOut];
  return {
    status: 201,
    body: {
      ...quoteRouterBody(),
      assetIn: b.assetIn,
      assetOut: b.assetOut,
      amountIn: b.amount,
      amountOut: amountOut.toString(),
      otherAmountThreshold: minOut,
      platform,
      rawTrade: { amountIn: b.amount, amountOutMin: minOut, path },
      routePlan: [{ swapInfo: { protocol: "soroswap", path }, percent: "100" }],
    },
  };
}

type SwapXdrOptions = {
  kind?: "router" | "aggregator";
  recipient?: string;
  contract?: string;
  source?: string;
  /** Added to the quoted minimum in the call's amount_out_min (negative: below the quote). */
  minOutDelta?: bigint;
  /** Unix seconds; 0 for no upper bound. Default now + 180. */
  maxTime?: number;
  /** Inclusion bid in stroops. Default 100. */
  inclusionFee?: bigint;
};

/** A Soroswap-shaped swap the way /quote/build returns it: the owner's next sequence, source-account auth, simulated and assembled. */
function soroswapXdr(p: { owner: string; tokenIn: string; tokenOut: string; amountIn: bigint; minOut: bigint } & SwapXdrOptions): string {
  const kind = p.kind ?? "router";
  const contract = p.contract ?? (kind === "router" ? TEST_SOROSWAP_ROUTER : TEST_SOROSWAP_AGGREGATOR);
  const fn = kind === "router" ? ROUTER_FN : AGGREGATOR_FN;
  const source = p.source ?? p.owner;
  const args = swapArgs({ kind, owner: p.owner, recipient: p.recipient ?? p.owner, tokenIn: p.tokenIn, tokenOut: p.tokenOut, amountIn: p.amountIn, minOut: p.minOut + (p.minOutDelta ?? 0n) });
  const call = contractCall(contract, fn, args);
  const pull = invocation(contractCall(p.tokenIn, "transfer", [addressVal(p.owner), addressVal(kind === "router" ? PAIR : contract), i128Val(p.amountIn)]));
  const auth = new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: invocation(call, [pull]) });
  const op = Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(call), auth: [auth] });
  const sequence = (tc.chain.sequenceOf(source) ?? 0n).toString();
  const raw = TransactionBuilder.fromXDR(classicTx({ source, ops: [op], sequence, maxTime: p.maxTime ?? nowSec() + 180 }), Networks.TESTNET) as Transaction;
  const built = assemble(raw, buildSimulation({ minResourceFee: RESOURCE_FEE }, tc.chain.currentLedger().sequence)).toXDR();
  if (p.inclusionFee === undefined) return built;
  const envelope = xdr.TransactionEnvelope.fromXDR(built, "base64");
  if (envelope.type !== "envelopeTypeTx") throw new Error("expected a v1 envelope");
  const { sourceAccount, seqNum, cond, memo, operations, ext } = envelope.v1.tx;
  const tx = new xdr.Transaction({ sourceAccount, fee: Number(RESOURCE_FEE + p.inclusionFee), seqNum, cond, memo, operations, ext });
  return xdr.TransactionEnvelope.envelopeTypeTx(new xdr.TransactionV1Envelope({ tx, signatures: [] })).toXDR("base64");
}

/** POST /quote/build answer built from the quote sent back, for `from`. */
function buildReply(body: unknown, opts: SwapXdrOptions = {}): FakeReply {
  const b = body as BuildBody;
  const kind = opts.kind ?? (b.quote.platform === "aggregator" ? "aggregator" : "router");
  const envelope = soroswapXdr({
    owner: b.from,
    tokenIn: b.quote.assetIn,
    tokenOut: b.quote.assetOut,
    amountIn: BigInt(b.quote.amountIn),
    minOut: BigInt(b.quote.otherAmountThreshold),
    ...opts,
    kind,
  });
  return { status: 201, body: { xdr: envelope } };
}

/** The owner's unsigned changeTrust as Soroswap's 428 carries it. */
function changeTrustXdr(owner: string, asset: Asset, opts: { maxTime?: number; source?: string } = {}): string {
  const source = opts.source ?? owner;
  return classicTx({ source, ops: [Operation.changeTrust({ asset })], sequence: (tc.chain.sequenceOf(source) ?? 0n).toString(), maxTime: opts.maxTime ?? nowSec() + 180 });
}

function trustlineRequired(actionData: Record<string, string>, action = "CREATE_TRUSTLINE"): FakeReply {
  return { status: 428, body: { action, message: "Trustline required", actionData } };
}

type Market = {
  quote?: (body: unknown) => FakeReply;
  build?: (body: unknown) => FakeReply;
  out?: (amountIn: bigint) => bigint;
};

function useMarket(m: Market = {}) {
  return tc.useSoroswap({ quote: m.quote ?? ((body) => quoteReply(body, m.out)), build: m.build ?? ((body) => buildReply(body)) })!;
}

// ── Fake pools on the chain ───────────────────────────────────────────────

function transferEvent(token: string, from: string, to: string, amount: bigint): string {
  if (token === XLM_SAC) return sacTransferEvent("XLM", from, to, amount);
  if (token === USDC.sac) return sacTransferEvent("USDC", from, to, amount);
  return sep41TransferEvent(token, from, to, amount);
}

/** Reads a router or aggregator swap call the way the contracts do. */
function swapCall(fn: string, args: xdr.ScVal[]): { tokenIn: string; tokenOut: string; amountIn: bigint; to: string; pool: string } {
  if (fn === ROUTER_FN) {
    const path = scValToNative(args[2]!) as string[];
    return { tokenIn: path[0]!, tokenOut: path[path.length - 1]!, amountIn: BigInt(scValToNative(args[0]!) as bigint), to: scValToNative(args[3]!) as string, pool: PAIR };
  }
  return {
    tokenIn: scValToNative(args[1]!) as string,
    tokenOut: scValToNative(args[3]!) as string,
    amountIn: BigInt(scValToNative(args[2]!) as bigint),
    to: scValToNative(args[0]!) as string,
    pool: TEST_SOROSWAP_AGGREGATOR,
  };
}

/** The router (and aggregator) on the FakeChain: simulation events and the transfers a submission applies. */
function pools(opts: { out?: (amountIn: bigint) => bigint; simulatedOut?: (amountIn: bigint) => bigint; simulation?: { error: string } } = {}): void {
  const out = opts.out ?? rate;
  for (const [contract, fn] of [
    [TEST_SOROSWAP_ROUTER, ROUTER_FN],
    [TEST_SOROSWAP_AGGREGATOR, AGGREGATOR_FN],
  ] as const) {
    cleanups.push(
      tc.chain.simulateCall(contract, fn, (args, tx) => {
        if (opts.simulation) return opts.simulation;
        const c = swapCall(fn, args);
        const got = (opts.simulatedOut ?? out)(c.amountIn);
        return { events: [transferEvent(c.tokenIn, tx.source, c.pool, c.amountIn), transferEvent(c.tokenOut, c.pool, c.to, got)], minResourceFee: RESOURCE_FEE };
      }),
    );
    cleanups.push(
      tc.chain.onInvoke(contract, fn, (args, tx) => {
        const c = swapCall(fn, args);
        return {
          transfers: [
            { token: c.tokenIn, from: tx.source, to: c.pool, amount: c.amountIn },
            { token: c.tokenOut, from: c.pool, to: c.to, amount: out(c.amountIn) },
          ],
        };
      }),
    );
  }
}

/** Consumes one sequence number of the owner with a signed no-op transaction. */
async function moveSequence(owner: TestOwner): Promise<void> {
  const seq = tc.chain.sequenceOf(owner.wallet.address)!;
  const envelope = new TransactionBuilder(new Account(owner.wallet.address, seq.toString()), { fee: "100", networkPassphrase: Networks.TESTNET, timebounds: { minTime: 0, maxTime: nowSec() + 60 } })
    .addOperation(Operation.bumpSequence({ bumpTo: (seq + 1n).toString() }))
    .build()
    .toXDR();
  const result = await tc.chain.submit(attachSignature(envelope, owner.wallet.address, owner.sign(txHashHex(envelope))));
  expect(result.status).toBe("success");
}

/** A signer that records the request and refuses, so nothing is submitted. */
function capturingSigner(): StepSigner & { requests: SigningRequest[] } {
  const requests: SigningRequest[] = [];
  return {
    mode: "ask",
    requests,
    sign: async (request) => {
      requests.push(request);
      throw new PeraError("test_refused", "the test signer never signs");
    },
  };
}

async function signedXdrOf(step: BuiltStep): Promise<string> {
  const signer = capturingSigner();
  await expect(step.execute(signer)).rejects.toMatchObject({ code: "test_refused" });
  const request = signer.requests[0];
  if (request?.kind !== "tx") throw new Error("expected a transaction signing request");
  return request.xdr;
}

// ── Policy ────────────────────────────────────────────────────────────────

async function evaluateSteps(owner: TestOwner, caller: AgentCaller, facts: RequestFacts, steps: BuiltStep[], grant: { rules: GrantRules } | null) {
  return evaluate({
    phase: "effects",
    tool: "swap",
    facts,
    steps: steps.map((s) => ({ effects: s.effects, minOut: s.minOut ?? null })),
    owner: owner.wallet.address,
    policy: { ...defaultPolicy(), autoTools: ["swap"] },
    grant: grant === null ? null : { rules: grant.rules, status: "active", endReason: null },
    chain: grant === null ? null : { grantHash: await tc.chain.grantRecordHex(owner.wallet.address), ledger: tc.chain.currentLedger().sequence },
    caller: caller.tokenHash,
    usage: {},
    now: tc.clock.now(),
    registry: tc.ctx.registry,
  });
}

async function grantedOwner(opts: { usdc?: string } = {}) {
  const owner = await tc.createOwner(opts);
  const { caller } = await tc.createAgent(owner.userId);
  const grant = await activateTestGrant(tc, owner, { autoTools: ["swap"], agentTokenHashes: [caller.tokenHash] });
  return { owner, caller, grant };
}

// ══════════════════════════════════════════════════════════════════════════

describe("input", () => {
  const valid = { reason: "rebalance", asset_in: "XLM", asset_out: "USDC", amount: "1.5" };

  it("takes XLM / USDC in any case or a contract id, and defaults slippage to 50 bps", () => {
    expect(swapTool.input.parse({ ...valid, reason: "  rebalance ", asset_in: "xlm" })).toEqual({ ...valid, asset_in: "xlm", slippage_bps: 50 });
    expect(swapTool.input.parse({ ...valid, asset_out: SUSDC, slippage_bps: 10_000 })).toMatchObject({ asset_out: SUSDC, slippage_bps: 10_000 });
    expect(swapTool.input.parse({ ...valid, amount: "922337203685.4775807", slippage_bps: 1 })).toMatchObject({ amount: "922337203685.4775807" });
  });

  it("converts to a JSON Schema for MCP clients: no recipient, no extra keys", () => {
    const schema = z.toJSONSchema(swapTool.input, { io: "input" }) as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
    expect(Object.keys(schema.properties).sort()).toEqual(["amount", "asset_in", "asset_out", "client_request_id", "reason", "slippage_bps"]);
    expect([...schema.required].sort()).toEqual(["amount", "asset_in", "asset_out", "reason"]);
    expect(schema.additionalProperties).toBe(false);
  });

  it("reports a malformed amount once, as a format error", () => {
    const r = swapTool.input.safeParse({ ...valid, amount: "1e3" });
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.path.join("."))).toEqual(["amount"]);
  });

  it.each([
    ["a recipient (swap output only goes to the owner)", { recipient: STRANGER }],
    ["the same asset by name", { asset_out: "xlm" }],
    ["the same asset by name and contract id", { asset_out: XLM_SAC }],
    ["an unknown asset name", { asset_in: "BTC" }],
    ["an account id as asset", { asset_out: STRANGER }],
    ["a zero amount", { amount: "0" }],
    ["more than 7 decimals", { amount: "0.00000001" }],
    ["a negative amount", { amount: "-1" }],
    ["an exponent", { amount: "1e3" }],
    ["an amount beyond int64 stroops", { amount: "922337203685.4775808" }],
    ["zero slippage", { slippage_bps: 0 }],
    ["slippage above 100%", { slippage_bps: 10_001 }],
    ["fractional slippage", { slippage_bps: 1.5 }],
    ["slippage as a string", { slippage_bps: "50" }],
    ["an empty reason", { reason: " " }],
  ])("rejects %s", (_name, patch) => {
    expect(swapTool.input.safeParse({ ...valid, ...patch }).success).toBe(false);
  });
});

describe("requestFacts", () => {
  it("maps the input to contract ids and stroops without any outbound request", async () => {
    const owner = await tc.createOwner();
    const calls = useMarket();
    const queries = tc.chain.pathQueries.length;
    expect(swapTool.requestFacts(input({ asset_in: "usdc", asset_out: XLM_SAC, amount: "2.50", slippage_bps: 120 }), toolContext(owner))).toEqual({
      tool: "swap",
      assetIn: USDC.sac,
      assetOut: XLM_SAC,
      amountIn: "25000000",
      slippageBps: 120,
      quote: null,
    });
    expect(swapTool.requestFacts(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), toolContext(owner))).toMatchObject({ assetOut: SUSDC, amountIn: "10000000" });
    expect(calls).toHaveLength(0);
    expect(tc.chain.pathQueries).toHaveLength(queries);
  });
});

describe("A path (Soroswap)", () => {
  it("quotes, builds from the owner, validates, simulates read-only and submits with the owner's signature", async () => {
    const owner = await tc.createOwner();
    const calls = useMarket();
    pools();
    const tctx = toolContext(owner);
    const parsed = input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" });
    const { intent, facts } = await swapTool.resolve(parsed, tctx);

    expect(facts).toEqual({ tool: "swap", assetIn: XLM_SAC, assetOut: SUSDC, amountIn: "10000000", slippageBps: 50, quote: { route: "soroswap", amountIn: "10000000", minOut: "1220231" } });
    const a = soroswap(intent);
    expect(a.quote).toEqual({ amountIn: "10000000", amountOut: "1226363", minOut: "1220231", platform: "router", priceImpactPct: "0.08" });
    expect(a.trustline).toBeNull();
    expect(swapTool.steps(intent)).toEqual(["swap"]);
    expect(swapTool.cardTitle(intent)).toBe("Swap 1 XLM for CB3T…OV2F (soroswap)");

    // EXACT_IN over Soroswap pools in stroops; build with `from` only (D1.8f: never a recipient).
    expect(calls.map((c) => [c.method, c.path, c.network])).toEqual([
      ["POST", "/quote", "testnet"],
      ["POST", "/quote/build", "testnet"],
    ]);
    expect(calls[0]!.body).toMatchObject({ assetIn: XLM_SAC, assetOut: SUSDC, amount: "10000000", tradeType: "EXACT_IN", protocols: ["soroswap"], slippageBps: 50 });
    expect(Object.keys(calls[1]!.body as object).sort()).toEqual(["from", "quote"]);
    expect(calls[1]!.body).toMatchObject({ from: owner.wallet.address });

    const step = await swapTool.build(intent, 0, [], tctx);
    expect(calls).toHaveLength(2); // resolve()'s XDR is reused while fresh
    expect(step.label).toBe("swap");
    expect(step.minOut).toEqual({ asset: SUSDC, amount: "1220231" });
    expect(step.staleAt).toBe(a.swap!.builtAt + 180_000);
    expect(step.warnings).toEqual([]);
    expect(step.effects).toMatchObject({ simulated: true, fullyDecoded: true, source: owner.wallet.address, declaredFee: (100n + RESOURCE_FEE).toString(), simulatedFee: (100n + RESOURCE_FEE).toString() });
    expect(step.effects.outflows).toEqual([expect.objectContaining({ asset: XLM_SAC, amount: "10000000", counterparty: PAIR, verifiedSac: true })]);
    expect(step.effects.inflows).toEqual([expect.objectContaining({ asset: SUSDC, amount: "1226363", counterparty: PAIR })]);
    expect(step.summary).toEqual(
      expect.arrayContaining([
        { label: "Route", value: "Soroswap router" },
        expect.objectContaining({ label: "Contract", value: TEST_SOROSWAP_ROUTER }),
        { label: "Function", value: ROUTER_FN },
        { label: "Sell", value: "1 XLM" },
        { label: "Receive at least", value: `0.1220231 ${SUSDC}` },
        expect.objectContaining({ label: "Recipient", value: `${owner.wallet.address} (your wallet)` }),
        { label: "Valid until", value: new Date((nowSec() + 180) * 1000).toISOString() },
      ]),
    );
    // The card adds the network and the total fee itself.
    expect(step.summary).not.toEqual(expect.arrayContaining([expect.objectContaining({ label: expect.stringMatching(/^Network/) })]));

    // The read-only simulation ran on Soroswap's exact transaction.
    const hash = txHashHex(a.swap!.xdr);
    expect(Buffer.from(tc.chain.simulations.at(-1)!.tx.hash()).toString("hex")).toBe(hash);

    const signer = owner.signer();
    const xlmBefore = tc.chain.xlmOf(owner.wallet.address)!;
    const outcome = await step.execute(signer);
    expect(outcome.status).toBe("succeeded");
    // Exactly the bytes Soroswap built: never re-prepared, re-assembled or re-simulated into the envelope.
    expect(signer.requests).toEqual([{ kind: "tx", xdr: a.swap!.xdr, hashHex: hash }]);
    expect(tc.chain.submissions.at(-1)!.hash).toBe(hash);
    expect(outcome.chainTxs).toEqual([{ network: "stellar:testnet", hash, kind: "swap", status: "succeeded" }]);
    expect(outcome.result).toMatchObject({ route: "soroswap", hash, amount_in: "1", asset_in: "XLM", asset_out: SUSDC, min_out: "0.1220231", explorer: stellarTxUrl(hash) });
    expect(tc.chain.tokenBalanceOf(SUSDC, owner.wallet.address)).toBe(1_226_363n);
    expect(tc.chain.xlmOf(owner.wallet.address)).toBe(xlmBefore - ONE_XLM - 100n - RESOURCE_FEE);

    expect(swapTool.finish(intent, [outcome], tctx)).toEqual({
      status: "succeeded",
      result: {
        route: "soroswap",
        asset_in: "XLM",
        asset_out: SUSDC,
        amount_in: "1",
        min_out: "0.1220231",
        hash,
        explorer: stellarTxUrl(hash),
        trustline_hash: null,
        tx_hashes: [hash],
      },
    });
  });

  it("accepts an aggregator build and checks it against the aggregator id", async () => {
    const owner = await tc.createOwner();
    useMarket({ quote: (body) => quoteReply(body, rate, "aggregator") });
    pools();
    const tctx = toolContext(owner);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "2.5" }), tctx);
    expect(soroswap(intent).quote).toMatchObject({ platform: "aggregator", amountIn: "25000000", amountOut: "3065907" });
    const step = await swapTool.build(intent, 0, [], tctx);
    expect(step.summary).toEqual(expect.arrayContaining([{ label: "Route", value: "Soroswap aggregator" }, { label: "Function", value: AGGREGATOR_FN }]));
    expect(step.effects.outflows).toEqual([expect.objectContaining({ asset: XLM_SAC, amount: "25000000", counterparty: TEST_SOROSWAP_AGGREGATOR })]);
    const outcome = await step.execute(owner.signer());
    expect(outcome.status).toBe("succeeded");
    expect(tc.chain.tokenBalanceOf(SUSDC, owner.wallet.address)).toBe(3_065_907n);
  });

  it.each<[string, SwapXdrOptions, string]>([
    ["pays a stranger", { recipient: STRANGER }, "recipient_not_owner"],
    ["calls another contract", { contract: OTHER_CONTRACT }, "contract_not_allowed"],
    ["has another source account", { source: STRANGER }, "source_not_owner"],
    ["promises less than the quote", { minOutDelta: -1n }, "quote_mismatch"],
  ])("refuses a built XDR that %s, without trying the classic path", async (_name, tamper, problem) => {
    const owner = await tc.createOwner({ usdc: "0" });
    useMarket({ build: (body) => buildReply(body, tamper) });
    tc.chain.setStrictSendPaths([XLM_USDC_PATH]);
    const queries = tc.chain.pathQueries.length;
    const e = await rejection(swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), toolContext(owner)));
    expect(e.code).toBe("swap_xdr_rejected");
    expect(e.details).toMatchObject({ step: "swap", problems: expect.arrayContaining([expect.objectContaining({ code: problem })]) });
    expect(tc.chain.pathQueries).toHaveLength(queries);
  });

  it("refuses a stranger's XDR on a rebuild too (stale XDR, fresh build)", async () => {
    const owner = await tc.createOwner();
    let tamper: SwapXdrOptions = {};
    useMarket({ build: (body) => buildReply(body, tamper) });
    pools();
    const tctx = toolContext(owner);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), tctx);
    tc.clock.advance(181_000);
    tamper = { recipient: STRANGER };
    expect(await rejection(swapTool.build(intent, 0, [], tctx))).toMatchObject({ code: "swap_xdr_rejected" });
  });

  it("re-quotes once when /quote/build answers 409 (stale quote), and gives up on a second 409", async () => {
    const owner = await tc.createOwner();
    let stale = 1;
    const calls = useMarket({ build: (body) => (stale-- > 0 ? { status: 409, body: { message: "Quote is stale" } } : buildReply(body)) });
    pools();
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), toolContext(owner));
    expect(intent.route).toBe("soroswap");
    expect(calls.map((c) => c.path)).toEqual(["/quote", "/quote/build", "/quote", "/quote/build"]);

    useMarket({ build: () => ({ status: 409, body: { message: "Quote is stale" } }) });
    expect(await rejection(swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), toolContext(owner)))).toMatchObject({ code: "soroswap_quote_stale" });
  });

  it("warns when the read-only simulation fails and leaves the decision to the policy", async () => {
    const owner = await tc.createOwner();
    useMarket();
    pools({ simulation: { error: "HostError: Error(Contract, #2)\nmore detail" } });
    const tctx = toolContext(owner);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), tctx);
    const step = await swapTool.build(intent, 0, [], tctx);
    expect(step.effects.simulated).toBe(false);
    expect(step.warnings).toEqual(["The read-only simulation of the swap failed (HostError: Error(Contract, #2)): it would most likely fail on chain."]);
  });

  it("shows a transaction without maxTime as never expiring and keeps it stale after 180 s", async () => {
    const owner = await tc.createOwner();
    useMarket({ build: (body) => buildReply(body, { maxTime: 0 }) });
    pools();
    const tctx = toolContext(owner);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), tctx);
    const step = await swapTool.build(intent, 0, [], tctx);
    expect(step.staleAt).toBe(tc.clock.now() + 180_000);
    expect(step.effects.timeBounds?.maxTime ?? 0).toBe(0);
    expect(step.summary).toEqual(expect.arrayContaining([{ label: "Valid until", value: "no expiry" }]));
    // The card adds its own "never expires" warning from the effects; the step does not repeat it.
    expect(step.warnings).toEqual([]);
  });

  it("maps the outcome of a failed submission without losing the route fields", async () => {
    const owner = await tc.createOwner();
    useMarket();
    pools();
    const tctx = toolContext(owner);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), tctx);
    const step = await swapTool.build(intent, 0, [], tctx);
    tc.chain.failNext({ resultCode: "tx_bad_seq" });
    const outcome = await step.execute(owner.signer());
    expect(outcome).toMatchObject({ status: "failed", badSequence: true, error: { code: "tx_bad_seq" }, result: { route: "soroswap", result_code: "tx_bad_seq", min_out: "0.1220231" } });
  });

  it("refuses to build the A route once Soroswap is gone from the server", async () => {
    const owner = await tc.createOwner();
    useMarket();
    pools();
    const tctx = toolContext(owner);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), tctx);
    tc.useSoroswap(false);
    expect(await rejection(swapTool.build(intent, 0, [], tctx))).toMatchObject({ code: "soroswap_unavailable" });
  });

  it("stops before any outbound call when the operation was abandoned", async () => {
    const owner = await tc.createOwner();
    const calls = useMarket();
    const abandoned = new AbortController();
    abandoned.abort();
    expect(await rejection(swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), toolContext(owner, abandoned.signal)))).toMatchObject({
      code: "operation_aborted",
    });
    expect(calls).toHaveLength(0);
  });
});

describe("stale rebuilds", () => {
  it("reuses resolve()'s XDR while fresh and quotes and builds again once it is stale", async () => {
    const owner = await tc.createOwner();
    const calls = useMarket();
    pools();
    const tctx = toolContext(owner);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), tctx);
    const first = await swapTool.build(intent, 0, [], tctx);
    tc.clock.advance(60_000);
    const reused = await swapTool.build(intent, 0, [], tctx);
    expect(reused.staleAt).toBe(first.staleAt);
    expect(calls).toHaveLength(2);

    tc.clock.advance(121_000);
    const rebuilt = await swapTool.build(intent, 0, [], tctx);
    expect(calls.map((c) => c.path)).toEqual(["/quote", "/quote/build", "/quote", "/quote/build"]);
    expect(rebuilt.staleAt).toBe(tc.clock.now() + 180_000);
    expect(rebuilt.effects.timeBounds!.maxTime).toBe(nowSec() + 180);
    expect(await rebuilt.execute(owner.signer())).toMatchObject({ status: "succeeded" });
  });

  it("quotes again when less than the signing margin is left", async () => {
    const owner = await tc.createOwner();
    const calls = useMarket();
    pools();
    const tctx = toolContext(owner);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), tctx);
    tc.clock.advance(151_000);
    await swapTool.build(intent, 0, [], tctx);
    expect(calls).toHaveLength(4);
  });

  it("quotes again when the account's sequence moved since resolve()", async () => {
    const owner = await tc.createOwner();
    const calls = useMarket();
    pools();
    const tctx = toolContext(owner);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), tctx);
    await moveSequence(owner);
    const step = await swapTool.build(intent, 0, [], tctx);
    expect(calls).toHaveLength(4);
    expect(await step.execute(owner.signer())).toMatchObject({ status: "succeeded" });
  });

  it("warns when the fresh quote promises less than the first one", async () => {
    const owner = await tc.createOwner();
    let out = rate;
    useMarket({ quote: (body) => quoteReply(body, out) });
    pools({ out: (a) => out(a) });
    const tctx = toolContext(owner);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), tctx);
    tc.clock.advance(181_000);
    out = (a) => (rate(a) * 9n) / 10n;
    const lower = computeDestMin((rate(ONE_XLM) * 9n) / 10n, 50);
    const step = await swapTool.build(intent, 0, [], tctx);
    expect(step.minOut).toEqual({ asset: SUSDC, amount: lower.toString() });
    expect(step.warnings).toEqual([`The fresh quote promises at least ${fromStroops(lower)} ${SUSDC}, less than the 0.1220231 ${SUSDC} quoted first.`]);
  });
});

describe("428 CREATE_TRUSTLINE", () => {
  it("signs Soroswap's checked changeTrust as step 0, then quotes and builds the swap again as step 1", async () => {
    const owner = await tc.createOwner();
    const address = owner.wallet.address;
    let trustXdr = "";
    const calls = useMarket({
      build: (body) => {
        if (tc.chain.trustlineOf(address, "USDC")) return buildReply(body);
        trustXdr = changeTrustXdr(address, TESTNET_USDC);
        return trustlineRequired({ xdr: trustXdr, signer: address, assetCode: "USDC", assetIssuer: USDC.issuer });
      },
      out: usdcRate,
    });
    pools({ out: usdcRate });
    const tctx = toolContext(owner);
    const { intent, facts } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), tctx);
    expect(soroswap(intent)).toMatchObject({ swap: null, trustline: { xdr: trustXdr, asset: `USDC:${USDC.issuer}` } });
    expect(swapTool.steps(intent)).toEqual(["trustline", "swap"]);
    expect(facts.tool === "swap" && facts.quote).toEqual({ route: "soroswap", amountIn: "10000000", minOut: "23633712" });

    const signer = owner.signer();
    const step0 = await swapTool.build(intent, 0, [], tctx);
    expect(step0).toMatchObject({ label: "trustline", minOut: null, staleAt: (nowSec() + 180) * 1000 });
    expect(step0.effects.ops).toEqual([expect.objectContaining({ type: "changeTrust" })]);
    expect(step0.summary).toEqual(expect.arrayContaining([{ label: "Asset", value: `USDC:${USDC.issuer}` }]));
    const o0 = await step0.execute(signer);
    expect(o0).toMatchObject({ status: "succeeded", chainTxs: [{ kind: "trustline", status: "succeeded" }], result: { asset: `USDC:${USDC.issuer}` } });
    expect(signer.requests[0]).toMatchObject({ kind: "tx", xdr: trustXdr });
    expect(tc.chain.trustlineOf(address, "USDC")).toMatchObject({ balance: 0n });

    expect(await rejection(swapTool.build(intent, 1, [], tctx))).toMatchObject({ code: "invalid_step" });
    const before = calls.length;
    const step1 = await swapTool.build(intent, 1, [o0], tctx);
    expect(calls.slice(before).map((c) => c.path)).toEqual(["/quote", "/quote/build"]);
    expect(step1.minOut).toEqual({ asset: USDC.sac, amount: "23633712" });
    const o1 = await step1.execute(signer);
    expect(o1.status).toBe("succeeded");
    expect(tc.chain.trustlineOf(address, "USDC")!.balance).toBe(23_752_475n);

    const trustHash = o0.chainTxs[0]!.hash;
    const swapHash = o1.chainTxs[0]!.hash;
    expect(swapTool.finish(intent, [o0, o1], tctx).result).toMatchObject({ route: "soroswap", hash: swapHash, trustline_hash: trustHash, tx_hashes: [trustHash, swapHash] });
  });

  it("refuses a changeTrust for another asset than the one bought", async () => {
    const owner = await tc.createOwner();
    const other = new Asset("EURC", USDC.issuer);
    useMarket({ build: () => trustlineRequired({ xdr: changeTrustXdr(owner.wallet.address, other) }) });
    const e = await rejection(swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), toolContext(owner)));
    expect(e).toMatchObject({ code: "swap_xdr_rejected", details: { step: "trustline" } });
  });

  it("refuses a changeTrust from another account even for a Soroswap-only token", async () => {
    const owner = await tc.createOwner();
    const asset = new Asset("SUSD", USDC.issuer);
    useMarket({ build: () => trustlineRequired({ xdr: changeTrustXdr(owner.wallet.address, asset, { source: USDC.issuer }) }) });
    const e = await rejection(swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), toolContext(owner)));
    expect(e).toMatchObject({ code: "swap_xdr_rejected", details: { step: "trustline", problems: expect.arrayContaining([expect.objectContaining({ code: "source_not_owner" })]) } });
  });

  it("builds pera's own changeTrust when Soroswap's is stale or missing", async () => {
    const owner = await tc.createOwner();
    const address = owner.wallet.address;
    useMarket({ build: () => trustlineRequired({ xdr: changeTrustXdr(address, TESTNET_USDC) }) });
    const tctx = toolContext(owner);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), tctx);
    const soroswapXdrOf = soroswap(intent).trustline!.xdr;
    tc.clock.advance(160_000); // 20 s left: below the signing margin
    const step0 = await swapTool.build(intent, 0, [], tctx);
    const signed = await signedXdrOf(step0);
    expect(signed).not.toBe(soroswapXdrOf);
    expect(step0.effects.timeBounds!.maxTime).toBe(nowSec() + 300);
    expect(step0.effects.ops).toEqual([expect.objectContaining({ type: "changeTrust" })]);

    useMarket({ build: () => trustlineRequired({ assetCode: "USDC", assetIssuer: USDC.issuer }) });
    const again = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), tctx);
    expect(soroswap(again.intent).trustline).toEqual({ xdr: null, asset: `USDC:${USDC.issuer}` });
    const own = await swapTool.build(again.intent, 0, [], tctx);
    expect(await own.execute(owner.signer())).toMatchObject({ status: "succeeded" });
    expect(tc.chain.trustlineOf(address, "USDC")).not.toBeNull();
  });

  it("passes the 428 on when it names no XDR and no asset pera could trust", async () => {
    const owner = await tc.createOwner();
    useMarket({ build: () => trustlineRequired({}) });
    expect(await rejection(swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), toolContext(owner)))).toMatchObject({ code: "soroswap_trustline_required" });
  });

  it("falls back to the classic path for any other prerequisite", async () => {
    const owner = await tc.createOwner({ usdc: "0" });
    useMarket({ build: () => trustlineRequired({}, "CREATE_ACCOUNT") });
    tc.chain.setStrictSendPaths([XLM_USDC_PATH]);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), toolContext(owner));
    expect(classic(intent).fallback).toMatchObject({ code: "soroswap_action_required" });
  });
});

describe("fallback to the classic path", () => {
  it.each<[string, FakeReply, string]>([
    ["a 5xx", { status: 503, body: { message: "Routing unavailable" } }, "soroswap_unavailable"],
    ["no route", { status: 400, body: { message: "No path found" } }, "soroswap_no_route"],
    ["a quote pera cannot use", { status: 201, body: { ...quoteRouterBody(), platform: "sdex" } }, "soroswap_bad_quote"],
  ])("on %s", async (_name, reply, code) => {
    const owner = await tc.createOwner({ usdc: "0" });
    useMarket({ quote: () => reply });
    tc.chain.setStrictSendPaths([XLM_USDC_PATH]);
    const tctx = toolContext(owner);
    const { intent, facts } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), tctx);
    expect(classic(intent)).toMatchObject({ fallback: { code }, trustline: false, destMin: "23633712" });
    expect(facts).toMatchObject({ quote: { route: "classic", amountIn: "10000000", minOut: "23633712" } });
    const step = await swapTool.build(intent, 0, [], tctx);
    expect(step.warnings).toEqual([`Soroswap could not be used (${code}): this swap uses a classic path payment on the Stellar DEX instead.`]);
  });

  it("on a 5xx from /quote/build after a good quote", async () => {
    const owner = await tc.createOwner({ usdc: "0" });
    useMarket({ build: () => ({ status: 502, body: { message: "Bad gateway" } }) });
    tc.chain.setStrictSendPaths([XLM_USDC_PATH]);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), toolContext(owner));
    expect(classic(intent).fallback).toMatchObject({ code: "soroswap_unavailable" });
  });

  it("on a timeout", async () => {
    const owner = await tc.createOwner({ usdc: "0" });
    const hanging: FetchFn = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    tc.ctx.soroswap = createSoroswapClient({ apiKey: "sk_test", fetch: hanging, queue: createRequestQueue({ minIntervalMs: 0 }), maxRetries: 0, timeoutMs: 25 });
    tc.chain.setStrictSendPaths([XLM_USDC_PATH]);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), toolContext(owner));
    expect(classic(intent).fallback).toMatchObject({ code: "soroswap_timeout" });
  });

  it("refuses with no_route for a Soroswap-only token (no classic path exists)", async () => {
    const owner = await tc.createOwner();
    useMarket({ quote: () => ({ status: 400, body: { message: "No path found" } }) });
    const queries = tc.chain.pathQueries.length;
    const e = await rejection(swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), toolContext(owner)));
    expect(e.code).toBe("no_route");
    expect(e.message).toContain("soroswap_no_route");
    expect(tc.chain.pathQueries).toHaveLength(queries);
  });

  it("uses the classic path when Soroswap ids are not configured", async () => {
    const owner = await tc.createOwner({ usdc: "0" });
    const calls = useMarket();
    tc.chain.setStrictSendPaths([XLM_USDC_PATH]);
    const saved = tc.ctx.registry;
    tc.ctx.registry = { ...saved, soroswapRouter: null };
    try {
      const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), toolContext(owner));
      expect(classic(intent).fallback).toBeNull();
      expect(calls).toHaveLength(0);
    } finally {
      tc.ctx.registry = saved;
    }
  });
});

describe("B path (classic)", () => {
  it("is the only route when ctx.soroswap is null: trustline, then a path payment to the owner", async () => {
    const owner = await tc.createOwner();
    const address = owner.wallet.address;
    tc.chain.setStrictSendPaths([XLM_USDC_PATH]);
    let seen: PathPaymentRequest | null = null;
    cleanups.push(
      tc.chain.onPathPayment((req) => {
        seen = req;
        return { destAmount: 23_700_000n };
      }),
    );
    const tctx = toolContext(owner);
    const { intent, facts } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), tctx);
    expect(classic(intent)).toEqual({
      route: "classic",
      assetIn: XLM_SAC,
      assetOut: USDC.sac,
      labelIn: "XLM",
      labelOut: "USDC",
      amount: "1",
      amountIn: "10000000",
      slippageBps: 50,
      sendAsset: "native",
      destAsset: `USDC:${USDC.issuer}`,
      path: [],
      destinationAmount: "23752475",
      destMin: "23633712",
      trustline: true,
      fallback: null,
    });
    expect(facts).toEqual({ tool: "swap", assetIn: XLM_SAC, assetOut: USDC.sac, amountIn: "10000000", slippageBps: 50, quote: { route: "classic", amountIn: "10000000", minOut: "23633712" } });
    expect(tc.chain.pathQueries.at(-1)).toMatchObject({ sourceAmount: "10000000", destination: address });
    expect(swapTool.steps(intent)).toEqual(["trustline", "swap"]);
    expect(swapTool.cardTitle(intent)).toBe("Swap 1 XLM for USDC (classic)");

    const signer = owner.signer();
    const step0 = await swapTool.build(intent, 0, [], tctx);
    expect(step0).toMatchObject({ label: "trustline", minOut: null, staleAt: (nowSec() + 300) * 1000 });
    expect(step0.warnings).toEqual(["Opening a trustline sets aside 0.5 XLM of the account's balance as a reserve."]);
    const o0 = await step0.execute(signer);
    expect(o0.status).toBe("succeeded");

    const step1 = await swapTool.build(intent, 1, [o0], tctx);
    expect(step1).toMatchObject({ label: "swap", minOut: { asset: USDC.sac, amount: "23633712" }, staleAt: (nowSec() + 180) * 1000 });
    expect(step1.effects.ops).toEqual([expect.objectContaining({ type: "pathPaymentStrictSend", details: expect.objectContaining({ destination: address }) })]);
    expect(step1.effects.inflows).toEqual([expect.objectContaining({ asset: USDC.sac, amount: "23633712" })]);
    expect(step1.summary).toEqual(expect.arrayContaining([{ label: "Path", value: `XLM → USDC (issuer ${USDC.issuer.slice(0, 4)}…${USDC.issuer.slice(-4)})` }]));
    const o1 = await step1.execute(signer);
    expect(o1).toMatchObject({ status: "succeeded", chainTxs: [{ kind: "swap", status: "succeeded" }], result: { route: "classic", min_out: "2.3633712" } });
    expect(seen).toMatchObject({ source: address, destination: address, sendAmount: 10_000_000n, destMin: 23_633_712n });
    expect(tc.chain.trustlineOf(address, "USDC")!.balance).toBe(23_700_000n);

    const hashes = [o0.chainTxs[0]!.hash, o1.chainTxs[0]!.hash];
    expect(swapTool.finish(intent, [o0, o1], tctx)).toEqual({
      status: "succeeded",
      result: {
        route: "classic",
        asset_in: "XLM",
        asset_out: "USDC",
        amount_in: "1",
        min_out: "2.3633712",
        hash: hashes[1],
        explorer: stellarTxUrl(hashes[1]!),
        trustline_hash: hashes[0],
        tx_hashes: hashes,
      },
    });
  });

  it("needs no trustline step when the owner already trusts the asset, or for XLM", async () => {
    const owner = await tc.createOwner({ usdc: "50000000" });
    tc.chain.setStrictSendPaths([XLM_USDC_PATH, { sourceAsset: TESTNET_USDC, sourceAmount: "10000000", destAsset: Asset.native(), destinationAmount: "42000000", path: [] }]);
    const tctx = toolContext(owner);
    const toUsdc = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), tctx);
    expect(swapTool.steps(toUsdc.intent)).toEqual(["swap"]);
    const toXlm = await swapTool.resolve(input({ asset_in: "USDC", asset_out: "XLM", amount: "1" }), tctx);
    expect(classic(toXlm.intent)).toMatchObject({ trustline: false, destMin: computeDestMin(42_000_000n, 50).toString() });
    const outcome = await (await swapTool.build(toXlm.intent, 0, [], tctx)).execute(owner.signer());
    expect(outcome.status).toBe("succeeded");
    expect(tc.chain.trustlineOf(owner.wallet.address, "USDC")!.balance).toBe(40_000_000n);
  });

  it("picks the path with the most output, then the shorter one, and ignores paths for other amounts", async () => {
    const owner = await tc.createOwner({ usdc: "0" });
    const hop = new Asset("EURC", USDC.issuer);
    tc.chain.setStrictSendPaths([
      { ...XLM_USDC_PATH, destinationAmount: "23000000" },
      { ...XLM_USDC_PATH, destinationAmount: "23800000", path: [hop] },
      { ...XLM_USDC_PATH, destinationAmount: "23800000", path: [hop, Asset.native()] },
      { ...XLM_USDC_PATH, sourceAmount: "20000000", destinationAmount: "99000000" },
    ]);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), toolContext(owner));
    expect(classic(intent)).toMatchObject({ destinationAmount: "23800000", path: [`EURC:${USDC.issuer}`] });
  });

  it.each<[string, number, string]>([
    ["237524757", 50, "236337133"],
    ["23752475", 50, "23633712"],
    ["23752475", 600, "22327326"],
    ["199", 50, "198"],
  ])("destMin of %s at %i bps is %s (rounded down)", async (destinationAmount, bps, expected) => {
    const owner = await tc.createOwner({ usdc: "0" });
    tc.chain.setStrictSendPaths([{ ...XLM_USDC_PATH, destinationAmount }]);
    const tctx = toolContext(owner);
    const { intent, facts } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1", slippage_bps: bps }), tctx);
    expect(classic(intent).destMin).toBe(expected);
    expect(facts).toMatchObject({ quote: { minOut: expected } });
    const step = await swapTool.build(intent, 0, [], tctx);
    expect(step.minOut).toEqual({ asset: USDC.sac, amount: expected });
    expect(step.effects.inflows).toEqual([expect.objectContaining({ asset: USDC.sac, amount: expected })]);
    const signed = TransactionBuilder.fromXDR(await signedXdrOf(step), Networks.TESTNET) as Transaction;
    const op = signed.operations[0];
    expect(op?.type === "pathPaymentStrictSend" && op.destMin).toBe(`${BigInt(expected) / ONE_XLM}.${(BigInt(expected) % ONE_XLM).toString().padStart(7, "0")}`);
  });

  it.each<[string, () => void, Record<string, unknown>]>([
    ["no path on the Stellar DEX", () => tc.chain.setStrictSendPaths([]), { asset_out: "USDC" }],
    ["a floor of zero (100% slippage)", () => tc.chain.setStrictSendPaths([XLM_USDC_PATH]), { asset_out: "USDC", slippage_bps: 10_000 }],
    ["a Soroswap-only token", () => tc.chain.setStrictSendPaths([XLM_USDC_PATH]), { asset_out: SUSDC }],
  ])("refuses with no_route on %s", async (_name, setup, fields) => {
    const owner = await tc.createOwner({ usdc: "0" });
    setup();
    expect(await rejection(swapTool.resolve(input({ asset_in: "XLM", amount: "1", ...fields }), toolContext(owner)))).toMatchObject({ code: "no_route" });
  });

  it("keeps the intent's floor on a rebuild and rebuilds on the current sequence", async () => {
    const owner = await tc.createOwner({ usdc: "0" });
    tc.chain.setStrictSendPaths([XLM_USDC_PATH]);
    const tctx = toolContext(owner);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), tctx);
    tc.chain.setStrictSendPaths([{ ...XLM_USDC_PATH, destinationAmount: "1000" }]);
    await moveSequence(owner);
    tc.clock.advance(200_000);
    const step = await swapTool.build(intent, 0, [], tctx);
    expect(step.minOut).toEqual({ asset: USDC.sac, amount: "23633712" });
    expect(await step.execute(owner.signer())).toMatchObject({ status: "succeeded" });
  });
});

describe("hold: the card's minimum over a fresh quote", () => {
  const shown = (route: "classic" | "soroswap", minOut: string): RequestFacts => ({ tool: "swap", assetIn: XLM_SAC, assetOut: USDC.sac, amountIn: "10000000", slippageBps: 50, quote: { route, amountIn: "10000000", minOut } });
  const quoted = async (destinationAmount: string) => {
    const owner = await tc.createOwner({ usdc: "0" });
    tc.chain.setStrictSendPaths([{ ...XLM_USDC_PATH, destinationAmount }]);
    return swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), toolContext(owner));
  };
  const least = (r: { intent: SwapIntent; facts: RequestFacts }) => {
    expect(r.facts).toMatchObject({ quote: { minOut: classic(r.intent).destMin } });
    return classic(r.intent).destMin;
  };

  it.each<[string, string, string]>([
    ["a hair lower: the card's minimum stays", "23752470", "23633712"],
    ["lower by up to half of the slippage: it stays", "23693000", "23633712"],
    ["lower by more: the fresh minimum, so the owner sees a new card", "23690000", "23571550"],
    ["higher: the fresh, better minimum", "23800000", "23681000"],
  ])("%s", async (_name, destinationAmount, expected) => {
    expect(least(swapTool.hold!(await quoted(destinationAmount), shown("classic", "23633712")))).toBe(expected);
  });

  it("leaves another route, another tool and an unreadable card alone", async () => {
    const fresh = await quoted("23752470");
    const own = classic(fresh.intent).destMin;
    for (const facts of [shown("soroswap", "23633712"), shown("classic", "x"), { ...shown("classic", "1"), quote: null } as RequestFacts, { tool: "pay" } as unknown as RequestFacts]) {
      expect(least(swapTool.hold!(fresh, facts))).toBe(own);
    }
  });
});

describe("policy", () => {
  it("allows an A-path swap inside an active grant: facts, effects and minOut all pass", async () => {
    const { owner, caller, grant } = await grantedOwner();
    useMarket();
    pools();
    const tctx = toolContext(owner);
    const { intent, facts } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), tctx);
    const step = await swapTool.build(intent, 0, [], tctx);
    expect(await evaluateSteps(owner, caller, facts, [step], grant)).toMatchObject({ verdict: "allow", rule: "grant_allow" });
    expect(await evaluateSteps(owner, caller, facts, [step], null)).toMatchObject({ verdict: "ask", rule: "no_grant" });
  });

  it("lowers Soroswap's bid of a busy hour, so the fee does not stop the swap in auto", async () => {
    const { owner, caller, grant } = await grantedOwner();
    useMarket({ build: (body) => buildReply(body, { inclusionFee: 1_000_000n }) });
    pools();
    const tctx = toolContext(owner);
    const { intent, facts } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), tctx);
    const step = await swapTool.build(intent, 0, [], tctx);
    expect(step.effects.declaredFee).toBe((RESOURCE_FEE + SOROSWAP_MAX_INCLUSION_FEE).toString());
    expect(await evaluateSteps(owner, caller, facts, [step], grant)).toMatchObject({ verdict: "allow", rule: "grant_allow" });
  });

  it("asks when slippage is above 500 bps, though the swap still builds", async () => {
    const { owner, caller, grant } = await grantedOwner();
    useMarket();
    pools();
    const tctx = toolContext(owner);
    const { intent, facts } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1", slippage_bps: 600 }), tctx);
    expect(facts).toMatchObject({ slippageBps: 600, quote: { minOut: "1152781" } });
    const step = await swapTool.build(intent, 0, [], tctx);
    expect(step.minOut).toEqual({ asset: SUSDC, amount: "1152781" });
    expect(step.warnings).toEqual(["Slippage of 6% (600 bps) is above 5%: you may receive much less than expected."]);
    expect(await evaluateSteps(owner, caller, facts, [step], grant)).toMatchObject({ verdict: "ask", rule: "slippage_too_high" });
  });

  it("asks when the simulated output is below the quoted minimum (condition q)", async () => {
    const { owner, caller, grant } = await grantedOwner();
    useMarket();
    pools({ simulatedOut: (a) => (rate(a) * 99n) / 100n });
    const tctx = toolContext(owner);
    const { intent, facts } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: SUSDC, amount: "1" }), tctx);
    const step = await swapTool.build(intent, 0, [], tctx);
    expect(await evaluateSteps(owner, caller, facts, [step], grant)).toMatchObject({ verdict: "ask", rule: "swap_min_out" });
  });

  it("lets the 428 trustline step run in auto because it trusts facts.assetOut", async () => {
    const { owner, caller, grant } = await grantedOwner();
    useMarket({ build: () => trustlineRequired({ xdr: changeTrustXdr(owner.wallet.address, TESTNET_USDC) }) });
    const tctx = toolContext(owner);
    const { intent, facts } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), tctx);
    const step0 = await swapTool.build(intent, 0, [], tctx);
    expect(await evaluateSteps(owner, caller, facts, [step0], grant)).toMatchObject({ verdict: "allow", rule: "grant_allow" });
  });

  it("allows a B-path swap inside an active grant", async () => {
    const { owner, caller, grant } = await grantedOwner({ usdc: "0" });
    tc.chain.setStrictSendPaths([XLM_USDC_PATH]);
    const tctx = toolContext(owner);
    const { intent, facts } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), tctx);
    const step = await swapTool.build(intent, 0, [], tctx);
    expect(await evaluateSteps(owner, caller, facts, [step], grant)).toMatchObject({ verdict: "allow", rule: "grant_allow" });
  });

  it("feeds the request phase: the exact input counts against the per-call cap", async () => {
    const owner = await tc.createOwner();
    const tctx = toolContext(owner);
    const request = (amount: string) =>
      evaluate({
        phase: "request",
        tool: "swap",
        facts: swapTool.requestFacts(input({ asset_in: "XLM", asset_out: "USDC", amount }), tctx),
        owner: owner.wallet.address,
        policy: defaultPolicy(),
        grant: null,
        chain: null,
        caller: "0".repeat(64),
        usage: {},
        now: tc.clock.now(),
        registry: tc.ctx.registry,
      });
    expect(request("10")).toEqual({ verdict: "continue" });
    expect(request("10.0000001")).toMatchObject({ verdict: "deny", rule: "cap.per_call" });
  });
});

describe("build guards", () => {
  it("refuses a step index the intent does not have", async () => {
    const owner = await tc.createOwner({ usdc: "0" });
    tc.chain.setStrictSendPaths([XLM_USDC_PATH]);
    const tctx = toolContext(owner);
    const { intent } = await swapTool.resolve(input({ asset_in: "XLM", asset_out: "USDC", amount: "1" }), tctx);
    expect(await rejection(swapTool.build(intent, 1, [], tctx))).toMatchObject({ code: "invalid_step" });
    const failed: StepOutcome = { status: "failed", chainTxs: [], result: null };
    const twoSteps: SwapIntent = { ...classic(intent), trustline: true };
    expect(await rejection(swapTool.build(twoSteps, 1, [failed], tctx))).toMatchObject({ code: "invalid_step" });
  });

  it("keeps contract ids short in titles only", () => {
    const intent: SwapIntent = {
      route: "classic",
      assetIn: SUSDC,
      assetOut: XLM_SAC,
      labelIn: SUSDC,
      labelOut: "XLM",
      amount: "0.5",
      amountIn: "5000000",
      slippageBps: 50,
      sendAsset: "native",
      destAsset: "native",
      path: [],
      destinationAmount: "1",
      destMin: "1",
      trustline: false,
      fallback: null,
    };
    expect(swapTool.cardTitle(intent)).toBe(`Swap 0.5 ${SUSDC.slice(0, 4)}…${SUSDC.slice(-4)} for XLM (classic)`);
    expect(StrKey.isValidContract(SUSDC)).toBe(true);
  });
});
