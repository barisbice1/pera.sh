import { PeraError, STELLAR_NETWORK, USDC, XLM_SAC, type Tool } from "@pera/core";
import { stellarTxUrl } from "@pera/core/explorer";
import {
  endGrant,
  getGrant,
  getOperation,
  listApprovals,
  listChainTxs,
  listExpiredUnknownSpend,
  listOperations,
  listSpendByOperation,
  updateOperation,
  type Db,
  type GrantEndReason,
} from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { RULES, type RequestFacts } from "@pera/policy";
import { idempotencyKeyFor } from "@pera/privy";
import { GRANT_DATA_NAME, txHashHex, txPreconditions } from "@pera/stellar";
import { sep53HashHex } from "@pera/stellar/pure";
import { ALICE } from "@pera/stellar/testing";
import { computeDestMin } from "@pera/swap";
import { OTHER_CONTRACT, STRANGER, classicTx, quoteRouterBody, swapTx, type FakeReply } from "@pera/swap/testing";
import type { Resolver } from "@pera/x402";
import { FAKE_PAY_TO, startFakeX402 } from "@pera/x402/testing";
import { Account, Asset, Config, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AppContext, StellarGateway } from "../context";
import {
  TESTNET_USDC,
  TEST_DEMO_CONTRACT_ID,
  TEST_DEMO_HOST,
  TEST_PUBLIC_IP,
  TEST_SOROSWAP_ROUTER,
  activateTestGrant,
  buildTestContext,
  fakeServices,
  recordingEvents,
  sacTransferEvent,
  type FakeChain,
  type RecordingEvents,
  type TestContext,
  type TestOwner,
} from "../testing";
import { decimalAmount, inputBase } from "../tools/common";
import { payTool } from "../tools/pay";
import type { PaymentAuthorization } from "../tools/pay-step";
import { decodeTx, ownerSorobanCall, txExplorerUrl, txStep } from "../tools/steps";
import { swapTool } from "../tools/swap";
import type { AgentCaller, StepOutcome, ToolContext, ToolDefinition, ToolRegistry, ToolResult } from "../tools/types";
import { NOT_FOUND_GRACE_LEDGERS, NOT_FOUND_GRACE_MS, createApprovalsService } from "./approvals";
import { deploymentDefaultPolicy, loadUsage } from "./loaders";
import { MAX_BAD_SEQUENCE_RETRIES, createOperationsService } from "./operations";
import { STILL_RUNNING_MESSAGE, UNKNOWN_MESSAGE } from "./pipeline";
import { createSigningService } from "./signing";
import type { ApprovalsService, GrantsService, OperationsService } from "./types";

// ---------------------------------------------------------------------------
// Fake tools: real txStep()s over the FakeChain
// ---------------------------------------------------------------------------

type BaseInput = { reason: string; client_request_id?: string | undefined };
type PayInput = BaseInput & { destination: string; amount: string };
type PayIntent = { destination: string; amount: string };

function paymentXdr(owner: string, sequence: string, intent: PayIntent, maxTime: number): string {
  return new TransactionBuilder(new Account(owner, sequence), { fee: "100", networkPassphrase: Networks.TESTNET, timebounds: { minTime: 0, maxTime } })
    .addOperation(Operation.payment({ destination: intent.destination, asset: Asset.native(), amount: intent.amount }))
    .build()
    .toXDR();
}

interface PayToolOptions {
  /** What resolve() finds instead of the input (a deny that only shows after resolve). */
  adjust?: (intent: PayIntent) => PayIntent;
  /** resolve() throws this. */
  resolveError?: unknown;
  /** resolve() never returns (a call a restart interrupts before anything was built). */
  hang?: () => void;
  /** false: the step only signs and hands the envelope back (sign, submit: false). */
  submit?: false;
}

/** "sign": an XLM payment from the owner, valid 120 s. `calls` counts what the pipeline asked of the tool. */
function paymentTool(o: PayToolOptions = {}): ToolDefinition<PayInput, PayIntent> & { calls: { resolve: number; build: number } } {
  const calls = { resolve: 0, build: 0 };
  const facts = (tctx: ToolContext, intent: PayIntent): RequestFacts => ({
    tool: "sign",
    kind: "transaction",
    effects: decodeTx(tctx, paymentXdr(tctx.owner.address, "0", intent, 0)),
  });
  return {
    calls,
    name: "sign",
    title: "Test payment",
    description: "Pays XLM from the owner (test tool).",
    input: z.object({ ...inputBase, destination: z.string().min(1), amount: decimalAmount }),
    requestFacts: (input, tctx) => facts(tctx, { destination: input.destination, amount: input.amount }),
    async resolve(input, tctx) {
      calls.resolve++;
      if (o.hang) {
        o.hang();
        return new Promise(() => {});
      }
      if (o.resolveError !== undefined) throw o.resolveError;
      const intent = (o.adjust ?? ((i) => i))({ destination: input.destination, amount: input.amount });
      return { intent, facts: facts(tctx, intent) };
    },
    steps: () => ["payment"],
    async build(intent, _index, _done, tctx) {
      calls.build++;
      const sequence = await tctx.app.stellar.accountSequence(tctx.owner.address);
      const maxTime = Math.floor(tctx.app.clock.now() / 1000) + 120;
      const envelope = paymentXdr(tctx.owner.address, sequence, intent, maxTime);
      return txStep({
        tctx,
        label: "payment",
        kind: "payment",
        xdr: envelope,
        hashHex: txHashHex(envelope),
        effects: decodeTx(tctx, envelope),
        staleAt: maxTime * 1000,
        summary: [
          { label: "To", value: intent.destination },
          { label: "Amount", value: `${intent.amount} XLM` },
        ],
        warnings: [],
        ...(o.submit === false ? { submit: false } : {}),
      });
    },
    cardTitle: (intent) => `Pay ${intent.amount} XLM`,
    finish: (intent, outcomes) => ({ status: "succeeded", result: { paid: intent.amount, hash: (outcomes.at(-1)?.result as { hash?: string } | null)?.hash ?? null } }),
  };
}

/** "write": one demo-contract call per step; step n is built once step n-1 landed. */
function stepsTool(fns: string[]): ToolDefinition<BaseInput, { fns: string[] }> {
  const facts: RequestFacts = { tool: "write", contract: TEST_DEMO_CONTRACT_ID, fn: fns[0]! };
  return {
    name: "write",
    title: "Test steps",
    description: "Calls the demo contract once per step (test tool).",
    input: z.object({ ...inputBase }),
    requestFacts: () => facts,
    resolve: async () => ({ intent: { fns }, facts }),
    steps: (intent) => intent.fns,
    async build(intent, index, _done, tctx) {
      const fn = intent.fns[index]!;
      const built = await ownerSorobanCall(tctx, { contract: TEST_DEMO_CONTRACT_ID, fn, args: [] });
      const maxTime = Number(txPreconditions(built.xdr).timeBounds?.maxTime ?? "0");
      return txStep({
        tctx,
        label: fn,
        kind: "write",
        xdr: built.xdr,
        hashHex: built.hashHex,
        effects: decodeTx(tctx, built.xdr, built.simulation),
        staleAt: maxTime * 1000,
        summary: [{ label: "Function", value: fn }],
        warnings: [],
      });
    },
    cardTitle: (intent) => `Call ${intent.fns.join(" then ")}`,
    finish: (_intent, outcomes) => ({ status: "succeeded", result: outcomes.map((o) => o.result) }),
  };
}

/** The FakeChain, except that submit() never answers (the process "dies" mid-submit); forward: whether the envelope reached the chain. */
function stallingGateway(chain: FakeChain, opts: { forward: boolean }): StellarGateway & { submitted: Promise<string> } {
  let mark: (hash: string) => void = () => {};
  const submitted = new Promise<string>((resolve) => {
    mark = resolve;
  });
  return {
    latestLedger: () => chain.latestLedger(),
    accountSequence: (a) => chain.accountSequence(a),
    accountExists: (a) => chain.accountExists(a),
    friendbot: (a) => chain.friendbot(a),
    balances: (a, o) => chain.balances(a, o),
    grantRecordHex: (o) => chain.grantRecordHex(o),
    simulate: (tx) => chain.simulate(tx),
    async submit(signedXdr) {
      if (opts.forward) await chain.submit(signedXdr);
      mark(txHashHex(signedXdr));
      return new Promise(() => {});
    },
    lookup: (h) => chain.lookup(h),
    findAuthorizedTransfer: (q) => chain.findAuthorizedTransfer(q),
    contractSpec: (c) => chain.contractSpec(c),
    strictSendPaths: (q) => chain.strictSendPaths(q),
    submitted,
  };
}

/**
 * tc.db, except that the first query `matches` accepts never answers: the process dies there, and every
 * later query of it hangs too. `sprung` resolves when that query is reached.
 */
function dyingDb(db: Db, matches: (sql: string, params: readonly unknown[]) => boolean): Db & { sprung: Promise<void> } {
  let spring: () => void = () => {};
  const sprung = new Promise<void>((resolve) => {
    spring = resolve;
  });
  let dead = false;
  const hang = <T>(): Promise<T> => new Promise<T>(() => {});
  return {
    kind: db.kind,
    inTransaction: false,
    async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      if (dead) return hang();
      if (!matches(sql, params)) return db.query<T>(sql, params);
      dead = true;
      spring();
      return hang();
    },
    exec: (sql) => db.exec(sql),
    transaction: (fn) => (dead ? hang() : db.transaction(fn)),
    close: async () => {},
    sprung,
  };
}

/** The operation's status patch to `status`. */
const operationStatusUpdate =
  (status: string) =>
  (sql: string, params: readonly unknown[]): boolean =>
    sql.startsWith("update operations") && params.includes(status);

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let tc: TestContext;

beforeAll(async () => {
  tc = await buildTestContext();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => tc?.close());

interface Harness {
  events: RecordingEvents;
  /** grants.end calls, in order. */
  ended: { userId: string; id: string; reason: GrantEndReason }[];
  operations: OperationsService;
  approvals: ApprovalsService;
}

/** The pipeline with the real signing and approvals services; grants.end → @pera/db endGrant plus grant.ended (or a failure). */
function harness(tools: Partial<Record<Tool, ToolDefinition<any, any>>>, opts: { ctx?: AppContext; endFails?: boolean } = {}): Harness {
  const ctx = opts.ctx ?? tc.ctx;
  const events = recordingEvents({ clock: tc.clock });
  const ended: Harness["ended"] = [];
  const grants: GrantsService = fakeServices({
    grants: {
      async end(userId: string, id: string, reason: GrantEndReason) {
        if (opts.endFails) throw new PeraError("db_unavailable", "The database is unavailable.");
        ended.push({ userId, id, reason });
        const g = await endGrant(tc.db, { id, userId, reason, now: new Date(tc.clock.now()) });
        if (g) await events.emit(userId, "grant.ended", { grantId: id, reason });
      },
    },
  }).grants;
  const registry = tools as ToolRegistry;
  const signing = createSigningService(ctx, { grants, events });
  const approvals = createApprovalsService(ctx, { events, tools: registry });
  const operations = createOperationsService(ctx, { events, grants, signing, approvals, tools: registry });
  return { events, ended, operations, approvals };
}

interface Setup {
  owner: TestOwner;
  caller: AgentCaller;
  dest: string;
}

async function newOwner(): Promise<Setup> {
  const owner = await tc.createOwner();
  const { caller } = await tc.createAgent(owner.userId);
  const dest = Keypair.random().publicKey();
  tc.chain.fund(dest);
  return { owner, caller, dest };
}

/** An owner whose active grant lets this agent run sign and write without asking, paying `dest`. */
async function autoOwner(grant: { expiresInMs?: number } = {}): Promise<Setup & { grantId: string; rulesHash: string }> {
  const s = await newOwner();
  const policy = { ...deploymentDefaultPolicy(tc.ctx), payPayees: [s.dest] };
  const g = await activateTestGrant(tc, s.owner, { autoTools: ["sign", "write"], agentTokenHashes: [s.caller.tokenHash], policy, ...grant });
  return { ...s, grantId: g.grant.id, rulesHash: g.rulesHash };
}

/** An owner holding USDC whose active grant lets this agent pay without asking. */
async function autoPayOwner(): Promise<{ owner: TestOwner; caller: AgentCaller }> {
  const owner = await tc.createOwner({ usdc: "1000000000" });
  const { caller } = await tc.createAgent(owner.userId);
  await activateTestGrant(tc, owner, { autoTools: ["pay"], agentTokenHashes: [caller.tokenHash] });
  return { owner, caller };
}

const pay = (destination: string, amount: string, extra: Record<string, unknown> = {}) => ({ reason: "settle the invoice", destination, amount, ...extra });

const spendOf = async (userId: string, operationId: string) =>
  (await listSpendByOperation(tc.db, userId, operationId)).map((e) => ({ asset: e.asset, amount: e.amount, state: e.state }));
const operationOf = async (userId: string, id: string) => (await getOperation(tc.db, userId, id))!;
const approvalsOf = async (userId: string) => listApprovals(tc.db, { userId });
const chainTxsOf = async (userId: string, operationId: string) =>
  (await listChainTxs(tc.db, userId, operationId)).map((t) => ({ hash: t.hash, status: t.status, network: t.network }));

const XLM_1 = { asset: XLM_SAC, amount: "10000100" }; // 1 XLM + the 100-stroop fee

function expectStatus<S extends ToolResult["status"]>(r: ToolResult, status: S): Extract<ToolResult, { status: S }> {
  expect(r.status, JSON.stringify(r)).toBe(status);
  return r as Extract<ToolResult, { status: S }>;
}

// ---------------------------------------------------------------------------
// Input, wallet, replay
// ---------------------------------------------------------------------------

describe("runTool: input and replay", () => {
  it("throws invalid_request for malformed input or an unknown tool and records nothing", async () => {
    const tool = paymentTool();
    const h = harness({ sign: tool });
    const { owner, caller, dest } = await newOwner();
    await expect(h.operations.runTool(caller, "sign", pay(dest, "1", { reason: "  " }))).rejects.toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/^reason: /),
      details: { issues: expect.any(Array) },
    });
    await expect(h.operations.runTool(caller, "sign", { reason: "x", destination: dest, amount: "-1" })).rejects.toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/^amount: /),
    });
    await expect(h.operations.runTool(caller, "sign", null)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(h.operations.runTool(caller, "write", { reason: "x" })).rejects.toMatchObject({ code: "invalid_request", message: "Unknown tool: write." });
    await expect(h.operations.runTool(caller, "toString" as Tool, { reason: "x" })).rejects.toMatchObject({ code: "invalid_request" });
    expect((await listOperations(tc.db, { userId: owner.userId })).items).toEqual([]);
    expect(tool.calls).toEqual({ resolve: 0, build: 0 });
  });

  it("throws wallet_missing for a user without a wallet", async () => {
    const h = harness({ sign: paymentTool() });
    const { caller, dest } = await newOwner();
    await expect(h.operations.runTool({ ...caller, userId: "user-without-wallet" }, "sign", pay(dest, "1"))).rejects.toMatchObject({ code: "wallet_missing" });
  });

  it("a repeated client_request_id returns the first call's answer without running the tool again", async () => {
    const tool = paymentTool();
    const h = harness({ sign: tool });
    const { owner, caller, dest } = await newOwner();
    const input = pay(dest, "1", { client_request_id: "invoice-42" });
    const first = expectStatus(await h.operations.runTool(caller, "sign", input), "pending_approval");
    const again = await h.operations.runTool(caller, "sign", { ...input, amount: "2" });
    expect(again).toEqual(first);
    expect(tool.calls).toEqual({ resolve: 1, build: 1 });
    expect((await approvalsOf(owner.userId)).map((a) => a.id)).toEqual([first.approval_id]);
    expect((await listOperations(tc.db, { userId: owner.userId })).items).toHaveLength(1);
    // client_request_id is not part of the stored request.
    expect((await operationOf(owner.userId, first.operation_id)).request).toEqual({ reason: "settle the invoice", destination: dest, amount: "1" });

    // Once decided, the stored result.
    await h.approvals.reject(owner.userId, first.approval_id);
    expect(await h.operations.runTool(caller, "sign", input)).toEqual({ status: "rejected", operation_id: first.operation_id, tool: "sign", approval_id: first.approval_id });

    // Another token, or no client_request_id: a new call.
    const other = await tc.createAgent(owner.userId);
    const fresh = expectStatus(await h.operations.runTool(other.caller, "sign", input), "pending_approval");
    expect(fresh.operation_id).not.toBe(first.operation_id);
    const plain = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "pending_approval");
    expect(plain.operation_id).not.toBe(first.operation_id);
  });

  it("a repeat while the first call is still running says so", async () => {
    let started: () => void = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const h = harness({ sign: paymentTool({ hang: () => started() }) });
    const { owner, caller, dest } = await newOwner();
    const input = pay(dest, "1", { client_request_id: "slow-1" });
    void h.operations.runTool(caller, "sign", input);
    await running;
    const replay = expectStatus(await h.operations.runTool(caller, "sign", input), "unknown");
    expect(replay).toMatchObject({ message: STILL_RUNNING_MESSAGE, tx_hashes: [] });
    expect(await operationOf(owner.userId, replay.operation_id)).toMatchObject({ status: "received" });

    // A restart finds it before anything was built: failed, nothing spent.
    const restarted = harness({ sign: paymentTool() });
    await restarted.approvals.reconcile();
    expect(await operationOf(owner.userId, replay.operation_id)).toMatchObject({ status: "failed", result: { status: "failed", error: { code: "interrupted" } } });
  });
});

// ---------------------------------------------------------------------------
// Deny
// ---------------------------------------------------------------------------

describe("runTool: deny", () => {
  it("never creates an approval or an event, and asks nothing of Privy", async () => {
    const tool = paymentTool();
    const h = harness({ sign: tool });
    const { owner, caller, dest } = await newOwner();
    const rawSigns = tc.privy.rawSignCount;
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "11")), "denied");
    expect(r).toEqual({ status: "denied", operation_id: r.operation_id, tool: "sign", rule: "cap.per_call", reason: expect.stringContaining(RULES["cap.per_call"].text) });
    // Decided on the input alone: nothing was resolved or built.
    expect(tool.calls).toEqual({ resolve: 0, build: 0 });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "denied", verdict: "deny", rule: "cap.per_call", result: r });
    expect(await approvalsOf(owner.userId)).toEqual([]);
    expect(h.events.forUser(owner.userId)).toEqual([]);
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([]);
    expect(tc.privy.rawSignCount).toBe(rawSigns);
  });

  it("denies the same way under an active grant (D1.11)", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await autoOwner();
    const rawSigns = tc.privy.rawSignCount;
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "11")), "denied");
    expect(r.rule).toBe("cap.per_call");
    expect(await approvalsOf(owner.userId)).toEqual([]);
    expect(h.events.forUser(owner.userId)).toEqual([]);
    expect(tc.privy.rawSignCount).toBe(rawSigns);
  });

  it("checks again on what resolve found", async () => {
    const tool = paymentTool({ adjust: (i) => ({ ...i, amount: "11" }) });
    const h = harness({ sign: tool });
    const { owner, caller, dest } = await newOwner();
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "denied");
    expect(r.rule).toBe("cap.per_call");
    expect(tool.calls).toEqual({ resolve: 1, build: 0 });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "denied", effects: { intent: { destination: dest, amount: "11" } } });
  });

  it("denies a URL the pay guard refused during the lookup (pay_url_blocked), in both modes; other lookup errors fail", async () => {
    const blocked = new PeraError("pay_url_blocked", "demo.pera.test resolves to 10.0.0.8, a private address.", { details: { stage: "connect", reason: "private_address" } });
    const h = harness({ sign: paymentTool({ resolveError: blocked }) });
    for (const who of [await newOwner(), await autoOwner()]) {
      const rawSigns = tc.privy.rawSignCount;
      const r = expectStatus(await h.operations.runTool(who.caller, "sign", pay(who.dest, "1")), "denied");
      expect(r).toEqual({ status: "denied", operation_id: r.operation_id, tool: "sign", rule: "pay_url_blocked", reason: `${RULES.pay_url_blocked.text} ${blocked.message}` });
      expect(await operationOf(who.owner.userId, r.operation_id)).toMatchObject({ status: "denied", verdict: "deny", rule: "pay_url_blocked", result: r });
      expect(await approvalsOf(who.owner.userId)).toEqual([]);
      expect(h.events.forUser(who.owner.userId)).toEqual([]);
      expect(tc.privy.rawSignCount).toBe(rawSigns);
    }
    const other = harness({ sign: paymentTool({ resolveError: new PeraError("pay_timeout", "The resource did not answer within 5 s.") }) });
    const { caller, dest } = await newOwner();
    expect(expectStatus(await other.operations.runTool(caller, "sign", pay(dest, "1")), "failed").error).toMatchObject({ code: "pay_timeout" });
  });

  describe("a swap route that builds what pera refuses to sign (plan 5.4)", () => {
    /** Soroswap's test USDC: the fake's default quote (the recorded router quote) sells 1 XLM for it. */
    const SUSDC = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";
    const swapInput = { reason: "rebalance", asset_in: "XLM", asset_out: SUSDC, amount: "1" };

    afterEach(() => {
      tc.useSoroswap({});
    });

    /**
     * POST /quote/build: the router swap of the quote sent back, for `from`, with `tamper` applied. Its
     * sequence is never the owner's next one, so building step 0 always quotes and builds again.
     */
    function buildReply(body: unknown, tamper: { recipient?: string; contract?: string } = {}): FakeReply {
      const b = body as { quote: { assetIn: string; assetOut: string; amountIn: string; otherAmountThreshold: string }; from: string };
      const envelope = swapTx({
        kind: "router",
        owner: b.from,
        contract: tamper.contract ?? TEST_SOROSWAP_ROUTER,
        recipient: tamper.recipient ?? b.from,
        tokenIn: b.quote.assetIn,
        tokenOut: b.quote.assetOut,
        amountIn: BigInt(b.quote.amountIn),
        minOut: BigInt(b.quote.otherAmountThreshold),
      });
      return { status: 201, body: { xdr: envelope } };
    }

    /** An owner without a grant, and one whose grant lets this agent swap without asking. */
    async function bothModes(): Promise<Setup[]> {
      const asked = await newOwner();
      const auto = await newOwner();
      await activateTestGrant(tc, auto.owner, { autoTools: ["swap"], agentTokenHashes: [auto.caller.tokenHash] });
      return [asked, auto];
    }

    it("denies a Soroswap build that pays a stranger with swap_recipient_not_owner, in both modes, and never tries the classic path", async () => {
      const calls = tc.useSoroswap({ build: (body) => buildReply(body, { recipient: STRANGER }) })!;
      const h = harness({ swap: swapTool });
      for (const who of await bothModes()) {
        const rawSigns = tc.privy.rawSignCount;
        const queries = tc.chain.pathQueries.length;
        const r = expectStatus(await h.operations.runTool(who.caller, "swap", swapInput), "denied");
        expect(r).toEqual({ status: "denied", operation_id: r.operation_id, tool: "swap", rule: "swap_recipient_not_owner", reason: expect.stringContaining(STRANGER) });
        expect(r.reason.startsWith(`${RULES.swap_recipient_not_owner.text} pera refused the swap transaction: `)).toBe(true);
        expect(await operationOf(who.owner.userId, r.operation_id)).toMatchObject({ status: "denied", verdict: "deny", rule: "swap_recipient_not_owner", result: r });
        expect(await approvalsOf(who.owner.userId)).toEqual([]);
        expect(h.events.forUser(who.owner.userId)).toEqual([]);
        expect(await spendOf(who.owner.userId, r.operation_id)).toEqual([]);
        expect(tc.privy.rawSignCount).toBe(rawSigns);
        expect(tc.chain.pathQueries).toHaveLength(queries);
      }
      expect(calls.map((c) => c.path)).toEqual(["/quote", "/quote/build", "/quote", "/quote/build"]);
    });

    it("denies the same way when step 0 is quoted and built again and that build pays a stranger", async () => {
      let builds = 0;
      const calls = tc.useSoroswap({ build: (body) => buildReply(body, ++builds === 1 ? {} : { recipient: STRANGER }) })!;
      const h = harness({ swap: swapTool });
      const { owner, caller } = await newOwner();
      const r = expectStatus(await h.operations.runTool(caller, "swap", swapInput), "denied");
      expect(r).toMatchObject({ rule: "swap_recipient_not_owner", reason: expect.stringContaining(STRANGER) });
      // resolve()'s build passed; it is not the owner's next transaction, so step 0 was quoted and built again.
      expect(calls.map((c) => c.path)).toEqual(["/quote", "/quote/build", "/quote", "/quote/build"]);
      expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "denied", verdict: "deny", rule: "swap_recipient_not_owner", effects: { intent: { route: "soroswap" } } });
      expect(await approvalsOf(owner.userId)).toEqual([]);
      expect(h.events.forUser(owner.userId)).toEqual([]);
    });

    it("denies any other refused route transaction (here another contract) with swap_xdr_rejected, in both modes", async () => {
      tc.useSoroswap({ build: (body) => buildReply(body, { contract: OTHER_CONTRACT }) });
      const h = harness({ swap: swapTool });
      for (const who of await bothModes()) {
        const rawSigns = tc.privy.rawSignCount;
        const r = expectStatus(await h.operations.runTool(who.caller, "swap", swapInput), "denied");
        expect(r).toMatchObject({ rule: "swap_xdr_rejected", reason: expect.stringContaining(OTHER_CONTRACT) });
        expect(r.reason.startsWith(`${RULES.swap_xdr_rejected.text} pera refused the swap transaction: `)).toBe(true);
        expect(await operationOf(who.owner.userId, r.operation_id)).toMatchObject({ status: "denied", verdict: "deny", rule: "swap_xdr_rejected", result: r });
        expect(await approvalsOf(who.owner.userId)).toEqual([]);
        expect(h.events.forUser(who.owner.userId)).toEqual([]);
        expect(tc.privy.rawSignCount).toBe(rawSigns);
      }
    });
  });

  it("denies the 11th open card with too_many_pending", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    for (let i = 0; i < 10; i++) expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "pending_approval");
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "denied");
    expect(r).toMatchObject({ rule: "too_many_pending", reason: RULES.too_many_pending.text });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "denied", verdict: "deny", rule: "too_many_pending" });
    expect(await approvalsOf(owner.userId)).toHaveLength(10);
    expect(h.events.ofType("approval.requested", owner.userId)).toHaveLength(10);
  });
});

// ---------------------------------------------------------------------------
// Ask
// ---------------------------------------------------------------------------

describe("runTool: ask", () => {
  it("without a grant: a card, approval.requested, and nothing signed by pera", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const rawSigns = tc.privy.rawSignCount;
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "pending_approval");
    expect(r).toMatchObject({ rule: "no_grant", reason: RULES.no_grant.text });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "pending_approval", verdict: "ask", rule: "no_grant", mode: "ask" });
    expect(h.events.ofType("approval.requested", owner.userId)).toHaveLength(1);
    expect(tc.privy.rawSignCount).toBe(rawSigns);
  });

  it("asks when the grant has expired (grant_expired), without signing", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await autoOwner({ expiresInMs: 60_000 });
    tc.clock.advance(60_000);
    const rawSigns = tc.privy.rawSignCount;
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "pending_approval");
    expect(r.rule).toBe("grant_expired");
    expect(tc.privy.rawSignCount).toBe(rawSigns);
    expect(h.ended).toEqual([]);
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([]);
  });

  it("asks an assistant the grant does not name (agent_not_in_grant)", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, dest } = await autoOwner();
    const stranger = await tc.createAgent(owner.userId);
    const rawSigns = tc.privy.rawSignCount;
    const r = expectStatus(await h.operations.runTool(stranger.caller, "sign", pay(dest, "1")), "pending_approval");
    expect(r.rule).toBe("agent_not_in_grant");
    expect(tc.privy.rawSignCount).toBe(rawSigns);
  });

  it("ends the grant when pera.grant was removed on chain (record_removed), then asks", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest, grantId } = await autoOwner();
    tc.chain.setData(owner.wallet.address, GRANT_DATA_NAME, null);
    const rawSigns = tc.privy.rawSignCount;
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "pending_approval");
    expect(r).toMatchObject({ rule: "grant_ended", reason: `${RULES.grant_ended.text} Reason: record_removed.` });
    expect(h.ended).toEqual([{ userId: owner.userId, id: grantId, reason: "record_removed" }]);
    expect(await getGrant(tc.db, owner.userId, grantId)).toMatchObject({ status: "ended", endReason: "record_removed" });
    expect(h.events.forUser(owner.userId).map((e) => e.type)).toEqual(["grant.ended", "approval.requested"]);
    expect(tc.privy.rawSignCount).toBe(rawSigns);
  });

  it("ends the grant when pera.grant holds another hash", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest, grantId } = await autoOwner();
    tc.chain.setData(owner.wallet.address, GRANT_DATA_NAME, Buffer.alloc(32, 7));
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "pending_approval");
    expect(r.rule).toBe("grant_ended");
    expect(h.ended).toEqual([{ userId: owner.userId, id: grantId, reason: "record_removed" }]);
  });

  it("still asks when ending such a grant fails (grant_record_mismatch)", async () => {
    const h = harness({ sign: paymentTool() }, { endFails: true });
    const { owner, caller, dest, grantId } = await autoOwner();
    tc.chain.setData(owner.wallet.address, GRANT_DATA_NAME, null);
    const rawSigns = tc.privy.rawSignCount;
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "pending_approval");
    expect(r.rule).toBe("grant_record_mismatch");
    expect(await getGrant(tc.db, owner.userId, grantId)).toMatchObject({ status: "active" });
    expect(tc.privy.rawSignCount).toBe(rawSigns);
  });
});

// ---------------------------------------------------------------------------
// Auto
// ---------------------------------------------------------------------------

describe("runTool: auto", () => {
  it("signs with pera's signer: one raw_sign with the per-hash key, spend settled, operation.succeeded", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await autoOwner();
    const before = tc.privy.rawSignCount;
    const destBefore = tc.chain.xlmOf(dest)!;
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "succeeded");
    const hash = r.tx_hashes[0]!;
    expect(r).toEqual({
      status: "succeeded",
      operation_id: r.operation_id,
      tool: "sign",
      mode: "auto",
      tx_hashes: [hash],
      explorer: [stellarTxUrl(hash)],
      result: { paid: "1", hash },
    });
    expect(tc.privy.rawSignCalls.slice(before)).toEqual([
      {
        walletId: owner.wallet.privyWalletId,
        hashHex: hash,
        idempotencyKey: idempotencyKeyFor(r.operation_id, hash),
        requestExpiryMs: tc.clock.now() + 30_000,
        outcome: "signed",
      },
    ]);
    expect(tc.chain.xlmOf(dest)).toBe(destBefore + 10_000_000n);
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ ...XLM_1, state: "settled" }]);
    expect(await chainTxsOf(owner.userId, r.operation_id)).toEqual([{ hash, status: "succeeded", network: STELLAR_NETWORK }]);
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "succeeded", verdict: "allow", rule: "grant_allow", mode: "auto", result: r });
    expect(h.events.forUser(owner.userId).map((e) => ({ type: e.type, payload: e.payload }))).toEqual([
      { type: "operation.succeeded", payload: { operationId: r.operation_id, tool: "sign", mode: "auto", status: "succeeded", txHashes: [hash] } },
    ]);
    expect(await approvalsOf(owner.userId)).toEqual([]);
  });

  it("runs every step, each built after the previous one landed, one raw_sign per signature", async () => {
    const h = harness({ write: stepsTool(["step_one", "step_two"]) });
    const { owner, caller } = await autoOwner();
    const before = tc.privy.rawSignCount;
    const r = expectStatus(await h.operations.runTool(caller, "write", { reason: "two calls" }), "succeeded");
    expect(r.tx_hashes).toHaveLength(2);
    expect(tc.privy.rawSignCalls.slice(before).map((c) => ({ hashHex: c.hashHex, key: c.idempotencyKey, outcome: c.outcome }))).toEqual(
      r.tx_hashes.map((hash) => ({ hashHex: hash, key: idempotencyKeyFor(r.operation_id, hash), outcome: "signed" })),
    );
    // Step 2 used the sequence step 1 consumed.
    const [one, two] = tc.chain.submissions.slice(-2).map((s) => TransactionBuilder.fromXDR(s.xdr, Networks.TESTNET) as unknown as { sequence: string });
    expect(BigInt(two!.sequence)).toBe(BigInt(one!.sequence) + 1n);
    const spend = await spendOf(owner.userId, r.operation_id);
    expect(spend.length).toBeGreaterThan(0);
    expect(spend.every((e) => e.state === "settled")).toBe(true);
    expect(h.events.ofType("operation.succeeded", owner.userId)).toHaveLength(1);
  });

  it("fails a later step that is no longer allowed (step_not_allowed) and keeps what landed", async () => {
    const h = harness({ write: stepsTool(["step_one", "pay_alice"]) });
    const { owner, caller } = await autoOwner();
    const stop = tc.chain.simulateCall(TEST_DEMO_CONTRACT_ID, "pay_alice", { events: [sacTransferEvent("USDC", owner.wallet.address, ALICE, 1n)] });
    try {
      const before = tc.privy.rawSignCount;
      const r = expectStatus(await h.operations.runTool(caller, "write", { reason: "two calls" }), "failed");
      expect(r.error.code).toBe("step_not_allowed");
      expect(r.error.message).toMatch(/^Step 2 \(pay_alice\) is no longer allowed without the owner: /);
      expect(r.tx_hashes).toHaveLength(1);
      expect(tc.privy.rawSignCount).toBe(before + 1);
      const op = await operationOf(owner.userId, r.operation_id);
      expect(op).toMatchObject({ status: "failed", verdict: "allow", result: r });
      expect(op.rule).not.toBe("grant_allow");
      // Step 1's fee stays spent; nothing stays reserved.
      const spend = await spendOf(owner.userId, r.operation_id);
      expect(spend.map((e) => e.state)).toEqual(["settled"]);
    } finally {
      stop();
    }
  });

  it("an unexpected error after a step landed: failed, with the step's hash and a warning not to retry", async () => {
    const base = stepsTool(["step_one", "step_two"]);
    const tool: typeof base = {
      ...base,
      async build(intent, index, done, tctx) {
        if (index === 1) throw new Error("socket hang up");
        return base.build(intent, index, done, tctx);
      },
    };
    const h = harness({ write: tool });
    const { owner, caller } = await autoOwner();
    const r = expectStatus(await h.operations.runTool(caller, "write", { reason: "two calls" }), "failed");
    expect(r.tx_hashes).toHaveLength(1);
    expect(r.error).toEqual({
      code: "internal_error",
      message: "pera hit an unexpected error while running this call. 1 step had already reached the network, or may have (see tx_hashes): do not retry this call.",
    });
    expect(JSON.stringify(r)).not.toContain("socket hang up");
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "failed", result: r });
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["settled"]);
  });

  it("a later step whose build is refused (swap_xdr_rejected, pay_url_blocked) fails with step_not_allowed and the rule, never a deny: what landed stays", async () => {
    const refusals = [
      {
        rule: "swap_recipient_not_owner",
        error: new PeraError("swap_xdr_rejected", "pera refused the swap transaction: to is a stranger, not the owner", {
          details: { step: "swap", problems: [{ code: "recipient_not_owner", message: "to is a stranger, not the owner" }] },
        }),
      },
      { rule: "pay_url_blocked", error: new PeraError("pay_url_blocked", "Redirects are not followed (HTTP 302).", { details: { stage: "response", reason: "redirect", status: 302 } }) },
    ] as const;
    for (const refusal of refusals) {
      const base = stepsTool(["step_one", "step_two"]);
      const tool: typeof base = {
        ...base,
        async build(intent, index, done, tctx) {
          if (index === 1) throw refusal.error;
          return base.build(intent, index, done, tctx);
        },
      };
      const h = harness({ write: tool });
      const { owner, caller } = await autoOwner();
      const before = tc.privy.rawSignCount;
      const r = expectStatus(await h.operations.runTool(caller, "write", { reason: "two calls" }), "failed");
      expect(r.error).toEqual({
        code: "step_not_allowed",
        message: `Step 2 (step_two) is no longer allowed without the owner: ${RULES[refusal.rule].text} ${refusal.error.message}`,
      });
      expect(r.tx_hashes).toHaveLength(1);
      expect(tc.privy.rawSignCount).toBe(before + 1);
      expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "failed", verdict: "allow", rule: refusal.rule, result: r });
      expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["settled"]);
      expect(await approvalsOf(owner.userId)).toEqual([]);
    }
  });

  it.each([
    ["answers the payment's own 402 read with a redirect", "redirect", 2],
    ["moves to a private address before the payment's own 402 read", "private", 1],
  ] as const)("denies a payment when the host %s (pay_url_blocked): nothing is signed, the reservation is freed", async (_name, turn, reads) => {
    const sent: string[] = [];
    let address = TEST_PUBLIC_IP;
    const offer = { scheme: "exact", network: "stellar:testnet", asset: USDC.sac, amount: "100000", payTo: FAKE_PAY_TO, maxTimeoutSeconds: 60, extra: { areFeesSponsored: true } };
    const paymentRequired = (url: URL) => Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: url.href }, accepts: [offer] })).toString("base64");
    const payFetch = tc.usePayFetch({
      lookup: async () => [{ address, family: 4 }],
      transport: async (url) => {
        sent.push(url.href);
        // The call's read gets the 402; the payment's own read, right after it, does not.
        if (turn === "redirect" && sent.length >= 2) return new Response(null, { status: 302, headers: { location: "http://10.0.0.8/" } });
        if (turn === "private") address = "10.0.0.8";
        return new Response(JSON.stringify({ error: "payment required" }), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": paymentRequired(url) } });
      },
    });
    try {
      const h = harness({ pay: payTool });
      const { owner, caller } = await autoPayOwner();
      const rawSigns = tc.privy.rawSignCount;
      const r = expectStatus(await h.operations.runTool(caller, "pay", { reason: "weather for the trip", url: "https://demo.pera.test/weather" }), "denied");
      expect(sent).toHaveLength(reads);
      expect(r).toEqual({ status: "denied", operation_id: r.operation_id, tool: "pay", rule: "pay_url_blocked", reason: expect.any(String) });
      expect(r.reason.startsWith(`${RULES.pay_url_blocked.text} `)).toBe(true);
      expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "denied", verdict: "deny", rule: "pay_url_blocked", result: r });
      // Reserved once the call was allowed, freed with the deny.
      expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ asset: USDC.sac, amount: "100000", state: "released" }]);
      expect(tc.privy.rawSignCount).toBe(rawSigns);
      expect(await approvalsOf(owner.userId)).toEqual([]);
      expect(h.events.forUser(owner.userId)).toEqual([]);
    } finally {
      await payFetch.close();
      tc.usePayFetch();
    }
  });

  it("a trustline, then a swap built to pay a stranger: failed step_not_allowed with swap_recipient_not_owner; the trustline stays, the swap is never signed", async () => {
    const { owner, caller } = await newOwner();
    const address = owner.wallet.address;
    await activateTestGrant(tc, owner, { autoTools: ["swap"], agentTokenHashes: [caller.tokenHash] });
    const nowSec = (): number => Math.floor(tc.clock.now() / 1000);
    // 1 XLM → 2.3752475 Circle USDC (the recorded strict-send rate); otherAmountThreshold at exactly the slippage asked for.
    const out = (amountIn: bigint): bigint => (amountIn * 23_752_475n) / 10_000_000n;
    tc.useSoroswap({
      quote: (body) => {
        const b = body as { assetIn: string; assetOut: string; amount: string; slippageBps: number };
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
            platform: "router",
            rawTrade: { amountIn: b.amount, amountOutMin: minOut, path },
            routePlan: [{ swapInfo: { protocol: "soroswap", path }, percent: "100" }],
          },
        };
      },
      build: (body) => {
        if (!tc.chain.trustlineOf(address, "USDC")) {
          // Soroswap's 428 for an owner without a USDC trustline, carrying the owner's unsigned changeTrust.
          const changeTrust = classicTx({ source: address, ops: [Operation.changeTrust({ asset: TESTNET_USDC })], sequence: tc.chain.sequenceOf(address)!.toString(), maxTime: nowSec() + 180 });
          return { status: 428, body: { action: "CREATE_TRUSTLINE", message: "Trustline required", actionData: { xdr: changeTrust, signer: address, assetCode: "USDC", assetIssuer: USDC.issuer } } };
        }
        // Once the trustline landed: the router swap as the owner's next transaction, paying a stranger.
        const b = body as { quote: { assetIn: string; assetOut: string; amountIn: string; otherAmountThreshold: string }; from: string };
        const envelope = swapTx({
          kind: "router",
          owner: b.from,
          contract: TEST_SOROSWAP_ROUTER,
          recipient: STRANGER,
          tokenIn: b.quote.assetIn,
          tokenOut: b.quote.assetOut,
          amountIn: BigInt(b.quote.amountIn),
          minOut: BigInt(b.quote.otherAmountThreshold),
          sequence: tc.chain.sequenceOf(b.from)!.toString(),
        });
        return { status: 201, body: { xdr: envelope } };
      },
    });
    try {
      const h = harness({ swap: swapTool });
      const before = tc.privy.rawSignCount;
      const r = expectStatus(await h.operations.runTool(caller, "swap", { reason: "rebalance", asset_in: "XLM", asset_out: "USDC", amount: "1" }), "failed");
      expect(r.error.code).toBe("step_not_allowed");
      expect(r.error.message.startsWith(`Step 2 (swap) is no longer allowed without the owner: ${RULES.swap_recipient_not_owner.text} pera refused the swap transaction: `)).toBe(true);
      expect(r.error.message).toContain(STRANGER);
      expect(r.tx_hashes).toHaveLength(1);
      // The trustline's signature only.
      expect(tc.privy.rawSignCount).toBe(before + 1);
      expect(tc.chain.trustlineOf(address, "USDC")).toMatchObject({ balance: 0n });
      expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "failed", verdict: "allow", rule: "swap_recipient_not_owner", result: r });
      // The trustline's fee stays spent; nothing stays reserved.
      const spend = await spendOf(owner.userId, r.operation_id);
      expect(spend.filter((e) => e.state === "reserved")).toEqual([]);
      expect(spend.some((e) => e.state === "settled")).toBe(true);
      expect(await approvalsOf(owner.userId)).toEqual([]);
    } finally {
      tc.useSoroswap({});
    }
  });

  it("an unexpected error before anything reached the network keeps the plain message", async () => {
    const h = harness({ sign: paymentTool({ resolveError: new Error("socket hang up") }) });
    const { caller, dest } = await autoOwner();
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "failed");
    expect(r.error).toEqual({ code: "internal_error", message: "pera hit an unexpected error while running this call." });
    expect(r.tx_hashes).toEqual([]);
  });

  it("denies with signer_removed and ends the grant (signer_missing) when pera's signer is gone", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest, grantId } = await autoOwner();
    tc.privy.removeSigners(owner.wallet.privyWalletId);
    const rawSigns = tc.privy.rawSignCount;
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "denied");
    expect(r).toEqual({ status: "denied", operation_id: r.operation_id, tool: "sign", rule: "signer_removed", reason: RULES.signer_removed.text });
    expect(tc.privy.rawSignCount).toBe(rawSigns);
    expect(h.ended).toEqual([{ userId: owner.userId, id: grantId, reason: "signer_missing" }]);
    expect(await getGrant(tc.db, owner.userId, grantId)).toMatchObject({ status: "ended", endReason: "signer_missing" });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "denied", verdict: "deny", rule: "signer_removed" });
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["released"]);
    expect(h.events.forUser(owner.userId).map((e) => e.type)).toEqual(["grant.ended"]);
    expect(await approvalsOf(owner.userId)).toEqual([]);

    // The next call finds the grant ended and asks.
    const next = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "pending_approval");
    expect(next).toMatchObject({ rule: "grant_ended", reason: `${RULES.grant_ended.text} Reason: signer_missing.` });
  });

  it("tx_bad_seq: rebuilds on the fresh sequence and tries again, holding one reservation", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await autoOwner();
    const submissions = tc.chain.submissions.length;
    tc.chain.failNext({ resultCode: "tx_bad_seq" });
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "succeeded");
    expect(tc.chain.submissions.slice(submissions).map((s) => s.result.status)).toEqual(["failed", "success"]);
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ ...XLM_1, state: "settled" }]);
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "succeeded", effects: { outcomes: [{ status: "succeeded" }] } });
  });

  it("tx_bad_seq on every try: failed after the retries, reservation freed", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await autoOwner();
    const submissions = tc.chain.submissions.length;
    for (let i = 0; i <= MAX_BAD_SEQUENCE_RETRIES; i++) tc.chain.failNext({ resultCode: "tx_bad_seq" });
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "failed");
    expect(r.error.code).toBe("tx_bad_seq");
    expect(tc.chain.submissions.length - submissions).toBe(MAX_BAD_SEQUENCE_RETRIES + 1);
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["released"]);
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "failed", result: r });
  });

  it("a transaction applied on chain that failed fails the call; its fee stays settled, the rest is freed", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await autoOwner();
    tc.chain.failNext({ resultCode: "tx_failed", operationCodes: ["op_underfunded"] });
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "failed");
    expect(r.error.code).toBe("tx_failed");
    expect(r.tx_hashes).toHaveLength(1);
    // tx_failed is applied: the network charged the 100-stroop fee (plan 5.2).
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => [e.amount, e.state]).sort()).toEqual([
      ["100", "settled"],
      ["10000000", "released"],
    ]);
    expect(await chainTxsOf(owner.userId, r.operation_id)).toEqual([{ hash: r.tx_hashes[0], status: "failed", network: STELLAR_NETWORK }]);
  });

  it("an unknown outcome that landed: unknown, then resolveUnknown makes it succeeded", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await autoOwner();
    tc.chain.timeoutNext({ applied: true });
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "unknown");
    expect(r).toMatchObject({ message: UNKNOWN_MESSAGE, tx_hashes: [expect.any(String)] });
    const spend = await listSpendByOperation(tc.db, owner.userId, r.operation_id);
    expect(spend.map((e) => e.state)).toEqual(["unknown"]);
    // validUntil is the transaction's maxTime: 120 s after it was built.
    expect(spend[0]!.validUntil).toBe(new Date(Math.floor(tc.clock.now() / 1000) * 1000 + 120_000).toISOString());

    expect(await h.approvals.resolveUnknown()).toBeGreaterThanOrEqual(1);
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "succeeded", result: { status: "succeeded", mode: "auto", tx_hashes: r.tx_hashes } });
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ ...XLM_1, state: "settled" }]);
    expect(h.events.ofType("operation.succeeded", owner.userId)).toHaveLength(1);
  });

  it("an unknown outcome that never landed: failed not_on_chain once the transaction expired", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await autoOwner();
    tc.chain.timeoutNext({ applied: false });
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "unknown");
    const spend = await listSpendByOperation(tc.db, owner.userId, r.operation_id);
    await h.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "unknown" });
    // At maxTime RPC may still be behind: not found is final NOT_FOUND_GRACE_MS later.
    tc.clock.set(Date.parse(spend[0]!.validUntil!));
    await h.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "unknown" });
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["unknown"]);
    tc.clock.set(Date.parse(spend[0]!.validUntil!) + NOT_FOUND_GRACE_MS);
    await h.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "failed", result: { status: "failed", error: { code: "not_on_chain" } } });
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["released"]);
  });

  it("a signed transaction handed back unsent: failed on chain keeps its fee settled; never seen, freed NOT_FOUND_GRACE_MS after its maxTime", async () => {
    const h = harness({ sign: paymentTool({ submit: false }) });
    const { owner, caller, dest } = await autoOwner();
    const signedOf = async (operationId: string) => (await operationOf(owner.userId, operationId)).effects as { outcomes: { result: { signed_xdr: string; hash: string } }[] };

    const sent = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "succeeded");
    const { signed_xdr, hash } = (await signedOf(sent.operation_id)).outcomes[0]!.result;
    const spend = await listSpendByOperation(tc.db, owner.userId, sent.operation_id);
    expect(spend.map((e) => e.state)).toEqual(["unknown"]);
    // The agent sends it; the network applies it and it fails: the fee is charged.
    tc.chain.failNext({ resultCode: "tx_failed", operationCodes: ["op_underfunded"] });
    expect(await tc.chain.submit(signed_xdr)).toMatchObject({ status: "failed", rejected: false });
    tc.clock.set(Date.parse(spend[0]!.validUntil!));
    await h.approvals.resolveUnknown();
    expect((await spendOf(owner.userId, sent.operation_id)).map((e) => [e.amount, e.state]).sort()).toEqual([
      ["100", "settled"],
      ["10000000", "released"],
    ]);
    expect(await chainTxsOf(owner.userId, sent.operation_id)).toEqual([{ hash, status: "failed", network: STELLAR_NETWORK }]);

    const kept = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "succeeded");
    const keptSpend = await listSpendByOperation(tc.db, owner.userId, kept.operation_id);
    // At its maxTime RPC may still be behind: not found is not final yet.
    tc.clock.set(Date.parse(keptSpend[0]!.validUntil!));
    await h.approvals.resolveUnknown();
    expect((await spendOf(owner.userId, kept.operation_id)).map((e) => e.state)).toEqual(["unknown"]);
    expect((await chainTxsOf(owner.userId, kept.operation_id)).map((t) => t.status)).toEqual(["unknown"]);
    tc.clock.set(Date.parse(keptSpend[0]!.validUntil!) + NOT_FOUND_GRACE_MS);
    await h.approvals.resolveUnknown();
    expect((await spendOf(owner.userId, kept.operation_id)).map((e) => e.state)).toEqual(["released"]);
    expect((await chainTxsOf(owner.userId, kept.operation_id)).map((t) => t.status)).toEqual(["failed"]);
    expect(await operationOf(owner.userId, kept.operation_id)).toMatchObject({ status: "succeeded" });
  });

  it("ten auto calls at once never pass the daily cap together", async () => {
    const h = harness({ sign: paymentTool() });
    const s = await newOwner();
    const base = deploymentDefaultPolicy(tc.ctx);
    // 5 XLM a day (1 per call); each call is 0.99999 XLM + the 100-stroop fee = exactly 1 XLM.
    const policy = { ...base, payPayees: [s.dest], perCall: { ...base.perCall, [XLM_SAC]: "10000000" }, daily: { ...base.daily, [XLM_SAC]: "50000000" } };
    await activateTestGrant(tc, s.owner, { autoTools: ["sign"], agentTokenHashes: [s.caller.tokenHash], policy });
    const results = await Promise.all(Array.from({ length: 10 }, () => h.operations.runTool(s.caller, "sign", pay(s.dest, "0.99999"))));

    const succeeded = results.filter((r) => r.status === "succeeded");
    for (const r of results.filter((x) => x.status !== "succeeded")) {
      const ok = (r.status === "denied" && r.rule === "cap.daily") || (r.status === "failed" && r.error.code === "step_not_allowed");
      expect(ok, JSON.stringify(r)).toBe(true);
    }
    // Every allowed call landed (a tx_bad_seq from the shared sequence is rebuilt under the account lock).
    expect(succeeded).toHaveLength(5);
    expect(await loadUsage(tc.ctx, s.owner.userId)).toEqual({ [XLM_SAC]: "50000000" });
    for (const r of results) {
      const states = (await spendOf(s.owner.userId, r.operation_id)).map((e) => e.state);
      expect(states.every((st) => st === (r.status === "succeeded" ? "settled" : "released"))).toBe(true);
    }
  });

  it("Privy unavailable: failed privy_failed, nothing sent, reservation freed", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await autoOwner();
    const submissions = tc.chain.submissions.length;
    tc.privy.failNext("wallets.raw_sign", "unavailable");
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "failed");
    expect(r).toMatchObject({ error: { code: "privy_failed" }, tx_hashes: [] });
    expect(tc.chain.submissions).toHaveLength(submissions);
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["released"]);
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "failed", result: r });
  });
});

// ---------------------------------------------------------------------------
// Errors and restarts
// ---------------------------------------------------------------------------

describe("runTool: errors and restarts", () => {
  it("an error in the tool fails the call with its code; anything else stays internal", async () => {
    const { owner, caller, dest } = await newOwner();
    const quoted = harness({ sign: paymentTool({ resolveError: new PeraError("quote_failed", "No route for this pair.") }) });
    const r = expectStatus(await quoted.operations.runTool(caller, "sign", pay(dest, "1")), "failed");
    expect(r).toEqual({ status: "failed", operation_id: r.operation_id, tool: "sign", error: { code: "quote_failed", message: "No route for this pair." }, tx_hashes: [] });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "failed", result: r });

    const broken = harness({ sign: paymentTool({ resolveError: new Error("connection string postgres://user:hunter2@db") }) });
    const internal = expectStatus(await broken.operations.runTool(caller, "sign", pay(dest, "1")), "failed");
    expect(internal.error.code).toBe("internal_error");
    expect(JSON.stringify(internal)).not.toContain("hunter2");
    expect(await approvalsOf(owner.userId)).toEqual([]);
  });

  it("a restart during an auto submit: reconcile finds the transaction on chain and finishes the call", async () => {
    const stall = stallingGateway(tc.chain, { forward: true });
    const before = harness({ sign: paymentTool() }, { ctx: { ...tc.ctx, stellar: stall } });
    const { owner, caller, dest } = await autoOwner();
    void before.operations.runTool(caller, "sign", pay(dest, "1"));
    const hash = await stall.submitted;
    const [op] = (await listOperations(tc.db, { userId: owner.userId })).items;
    expect(op).toMatchObject({ status: "running", mode: "auto" });
    expect(await chainTxsOf(owner.userId, op!.id)).toEqual([{ hash, status: "pending", network: STELLAR_NETWORK }]);

    const after = harness({ sign: paymentTool() });
    await after.approvals.reconcile();
    expect(await operationOf(owner.userId, op!.id)).toMatchObject({ status: "succeeded", result: { status: "succeeded", mode: "auto", tx_hashes: [hash] } });
    expect(await spendOf(owner.userId, op!.id)).toEqual([{ ...XLM_1, state: "settled" }]);
    expect(after.events.ofType("operation.succeeded", owner.userId)).toHaveLength(1);
  });

  it("a restart during an auto submit that never reached the network: unknown, then failed once expired", async () => {
    const stall = stallingGateway(tc.chain, { forward: false });
    const before = harness({ sign: paymentTool() }, { ctx: { ...tc.ctx, stellar: stall } });
    const { owner, caller, dest } = await autoOwner();
    void before.operations.runTool(caller, "sign", pay(dest, "1"));
    await stall.submitted;
    const [op] = (await listOperations(tc.db, { userId: owner.userId })).items;

    const after = harness({ sign: paymentTool() });
    await after.approvals.reconcile();
    expect(await operationOf(owner.userId, op!.id)).toMatchObject({ status: "unknown", result: { status: "unknown" } });
    const spend = await listSpendByOperation(tc.db, owner.userId, op!.id);
    expect(spend.map((e) => e.state)).toEqual(["unknown"]);
    tc.clock.set(Date.parse(spend[0]!.validUntil!) + NOT_FOUND_GRACE_MS);
    await after.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, op!.id)).toMatchObject({ status: "failed", result: { error: { code: "not_on_chain" } } });
    expect((await spendOf(owner.userId, op!.id)).map((e) => e.state)).toEqual(["released"]);
  });

  it("a restart after an authorization reached the tool: unknown with the spend still counted, never released", async () => {
    // The step signs a message (as pay signs its x402 authorization), then the process "dies" while the artefact may be out.
    let signed: () => void = () => {};
    const signedOnce = new Promise<void>((resolve) => {
      signed = resolve;
    });
    const base = paymentTool();
    const tool: ToolDefinition<PayInput, PayIntent> = {
      ...base,
      async build(intent, index, done, tctx) {
        const step = await base.build(intent, index, done, tctx);
        return {
          ...step,
          async execute(signer) {
            const message = "x402 payment for the weather";
            await signer.sign({ kind: "message", message, hashHex: sep53HashHex(message) });
            signed();
            return new Promise(() => {});
          },
        };
      },
    };
    const before = harness({ sign: tool });
    const { owner, caller, dest } = await autoOwner();
    void before.operations.runTool(caller, "sign", pay(dest, "1"));
    await signedOnce;
    const [op] = (await listOperations(tc.db, { userId: owner.userId })).items;
    expect(op).toMatchObject({ status: "running", effects: { signedArtefact: { index: 0, kind: "message" } } });
    expect((await spendOf(owner.userId, op!.id)).map((e) => e.state)).toEqual(["reserved"]);

    const after = harness({ sign: paymentTool() });
    await after.approvals.reconcile();
    expect(await operationOf(owner.userId, op!.id)).toMatchObject({ status: "unknown", result: { status: "unknown", tx_hashes: [] } });
    expect((await spendOf(owner.userId, op!.id)).map((e) => e.state)).toEqual(["unknown"]);
    // Nothing on chain to look up: resolveUnknown leaves it unknown; once its validity passed the spend stays counted (settled).
    await after.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, op!.id)).toMatchObject({ status: "unknown" });
    const spend = await listSpendByOperation(tc.db, owner.userId, op!.id);
    tc.clock.set(Date.parse(spend[0]!.validUntil!));
    await after.approvals.resolveUnknown();
    expect((await spendOf(owner.userId, op!.id)).map((e) => e.state)).toEqual(["settled"]);
  });

  it("a restart after the last step landed and was recorded: reconcile finishes the call, never fails it", async () => {
    const db = dyingDb(tc.db, operationStatusUpdate("succeeded"));
    const before = harness({ sign: paymentTool() }, { ctx: { ...tc.ctx, db } });
    const { owner, caller, dest } = await autoOwner();
    const destBefore = tc.chain.xlmOf(dest)!;
    void before.operations.runTool(caller, "sign", pay(dest, "1"));
    await db.sprung;
    const [op] = (await listOperations(tc.db, { userId: owner.userId })).items;
    expect(op).toMatchObject({ status: "running", effects: { outcomes: [{ status: "succeeded" }] } });
    const hash = (await chainTxsOf(owner.userId, op!.id))[0]!.hash;
    expect(await chainTxsOf(owner.userId, op!.id)).toEqual([{ hash, status: "succeeded", network: STELLAR_NETWORK }]);
    expect(tc.chain.xlmOf(dest)).toBe(destBefore + 10_000_000n);

    const after = harness({ sign: paymentTool() });
    await after.approvals.reconcile();
    expect(await operationOf(owner.userId, op!.id)).toMatchObject({
      status: "succeeded",
      result: { status: "succeeded", mode: "auto", tx_hashes: [hash], result: { paid: "1", hash } },
    });
    expect(await spendOf(owner.userId, op!.id)).toEqual([{ ...XLM_1, state: "settled" }]);
    expect(after.events.ofType("operation.succeeded", owner.userId)).toHaveLength(1);
  });

  it("a restart after a step's unknown outcome was recorded: reconcile keeps it unknown with its one transaction", async () => {
    const db = dyingDb(tc.db, operationStatusUpdate("unknown"));
    const before = harness({ sign: paymentTool() }, { ctx: { ...tc.ctx, db } });
    const { owner, caller, dest } = await autoOwner();
    tc.chain.timeoutNext({ applied: false });
    void before.operations.runTool(caller, "sign", pay(dest, "1"));
    await db.sprung;
    const [op] = (await listOperations(tc.db, { userId: owner.userId })).items;
    expect(op).toMatchObject({ status: "running", effects: { outcomes: [{ status: "unknown" }] } });
    const hash = (await chainTxsOf(owner.userId, op!.id))[0]!.hash;

    const after = harness({ sign: paymentTool() });
    await after.approvals.reconcile();
    expect(await operationOf(owner.userId, op!.id)).toMatchObject({ status: "unknown", result: { status: "unknown", tx_hashes: [hash] } });
    // The one recorded outcome stays the step's; no second outcome for the same transaction.
    expect((await operationOf(owner.userId, op!.id)).effects).toMatchObject({ outcomes: [{ status: "unknown" }] });
    expect((await spendOf(owner.userId, op!.id)).map((e) => e.state)).toEqual(["unknown"]);
  });

  it("a step that ran to its outcome leaves no artefact marker behind", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await autoOwner();
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "succeeded");
    const op = await operationOf(owner.userId, r.operation_id);
    expect(op.effects).not.toHaveProperty("signedArtefact");
  });
});

describe("landed(): a transaction found on chain by a lookup", () => {
  type Landed = { intent: unknown; tx: { index: number; kind: string; hash: string }; operationId: string };

  function landedTool(o: { fails?: boolean } = {}): ToolDefinition<PayInput, PayIntent> & { landedCalls: Landed[] } {
    const landedCalls: Landed[] = [];
    return {
      ...paymentTool(),
      landedCalls,
      async landed(intent, tx, tctx) {
        landedCalls.push({ intent, tx, operationId: tctx.operationId });
        if (o.fails) throw new Error("side table unavailable");
        return [{ type: "bridge.burned", payload: { operationId: tctx.operationId, burnTx: tx.hash } }];
      },
    };
  }

  it("resolveUnknown: the hook brings the tool's table in line and its events go out", async () => {
    const tool = landedTool();
    const h = harness({ sign: tool });
    const { owner, caller, dest } = await autoOwner();
    tc.chain.timeoutNext({ applied: true });
    const r = expectStatus(await h.operations.runTool(caller, "sign", pay(dest, "1")), "unknown");
    // execute() saw no outcome: the hook has not run yet.
    expect(tool.landedCalls).toEqual([]);

    await h.approvals.resolveUnknown();
    expect(tool.landedCalls).toEqual([{ intent: { destination: dest, amount: "1" }, tx: { index: 0, kind: "payment", hash: r.tx_hashes[0] }, operationId: r.operation_id }]);
    expect(h.events.ofType("bridge.burned", owner.userId).map((e) => e.payload)).toEqual([{ operationId: r.operation_id, burnTx: r.tx_hashes[0] }]);
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "succeeded" });
  });

  it("reconcile: a transaction that landed during the restart goes through the hook once", async () => {
    const stall = stallingGateway(tc.chain, { forward: true });
    const before = harness({ sign: paymentTool() }, { ctx: { ...tc.ctx, stellar: stall } });
    const { owner, caller, dest } = await autoOwner();
    void before.operations.runTool(caller, "sign", pay(dest, "1"));
    const hash = await stall.submitted;
    const [op] = (await listOperations(tc.db, { userId: owner.userId })).items;

    const tool = landedTool();
    const after = harness({ sign: tool });
    await after.approvals.reconcile();
    expect(tool.landedCalls.map((c) => c.tx)).toEqual([{ index: 0, kind: "payment", hash }]);
    expect(after.events.ofType("bridge.burned", owner.userId)).toHaveLength(1);
    expect(await operationOf(owner.userId, op!.id)).toMatchObject({ status: "succeeded" });
  });

  it("never runs for a transaction that did not land, and a hook that throws does not change the outcome", async () => {
    const quiet = landedTool();
    const h = harness({ sign: quiet });
    const s = await autoOwner();
    tc.chain.timeoutNext({ applied: false });
    const lost = expectStatus(await h.operations.runTool(s.caller, "sign", pay(s.dest, "1")), "unknown");
    const spend = await listSpendByOperation(tc.db, s.owner.userId, lost.operation_id);
    tc.clock.set(Date.parse(spend[0]!.validUntil!) + NOT_FOUND_GRACE_MS);
    await h.approvals.resolveUnknown();
    expect(await operationOf(s.owner.userId, lost.operation_id)).toMatchObject({ status: "failed", result: { error: { code: "not_on_chain" } } });
    expect(quiet.landedCalls).toEqual([]);

    const broken = landedTool({ fails: true });
    const b = harness({ sign: broken });
    const t = await autoOwner();
    tc.chain.timeoutNext({ applied: true });
    const landed = expectStatus(await b.operations.runTool(t.caller, "sign", pay(t.dest, "1")), "unknown");
    await b.approvals.resolveUnknown();
    expect(broken.landedCalls).toHaveLength(1);
    expect(await operationOf(t.owner.userId, landed.operation_id)).toMatchObject({ status: "succeeded" });
    expect(await spendOf(t.owner.userId, landed.operation_id)).toEqual([{ ...XLM_1, state: "settled" }]);
    expect(b.events.ofType("bridge.burned", t.owner.userId)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// x402: a payment whose settlement is unknown, looked up on chain
// ---------------------------------------------------------------------------

describe("resolveUnknown: an x402 payment whose settlement is unknown (plan 5.2, 5.4)", () => {
  const loopback: Resolver = async () => [{ address: "127.0.0.1", family: 4 }];
  const cleanup: Array<() => Promise<void> | void> = [];
  const USDC_PAID = { asset: USDC.sac, amount: "100000" };

  // @x402/stellar builds the payment with AssembledTransaction.build, which passes no allowHttp: the
  // SDK's global flag decides whether the fake's plain-http RPC may be used. Test process only.
  beforeAll(() => {
    Config.setAllowHttp(true);
  });
  afterAll(() => {
    Config.setDefault();
  });
  afterEach(async () => {
    while (cleanup.length) await cleanup.pop()!();
  });

  /** Moves the clock until the FakeChain's latest ledger is `ledger`. */
  function advanceTo(ledger: number): void {
    const current = tc.chain.currentLedger().sequence;
    if (ledger > current) tc.clock.advance((ledger - current) * 5_000);
  }

  /**
   * An auto pay call whose paid request the facilitator refused after the signed authorization left
   * pera: unknown, its spend counted, the authorization the owner's signer saw kept on the outcome.
   */
  async function unknownPayment(): Promise<{ h: Harness; owner: TestOwner; operationId: string; authorization: PaymentAuthorization }> {
    const fake = await startFakeX402({ latestLedger: tc.chain.currentLedger().sequence, rejectPayment: true });
    const host = `${TEST_DEMO_HOST}:${fake.host.split(":")[1]}`;
    const payFetch = tc.usePayFetch({ allowHttpHost: host, transport: null, lookup: loopback });
    const rpcBefore = tc.ctx.x402Rpc;
    tc.ctx.x402Rpc = fake.rpcConfig;
    cleanup.push(
      () => fake.close(),
      async () => {
        await payFetch.close();
        tc.usePayFetch();
      },
      () => {
        tc.ctx.x402Rpc = rpcBefore;
      },
    );
    const { owner, caller } = await autoPayOwner();
    const h = harness({ pay: payTool });
    const r = expectStatus(await h.operations.runTool(caller, "pay", { reason: "weather for the trip", url: `http://${host}/weather?city=Ankara` }), "unknown");
    expect(fake.stats.paid).toBe(1);
    const outcome = ((await operationOf(owner.userId, r.operation_id)).effects as { outcomes: StepOutcome[] }).outcomes[0]!;
    expect(outcome).toMatchObject({ status: "unknown", error: { code: "x402_settlement_unconfirmed" }, unsubmitted: { kind: "x402", hash: null, validUntil: null } });
    expect(outcome.error?.message).toContain("pera checks the chain");
    const authorization = (outcome.result as { authorization: PaymentAuthorization }).authorization;
    expect(authorization).toEqual({
      owner: owner.wallet.address,
      asset: USDC.sac,
      pay_to: FAKE_PAY_TO,
      amount: "100000",
      nonce: expect.stringMatching(/^-?[0-9]+$/),
      expiration_ledger: fake.config.latestLedger + 12,
    });
    // Counted until the lookup decides; with no validUntil the expired-spend pass never takes it.
    const spend = await listSpendByOperation(tc.db, owner.userId, r.operation_id);
    expect(spend.map((e) => ({ asset: e.asset, amount: e.amount, state: e.state, validUntil: e.validUntil }))).toEqual([{ ...USDC_PAID, state: "unknown", validUntil: null }]);
    return { h, owner, operationId: r.operation_id, authorization };
  }

  const settle = (a: PaymentAuthorization, extra: { successful?: boolean; ledger?: number } = {}): string =>
    tc.chain.settleX402({ from: a.owner, to: a.pay_to, amount: a.amount, nonce: a.nonce, asset: a.asset, ...extra });

  it("found: succeeded with the settlement hash and the paid response it stored; the spend settles", async () => {
    const { h, owner, operationId, authorization: a } = await unknownPayment();
    const hash = settle(a);
    expect(await h.approvals.resolveUnknown()).toBeGreaterThanOrEqual(1);
    const op = await operationOf(owner.userId, operationId);
    expect(op).toMatchObject({
      status: "succeeded",
      result: {
        status: "succeeded",
        mode: "auto",
        tx_hashes: [hash],
        explorer: [stellarTxUrl(hash)],
        result: { http_status: 402, settlement_tx: hash, explorer: txExplorerUrl(hash), body: { untrusted: true } },
      },
    });
    const paid = (op.result as { result: Record<string, unknown> }).result;
    expect(paid).not.toHaveProperty("authorization");
    expect(paid).not.toHaveProperty("valid_until_ledger");
    expect(await spendOf(owner.userId, operationId)).toEqual([{ ...USDC_PAID, state: "settled" }]);
    expect(await chainTxsOf(owner.userId, operationId)).toEqual([{ hash, status: "succeeded", network: STELLAR_NETWORK }]);
    expect(h.events.ofType("operation.succeeded", owner.userId).map((e) => e.payload)).toEqual([{ operationId, tool: "pay", mode: "auto", status: "succeeded", txHashes: [hash] }]);
    // Looked up by exactly what the owner signed, over the ledgers it could settle in.
    expect(tc.chain.transferQueries.filter((q) => q.from === owner.wallet.address)).toEqual([
      { asset: USDC.sac, from: owner.wallet.address, to: FAKE_PAY_TO, amount: "100000", nonce: a.nonce, startLedger: a.expiration_ledger - 121, endLedger: a.expiration_ledger },
    ]);
  });

  it("absent once the authorization expired: failed x402_not_settled after the grace, the spend released; the decided call is left alone", async () => {
    const { h, owner, operationId, authorization: a } = await unknownPayment();
    // Its window is still open.
    await h.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, operationId)).toMatchObject({ status: "unknown" });
    // Expired, but RPC may lag behind: not settled is final NOT_FOUND_GRACE_LEDGERS later.
    advanceTo(a.expiration_ledger + NOT_FOUND_GRACE_LEDGERS - 1);
    await h.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, operationId)).toMatchObject({ status: "unknown" });
    expect(await spendOf(owner.userId, operationId)).toEqual([{ ...USDC_PAID, state: "unknown" }]);

    advanceTo(a.expiration_ledger + NOT_FOUND_GRACE_LEDGERS);
    await h.approvals.resolveUnknown();
    const op = await operationOf(owner.userId, operationId);
    expect(op).toMatchObject({ status: "failed", result: { status: "failed", tx_hashes: [], error: { code: "x402_not_settled" } } });
    expect((op.result as { error: { message: string } }).error.message).toBe(`The signed payment was not settled before it expired at ledger ${a.expiration_ledger}; nothing was spent.`);
    expect(await spendOf(owner.userId, operationId)).toEqual([{ ...USDC_PAID, state: "released" }]);
    expect(await chainTxsOf(owner.userId, operationId)).toEqual([]);

    // Only an unknown call is ever looked up or changed.
    const queries = tc.chain.transferQueries.length;
    settle(a, { ledger: a.expiration_ledger });
    await h.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, operationId)).toMatchObject({ status: "failed", result: op.result });
    expect(await spendOf(owner.userId, operationId)).toEqual([{ ...USDC_PAID, state: "released" }]);
    expect(tc.chain.transferQueries.slice(queries).filter((q) => q.from === owner.wallet.address)).toEqual([]);
  });

  it("a settlement that failed on chain changes nothing: not settled once the authorization expired", async () => {
    const { h, owner, operationId, authorization: a } = await unknownPayment();
    settle(a, { successful: false });
    await h.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, operationId)).toMatchObject({ status: "unknown" });
    advanceTo(a.expiration_ledger + NOT_FOUND_GRACE_LEDGERS);
    await h.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, operationId)).toMatchObject({ status: "failed", result: { error: { code: "x402_not_settled" } } });
    expect(await spendOf(owner.userId, operationId)).toEqual([{ ...USDC_PAID, state: "released" }]);
    expect(await chainTxsOf(owner.userId, operationId)).toEqual([]);
  });

  it("unavailable (RPC failing, or no longer holding the window): stays unknown with its spend counted, logged once", async () => {
    const { h, owner, operationId, authorization: a } = await unknownPayment();
    const warn = vi.spyOn(tc.ctx.log, "warn");
    cleanup.push(
      () => warn.mockRestore(),
      () => tc.chain.failTransferLookups(null),
      () => tc.chain.setOldestLedger(1),
    );
    const logged = () => warn.mock.calls.filter(([fields]) => (fields as unknown as { operationId?: unknown } | undefined)?.operationId === operationId);

    tc.chain.failTransferLookups("RPC is down");
    advanceTo(a.expiration_ledger + 100);
    await h.approvals.resolveUnknown();
    await h.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, operationId)).toMatchObject({ status: "unknown" });
    expect(await spendOf(owner.userId, operationId)).toEqual([{ ...USDC_PAID, state: "unknown" }]);
    expect(logged()).toHaveLength(1);

    // RPC answers again but has pruned the window's first ledgers: never clamped, still unknown.
    tc.chain.failTransferLookups(null);
    tc.chain.setOldestLedger(a.expiration_ledger - 100);
    await h.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, operationId)).toMatchObject({ status: "unknown" });
    expect(await spendOf(owner.userId, operationId)).toEqual([{ ...USDC_PAID, state: "unknown" }]);
    expect(logged()).toHaveLength(1);
    // Nor does the expired-spend pass ever see it.
    expect((await listExpiredUnknownSpend(tc.db, new Date(tc.clock.now() + 365 * 86_400_000))).filter((e) => e.operationId === operationId)).toEqual([]);
  });

  it("an outcome stored before the authorization was kept stays unknown with its spend counted, and is never looked up", async () => {
    const { h, owner, operationId } = await unknownPayment();
    const state = (await operationOf(owner.userId, operationId)).effects as { outcomes: StepOutcome[] };
    const [outcome] = state.outcomes;
    const older = Object.fromEntries(Object.entries(outcome!.result as Record<string, unknown>).filter(([key]) => key !== "authorization"));
    await updateOperation(tc.db, { id: operationId, userId: owner.userId, patch: { effects: { ...state, outcomes: [{ ...outcome, result: older }] } }, now: new Date(tc.clock.now()) });
    const queries = tc.chain.transferQueries.length;
    advanceTo(tc.chain.currentLedger().sequence + 500);
    await h.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, operationId)).toMatchObject({ status: "unknown" });
    expect(await spendOf(owner.userId, operationId)).toEqual([{ ...USDC_PAID, state: "unknown" }]);
    expect(tc.chain.transferQueries.slice(queries).filter((q) => q.from === owner.wallet.address)).toEqual([]);
  });

  it("a restart after the settlement was found and saved, before the call finished: the next pass finishes it without looking again", async () => {
    const { owner, operationId, authorization: a } = await unknownPayment();
    const hash = settle(a);
    const db = dyingDb(tc.db, (sql, params) => operationStatusUpdate("succeeded")(sql, params) && params.includes(operationId));
    const before = harness({ pay: payTool }, { ctx: { ...tc.ctx, db } });
    void before.approvals.resolveUnknown();
    await db.sprung;
    expect(await operationOf(owner.userId, operationId)).toMatchObject({ status: "unknown", effects: { outcomes: [{ status: "succeeded" }] } });
    const queries = tc.chain.transferQueries.length;

    const after = harness({ pay: payTool });
    await after.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, operationId)).toMatchObject({ status: "succeeded", result: { status: "succeeded", tx_hashes: [hash], result: { settlement_tx: hash } } });
    expect(await spendOf(owner.userId, operationId)).toEqual([{ ...USDC_PAID, state: "settled" }]);
    expect(await chainTxsOf(owner.userId, operationId)).toEqual([{ hash, status: "succeeded", network: STELLAR_NETWORK }]);
    expect(after.events.ofType("operation.succeeded", owner.userId)).toHaveLength(1);
    // Finished from what the first pass saved: not looked up again.
    expect(tc.chain.transferQueries.slice(queries).filter((q) => q.from === owner.wallet.address)).toEqual([]);
  });
});
