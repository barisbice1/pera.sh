import { randomBytes } from "node:crypto";
import { STELLAR_NETWORK, USDC, XLM_SAC, type Tool } from "@pera/core";
import { stellarTxUrl } from "@pera/core/explorer";
import { createOperation, getApproval, getOperation, insertPolicy, listApprovals, listChainTxs, listSpendByOperation, recordChainTx, transitionApproval, updateOperation, type Db } from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { RULES, type JsonValue, type RequestFacts } from "@pera/policy";
import { applyAuthEntrySignature, assemble, authEntryPayload, txHashHex, txPreconditions } from "@pera/stellar";
import { call } from "@pera/stellar/testing";
import { computeDestMin } from "@pera/swap";
import { PAIR, STRANGER, addressVal, classicTx, contractCall, i128Val, invocation, quoteRouterBody, swapArgs, swapTx, type FakeReply } from "@pera/swap/testing";
import { Account, Address, Asset, Keypair, Networks, Operation, TransactionBuilder, scValToNative, xdr, type Transaction } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { AppContext, StellarGateway } from "../context";
import {
  TESTNET_USDC,
  TEST_DEMO_CONTRACT_ID,
  TEST_PUBLIC_IP,
  TEST_SOROSWAP_ROUTER,
  buildSimulation,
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
import { signTool } from "../tools/sign";
import { decodeTx, ownerSorobanCall, signAndSubmit, txStep } from "../tools/steps";
import { swapTool } from "../tools/swap";
import type { AgentCaller, ToolContext, ToolDefinition, ToolRegistry, ToolResult } from "../tools/types";
import { NOT_FOUND_GRACE_MS, createApprovalsService } from "./approvals";
import { deploymentDefaultPolicy } from "./loaders";
import { createOperationsService } from "./operations";
import { watchedOperationCount } from "./pipeline";
import type { ApprovalView, ApprovalsService, OperationsService } from "./types";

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

/** "sign": an XLM payment from the owner, valid 120 s; `adjust` changes what resolve() finds (refresh tests). */
function paymentTool(adjust: (intent: PayIntent) => PayIntent = (i) => i): ToolDefinition<PayInput, PayIntent> {
  const facts = (tctx: ToolContext, intent: PayIntent): RequestFacts => ({
    tool: "sign",
    kind: "transaction",
    effects: decodeTx(tctx, paymentXdr(tctx.owner.address, "0", intent, 0)),
  });
  return {
    name: "sign",
    title: "Test payment",
    description: "Pays XLM from the owner (test tool).",
    input: z.object({ ...inputBase, destination: z.string().min(1), amount: decimalAmount }),
    requestFacts: (input, tctx) => facts(tctx, { destination: input.destination, amount: input.amount }),
    async resolve(input, tctx) {
      const intent = adjust({ destination: input.destination, amount: input.amount });
      return { intent, facts: facts(tctx, intent) };
    },
    steps: () => ["payment"],
    async build(intent, _index, _done, tctx) {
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
      });
    },
    cardTitle: (intent) => `Pay ${intent.amount} XLM`,
    finish: (intent, outcomes) => ({ status: "succeeded", result: { paid: intent.amount, hash: (outcomes.at(-1)?.result as { hash?: string } | null)?.hash ?? null } }),
  };
}

/** "write": one demo-contract call per step; step n is built once step n-1 landed. */
function stepsTool(fns: string[] = ["step_one", "step_two"]): ToolDefinition<BaseInput, { fns: string[] }> {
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

const randomNonce = (): bigint => BigInt.asIntN(64, BigInt(`0x${randomBytes(8).toString("hex")}`));

/** "write": one step whose execute() asks for the owner's authorization entry, then for the transaction carrying it. */
function authThenTxTool(): ToolDefinition<BaseInput, { fn: string }> {
  const facts: RequestFacts = { tool: "write", contract: TEST_DEMO_CONTRACT_ID, fn: "authorized" };
  return {
    name: "write",
    title: "Test authorization",
    description: "Authorizes a demo-contract call, then sends it (test tool).",
    input: z.object({ ...inputBase }),
    requestFacts: () => facts,
    resolve: async () => ({ intent: { fn: "authorized" }, facts }),
    steps: () => ["authorized call"],
    async build(intent, _index, _done, tctx) {
      const owner = tctx.owner.address;
      const validUntil = (await tctx.app.stellar.latestLedger()).sequence + 60;
      const entry = new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
          new xdr.SorobanAddressCredentials({ address: new Address(owner).toScAddress(), nonce: randomNonce(), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
        ),
        rootInvocation: call(TEST_DEMO_CONTRACT_ID, intent.fn, []),
      });
      const entryXdr = entry.toXdr("base64");
      const sequence = await tctx.app.stellar.accountSequence(owner);
      const maxTime = Math.floor(tctx.app.clock.now() / 1000) + 300;
      // The same transaction, carrying the entry as given (unsigned at build, signed at execute).
      const withAuth = (authXdr: string) =>
        new TransactionBuilder(new Account(owner, sequence), { fee: "100", networkPassphrase: Networks.TESTNET, timebounds: { minTime: 0, maxTime } })
          .addOperation(
            Operation.invokeContractFunction({ contract: TEST_DEMO_CONTRACT_ID, function: intent.fn, args: [], auth: [xdr.SorobanAuthorizationEntry.fromXdr(authXdr, "base64")] }),
          )
          .build();
      const raw = withAuth(entryXdr);
      const simulation = await tctx.app.stellar.simulate(raw);
      const unsigned = assemble(raw, simulation).toXDR();
      return {
        label: "authorized call",
        effects: decodeTx(tctx, unsigned, simulation),
        staleAt: maxTime * 1000,
        summary: [{ label: "Function", value: intent.fn }],
        warnings: [],
        async execute(signer) {
          const payload = authEntryPayload(entryXdr, validUntil);
          const signature = await signer.sign({ kind: "auth_entry", preimageXdr: payload.preimageXdr, hashHex: payload.hashHex, validUntilLedger: validUntil, entryXdr });
          const signedEntry = await applyAuthEntrySignature(entryXdr, validUntil, owner, signature);
          // Existing auth entries survive assembly, so the simulation made at build time still applies.
          return signAndSubmit(tctx, signer, assemble(withAuth(signedEntry), simulation).toXDR(), { kind: "write" });
        },
      };
    },
    cardTitle: () => "Authorize, then call",
    finish: (_intent, outcomes) => ({ status: "succeeded", result: outcomes.at(-1)?.result ?? null }),
  };
}

/** A payment tool whose step asks the signer for the same transaction's mainnet hash. */
function mainnetHashTool(): ToolDefinition<PayInput, PayIntent> {
  const base = paymentTool();
  return {
    ...base,
    async build(intent, index, done, tctx) {
      const step = await base.build(intent, index, done, tctx);
      return {
        ...step,
        async execute(signer) {
          const envelope = paymentXdr(tctx.owner.address, "7", intent, 0);
          const mainnet = Buffer.from(TransactionBuilder.fromXDR(envelope, Networks.PUBLIC).hash()).toString("hex");
          await signer.sign({ kind: "tx", xdr: envelope, hashHex: mainnet });
          throw new Error("unreachable: the signer must refuse");
        },
      };
    },
  };
}

/** A payment tool whose outcome cannot be stored (a circular result): the step lands, recording it fails. */
function unrecordableTool(): ToolDefinition<PayInput, PayIntent> {
  const base = paymentTool();
  return {
    ...base,
    async build(intent, index, done, tctx) {
      const step = await base.build(intent, index, done, tctx);
      return {
        ...step,
        async execute(signer) {
          const outcome = await step.execute(signer);
          const loop: Record<string, unknown> = {};
          loop["self"] = loop;
          return { ...outcome, result: loop as unknown as JsonValue };
        },
      };
    },
  };
}

/**
 * paymentTool whose builds go stale `staleMs` after they are made, each value once and the last one
 * from then on (a quote or offer whose window ends before the transaction's 120 s maxTime). `builds` counts them.
 */
function staleAtTool(staleMs: number[]): ToolDefinition<PayInput, PayIntent> & { staleMs: number[]; builds: number } {
  const base = paymentTool();
  const tool: ToolDefinition<PayInput, PayIntent> & { staleMs: number[]; builds: number } = {
    ...base,
    staleMs,
    builds: 0,
    async build(intent, index, done, tctx) {
      const step = await base.build(intent, index, done, tctx);
      tool.builds += 1;
      const ms = tool.staleMs.length > 1 ? tool.staleMs.shift()! : tool.staleMs[0]!;
      return { ...step, staleAt: tctx.app.clock.now() + ms };
    },
  };
  return tool;
}

/** "write": stepsTool, except that building step 2 never returns (the process "dies" while it is built). */
function hangingSecondStepTool(): ToolDefinition<BaseInput, { fns: string[] }> & { building: Promise<void> } {
  const base = stepsTool();
  let mark: () => void = () => {};
  const building = new Promise<void>((resolve) => {
    mark = resolve;
  });
  return {
    ...base,
    building,
    async build(intent, index, done, tctx) {
      if (index === 0) return base.build(intent, index, done, tctx);
      mark();
      return new Promise(() => {});
    },
  };
}

type Trap = "hang" | "throw" | { delayMs: number };

/**
 * tc.db, except for the first query `matches` accepts once armed: "hang" never answers it (the process
 * dies there, and every later query of it hangs too), "throw" fails it (a lost connection), a delay
 * answers it late. `sprung` resolves when that query is reached.
 */
function trapDb(db: Db, matches: (sql: string, params: readonly unknown[]) => boolean, trap: Trap, opts: { armed?: boolean } = {}): Db & { sprung: Promise<void>; arm(): void } {
  let spring: () => void = () => {};
  const sprung = new Promise<void>((resolve) => {
    spring = resolve;
  });
  let armed = opts.armed ?? true;
  let dead = false;
  const hang = <T>(): Promise<T> => new Promise<T>(() => {});
  return {
    kind: db.kind,
    inTransaction: false,
    async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      if (dead) return hang();
      if (!armed || !matches(sql, params)) return db.query<T>(sql, params);
      armed = false;
      spring();
      if (trap === "hang") {
        dead = true;
        return hang();
      }
      if (trap === "throw") throw new Error("Connection terminated unexpectedly");
      await new Promise((resolve) => setTimeout(resolve, trap.delayMs));
      return db.query<T>(sql, params);
    },
    exec: (sql) => db.exec(sql),
    transaction: (fn) => (dead ? hang() : db.transaction(fn)),
    close: async () => {},
    sprung,
    arm() {
      armed = true;
    },
  };
}

/** The operation's status patch to `status` (finishOperation's, failApproval's…). */
const operationStatusUpdate =
  (status: string) =>
  (sql: string, params: readonly unknown[]): boolean =>
    sql.startsWith("update operations") && params.includes(status);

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
  approvals: ApprovalsService;
  operations: OperationsService;
}

/**
 * The ask path over the given tools. The signing and grants services are stubs that fail when
 * called: no grant exists in these tests, so pera's signer must never be asked for.
 */
function harness(tools: Partial<Record<Tool, ToolDefinition<any, any>>>, ctx: AppContext = tc.ctx): Harness {
  const events = recordingEvents({ clock: tc.clock });
  const registry = tools as ToolRegistry;
  const stubs = fakeServices();
  const approvals = createApprovalsService(ctx, { events, tools: registry });
  const operations = createOperationsService(ctx, { events, grants: stubs.grants, signing: stubs.signing, approvals, tools: registry });
  return { events, approvals, operations };
}

async function newOwner(): Promise<{ owner: TestOwner; caller: AgentCaller; dest: string }> {
  const owner = await tc.createOwner();
  const { caller } = await tc.createAgent(owner.userId);
  const dest = Keypair.random().publicKey();
  tc.chain.fund(dest);
  return { owner, caller, dest };
}

const pay = (destination: string, amount: string, extra: Record<string, unknown> = {}) => ({ reason: "settle the invoice", destination, amount, ...extra });

async function openCard(h: Harness, caller: AgentCaller, input: unknown, tool: Tool = "sign"): Promise<Extract<ToolResult, { status: "pending_approval" }>> {
  const r = await h.operations.runTool(caller, tool, input);
  if (r.status !== "pending_approval") throw new Error(`expected pending_approval, got ${JSON.stringify(r)}`);
  return r;
}

/** Signs every request the approval asks for, in order, as the owner's browser would. */
async function signAll(h: Harness, owner: TestOwner, view: ApprovalView): Promise<ApprovalView & { next: boolean }> {
  let current: ApprovalView = view;
  let last: (ApprovalView & { next: boolean }) | null = null;
  while (current.status === "awaiting_signature") {
    const request = current.signingRequests[0]!;
    last = await h.approvals.submitSignatures(owner.userId, current.id, [owner.sign(request.hashHex)]);
    current = last;
  }
  if (!last) throw new Error(`nothing to sign (status ${current.status})`);
  return last;
}

const spendOf = async (userId: string, operationId: string) =>
  (await listSpendByOperation(tc.db, userId, operationId)).map((e) => ({ asset: e.asset, amount: e.amount, state: e.state }));

const approvalOf = async (userId: string, id: string) => (await getApproval(tc.db, userId, id))!;
const operationOf = async (userId: string, id: string) => (await getOperation(tc.db, userId, id))!;

const XLM_1 = { asset: XLM_SAC, amount: "10000100" }; // 1 XLM + the 100-stroop fee

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ask: the card", () => {
  it("opens a card and tells the owner, without pera's key (D1.14)", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const rawSigns = tc.privy.rawSignCount;
    const r = await openCard(h, caller, pay(dest, "1"));
    expect(r).toMatchObject({
      tool: "sign",
      approve_url: `${tc.ctx.env.DASHBOARD_URL}/approvals/${r.approval_id}`,
      expires_at: new Date(tc.clock.now() + 30 * 60_000).toISOString(),
      rule: "no_grant",
    });
    const view = (await h.approvals.get(owner.userId, r.approval_id))!;
    expect(view).toMatchObject({ status: "pending", step: 0, signingRequests: [], result: null, operationId: r.operation_id });
    expect(view.card).toMatchObject({ title: "Pay 1 XLM", reason: "settle the invoice", rule: "no_grant", outflows: { [XLM_SAC]: XLM_1.amount }, recipients: [dest] });
    expect(h.events.ofType("approval.requested", owner.userId).map((e) => e.payload)).toEqual([
      { approvalId: r.approval_id, operationId: r.operation_id, tool: "sign", title: "Pay 1 XLM" },
    ]);
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "pending_approval", verdict: "ask", rule: "no_grant", mode: "ask" });
    // A card holds no reservation (plan 5.2).
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([]);
    expect(tc.privy.rawSignCount).toBe(rawSigns);
  });

  it("prepare → signature → on chain → succeeded, and approval_status returns the result", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const rawSigns = tc.privy.rawSignCount;
    const destBefore = tc.chain.xlmOf(dest)!;
    const r = await openCard(h, caller, pay(dest, "1"));

    const prepared = await h.approvals.prepare(owner.userId, r.approval_id);
    expect(prepared.refreshed).toBe(false);
    const request = prepared.approval.signingRequests[0]!;
    expect(prepared.approval).toMatchObject({ status: "awaiting_signature", step: 0, signatureDeadline: new Date(tc.clock.now() + 60_000).toISOString() });
    expect(request.kind).toBe("tx");
    if (request.kind !== "tx") throw new Error("expected a transaction");
    expect(request.hashHex).toBe(txHashHex(request.xdr));
    // The reservation is made at prepare, under the spend lock.
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ ...XLM_1, state: "reserved" }]);

    const done = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(request.hashHex)]);
    expect(done).toMatchObject({ status: "succeeded", next: false, signingRequests: [] });
    const expected = {
      status: "succeeded",
      operation_id: r.operation_id,
      tool: "sign",
      mode: "ask",
      tx_hashes: [request.hashHex],
      explorer: [stellarTxUrl(request.hashHex)],
      result: { paid: "1", hash: request.hashHex },
      approval_id: r.approval_id,
    };
    expect(done.result).toEqual(expected);
    expect(tc.chain.xlmOf(dest)).toBe(destBefore + 10_000_000n);
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ ...XLM_1, state: "settled" }]);
    expect((await listChainTxs(tc.db, owner.userId, r.operation_id)).map((t) => ({ hash: t.hash, status: t.status, network: t.network }))).toEqual([
      { hash: request.hashHex, status: "succeeded", network: STELLAR_NETWORK },
    ]);
    expect(h.events.forUser(owner.userId).map((e) => e.type)).toEqual(["approval.requested", "approval.resolved", "operation.succeeded"]);
    expect(h.events.ofType("approval.resolved", owner.userId)[0]!.payload).toEqual({ approvalId: r.approval_id, operationId: r.operation_id, tool: "sign", status: "succeeded" });

    expect(await h.approvals.status(caller, { approvalId: r.approval_id }, 0)).toEqual(expected);
    expect(await h.approvals.status(caller, { operationId: r.operation_id }, 0)).toEqual(expected);
    expect(tc.privy.rawSignCount).toBe(rawSigns);
  });

  it("signs an authorization entry and then the transaction carrying it, in one step", async () => {
    const h = harness({ write: authThenTxTool() });
    const { owner, caller } = await newOwner();
    const r = await openCard(h, caller, { reason: "authorize the demo call" }, "write");
    const prepared = await h.approvals.prepare(owner.userId, r.approval_id);
    const auth = prepared.approval.signingRequests[0]!;
    expect(auth.kind).toBe("auth_entry");
    if (auth.kind !== "auth_entry") throw new Error("expected an authorization entry");
    expect(auth.validUntilLedger).toBe(tc.chain.currentLedger().sequence + 60);

    const afterAuth = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(auth.hashHex)]);
    expect(afterAuth).toMatchObject({ status: "awaiting_signature", next: true, step: 0 });
    const tx = afterAuth.signingRequests[0]!;
    expect(tx.kind).toBe("tx");

    const done = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(tx.hashHex)]);
    expect(done).toMatchObject({ status: "succeeded", next: false, result: { status: "succeeded", tx_hashes: [tx.hashHex] } });
    // The transaction went out with the owner's signed entry (address credentials, signature set).
    const submitted = TransactionBuilder.fromXDR(tc.chain.submissions.at(-1)!.xdr, Networks.TESTNET);
    const op = (submitted as unknown as { operations: { auth?: xdr.SorobanAuthorizationEntry[] }[] }).operations[0]!;
    expect(op.auth).toHaveLength(1);
    const credentials = op.auth![0]!.credentials;
    if (credentials.type !== "sorobanCredentialsAddress") throw new Error(`expected address credentials, got ${credentials.type}`);
    expect(credentials.address.signature.type).not.toBe("scvVoid");
    // The FakeChain verifies address credentials, so success means the owner's signature checked out.
    expect(tc.chain.submissions.at(-1)!.result.status).toBe("success");
  });

  it("builds a later step once the previous one landed and asks for it in the same approval", async () => {
    const h = harness({ write: stepsTool() });
    const { owner, caller } = await newOwner();
    const r = await openCard(h, caller, { reason: "two calls" }, "write");
    const first = (await h.approvals.prepare(owner.userId, r.approval_id)).approval;
    const one = first.signingRequests[0]!;
    const second = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(one.hashHex)]);
    expect(second).toMatchObject({ status: "awaiting_signature", step: 1, next: true });
    // The card now shows both steps' effects.
    expect(second.card.effects).toHaveLength(2);
    const two = second.signingRequests[0]!;
    expect(two.hashHex).not.toBe(one.hashHex);
    const done = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(two.hashHex)]);
    expect(done).toMatchObject({ status: "succeeded", step: 1, next: false, result: { status: "succeeded", tx_hashes: [one.hashHex, two.hashHex] } });
    expect(h.events.ofType("operation.succeeded", owner.userId)).toHaveLength(1);
  });
});

describe("ask: prepare compares the fresh build with the card", () => {
  it("replaces the card when the rebuilt amount grows, without asking for a signature", async () => {
    let amount: string | null = null;
    const h = harness({ sign: paymentTool((i) => (amount ? { ...i, amount } : i)) });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    amount = "2";
    const refreshed = await h.approvals.prepare(owner.userId, r.approval_id);
    expect(refreshed.refreshed).toBe(true);
    expect(refreshed.approval).toMatchObject({ status: "pending", signingRequests: [], expiresAt: r.expires_at });
    expect(refreshed.approval.card).toMatchObject({ title: "Pay 2 XLM", outflows: { [XLM_SAC]: "20000100" } });
    expect(h.events.ofType("approval.requested", owner.userId)).toHaveLength(2);
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([]);
    // Same amount as the new card: no refresh this time.
    const again = await h.approvals.prepare(owner.userId, r.approval_id);
    expect(again).toMatchObject({ refreshed: false, approval: { status: "awaiting_signature" } });
  });

  it("replaces the card when value would reach a recipient it did not name", async () => {
    const other = Keypair.random().publicKey();
    tc.chain.fund(other);
    let destination: string | null = null;
    const h = harness({ sign: paymentTool((i) => (destination ? { ...i, destination } : i)) });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    destination = other;
    const refreshed = await h.approvals.prepare(owner.userId, r.approval_id);
    expect(refreshed.refreshed).toBe(true);
    expect(refreshed.approval.card.recipients).toEqual([other]);
  });

  it("signs a swap whose quote moved a hair for the minimum on the card, and shows a new card when it moved more", async () => {
    const h = harness({ swap: swapTool }, { ...tc.ctx, soroswap: null });
    const owner = await tc.createOwner({ usdc: "0" });
    const { caller } = await tc.createAgent(owner.userId, { name: "Claude Code" });
    const path = (destinationAmount: string) =>
      tc.chain.setStrictSendPaths([{ sourceAsset: Asset.native(), sourceAmount: "10000000", destAsset: new Asset("USDC", USDC.issuer), destinationAmount, path: [] }]);
    path("23752475");
    const r = await openCard(h, caller, { reason: "rebalance", asset_in: "XLM", asset_out: "USDC", amount: "1" }, "swap");
    path("23690000");
    const moved = await h.approvals.prepare(owner.userId, r.approval_id);
    expect(moved).toMatchObject({ refreshed: true, approval: { status: "pending", assistant: "Claude Code", card: { facts: { quote: { minOut: "23571550" } } } } });
    path("23689990");
    const ready = await h.approvals.prepare(owner.userId, r.approval_id);
    expect(ready).toMatchObject({ refreshed: false, approval: { status: "awaiting_signature", card: { facts: { quote: { minOut: "23571550" } } } } });
    const [request] = ready.approval.signingRequests;
    if (request?.kind !== "tx") throw new Error("expected a transaction to sign");
    const [op] = (TransactionBuilder.fromXDR(request.xdr, Networks.TESTNET) as Transaction).operations;
    expect(op).toMatchObject({ type: "pathPaymentStrictSend", destMin: "2.3571550" });
  });

  it("goes ahead with a smaller amount and shows what is signed", async () => {
    let amount: string | null = null;
    const h = harness({ sign: paymentTool((i) => (amount ? { ...i, amount } : i)) });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    amount = "0.5";
    const prepared = await h.approvals.prepare(owner.userId, r.approval_id);
    expect(prepared).toMatchObject({ refreshed: false, approval: { status: "awaiting_signature", card: { title: "Pay 0.5 XLM" } } });
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ asset: XLM_SAC, amount: "5000100", state: "reserved" }]);
  });

  it("puts the card back to pending when the fresh build fails", async () => {
    let fail = false;
    const h = harness({
      sign: paymentTool((i) => {
        if (fail) throw Object.assign(new Error("quote service down"), {});
        return i;
      }),
    });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    fail = true;
    await expect(h.approvals.prepare(owner.userId, r.approval_id)).rejects.toThrow("quote service down");
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "pending" });
    fail = false;
    expect((await h.approvals.prepare(owner.userId, r.approval_id)).approval.status).toBe("awaiting_signature");
  });

  it("denies the card when the pay URL's host now resolves to a private address (pay_url_blocked): nothing is sent or reserved", async () => {
    let address = TEST_PUBLIC_IP;
    const sent: string[] = [];
    const payTo = Keypair.random().publicKey();
    tc.chain.fund(payTo);
    const offer = { scheme: "exact", network: "stellar:testnet", asset: USDC.sac, amount: "100000", payTo, maxTimeoutSeconds: 60, extra: { areFeesSponsored: true } };
    const paymentRequired = (url: URL) => Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: url.href }, accepts: [offer] })).toString("base64");
    const payFetch = tc.usePayFetch({
      lookup: async () => [{ address, family: 4 }],
      transport: async (url) => {
        sent.push(url.href);
        return new Response(JSON.stringify({ error: "payment required" }), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": paymentRequired(url) } });
      },
    });
    try {
      const h = harness({ pay: payTool });
      const owner = await tc.createOwner({ usdc: "1000000000" });
      const { caller } = await tc.createAgent(owner.userId);
      const r = await openCard(h, caller, { reason: "weather for the trip", url: "https://demo.pera.test/weather" }, "pay");
      expect(sent).toEqual(["https://demo.pera.test/weather"]);

      // Before the owner approves, the host's name moves to a private address: prepare reads the 402 again.
      address = "10.1.2.3";
      const denied = await h.approvals.prepare(owner.userId, r.approval_id);
      expect(sent).toHaveLength(1);
      expect(denied).toMatchObject({ refreshed: true, approval: { status: "denied", signingRequests: [], result: { status: "denied", rule: "pay_url_blocked" } } });
      const result = (await operationOf(owner.userId, r.operation_id)).result as { reason: string };
      expect(result.reason.startsWith(`${RULES.pay_url_blocked.text} `)).toBe(true);
      expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "denied", verdict: "deny", rule: "pay_url_blocked" });
      expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "denied", signing: null });
      expect(h.events.ofType("approval.resolved", owner.userId).map((e) => e.payload)).toEqual([{ approvalId: r.approval_id, operationId: r.operation_id, tool: "pay", status: "denied" }]);
      expect(await spendOf(owner.userId, r.operation_id)).toEqual([]);
      // Closed: the owner cannot approve it again.
      await expect(h.approvals.prepare(owner.userId, r.approval_id)).rejects.toMatchObject({ code: "approval_state" });
    } finally {
      await payFetch.close();
      tc.usePayFetch();
    }
  });

  it.each([
    ["answers its own 402 read with a redirect", "redirect", 3],
    ["moves to a private address before its own 402 read", "private", 2],
  ] as const)("denies the card (pay_url_blocked) when the host %s at prepare, before anything is signed", async (_name, turn, reads) => {
    const sent: string[] = [];
    let address = TEST_PUBLIC_IP;
    const payTo = Keypair.random().publicKey();
    tc.chain.fund(payTo);
    const offer = { scheme: "exact", network: "stellar:testnet", asset: USDC.sac, amount: "100000", payTo, maxTimeoutSeconds: 300, extra: { areFeesSponsored: true } };
    const paymentRequired = (url: URL) => Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: url.href }, accepts: [offer] })).toString("base64");
    const payFetch = tc.usePayFetch({
      lookup: async () => [{ address, family: 4 }],
      transport: async (url) => {
        sent.push(url.href);
        // The card's read and prepare's read get the 402; the payment's own read, right after them, does not.
        if (turn === "redirect" && sent.length >= 3) return new Response(null, { status: 302, headers: { location: "http://10.0.0.8/" } });
        if (turn === "private" && sent.length >= 2) address = "10.0.0.8";
        return new Response(JSON.stringify({ error: "payment required" }), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": paymentRequired(url) } });
      },
    });
    try {
      const h = harness({ pay: payTool });
      const owner = await tc.createOwner({ usdc: "1000000000" });
      const { caller } = await tc.createAgent(owner.userId);
      const r = await openCard(h, caller, { reason: "weather for the trip", url: "https://demo.pera.test/weather" }, "pay");
      const denied = await h.approvals.prepare(owner.userId, r.approval_id);
      expect(sent).toHaveLength(reads);
      expect(denied).toMatchObject({ refreshed: true, approval: { status: "denied", signingRequests: [], result: { status: "denied", rule: "pay_url_blocked" } } });
      const op = await operationOf(owner.userId, r.operation_id);
      expect(op).toMatchObject({ status: "denied", verdict: "deny", rule: "pay_url_blocked" });
      expect((op.result as { reason: string }).reason.startsWith(`${RULES.pay_url_blocked.text} `)).toBe(true);
      expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "denied", signing: null });
      expect(h.events.ofType("approval.resolved", owner.userId).map((e) => e.payload)).toEqual([{ approvalId: r.approval_id, operationId: r.operation_id, tool: "pay", status: "denied" }]);
      // Reserved at prepare, released with the deny; the owner was never asked to sign.
      expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ asset: USDC.sac, amount: "100000", state: "released" }]);
      await expect(h.approvals.prepare(owner.userId, r.approval_id)).rejects.toMatchObject({ code: "approval_state" });
    } finally {
      await payFetch.close();
      tc.usePayFetch();
    }
  });

  it("denies the card when the swap built again at prepare pays a stranger (swap_recipient_not_owner): nothing is signed", async () => {
    let recipient: string | null = null;
    // /quote/build: the router swap of the quote sent back, as the owner's next transaction.
    const calls = tc.useSoroswap({
      build: (body) => {
        const b = body as { quote: { assetIn: string; assetOut: string; amountIn: string; otherAmountThreshold: string }; from: string };
        const envelope = swapTx({
          kind: "router",
          owner: b.from,
          contract: TEST_SOROSWAP_ROUTER,
          recipient: recipient ?? b.from,
          tokenIn: b.quote.assetIn,
          tokenOut: b.quote.assetOut,
          amountIn: BigInt(b.quote.amountIn),
          minOut: BigInt(b.quote.otherAmountThreshold),
          sequence: tc.chain.sequenceOf(b.from)!.toString(),
        });
        return { status: 201, body: { xdr: envelope } };
      },
    })!;
    try {
      const h = harness({ swap: swapTool });
      const { owner, caller } = await newOwner();
      // The fake's default quote: Soroswap's test USDC for 1 XLM (the recorded router quote).
      const assetOut = quoteRouterBody()["assetOut"] as string;
      const r = await openCard(h, caller, { reason: "rebalance", asset_in: "XLM", asset_out: assetOut, amount: "1" }, "swap");
      expect(calls.map((c) => c.path)).toEqual(["/quote", "/quote/build"]);

      recipient = STRANGER;
      const denied = await h.approvals.prepare(owner.userId, r.approval_id);
      expect(calls.map((c) => c.path)).toEqual(["/quote", "/quote/build", "/quote", "/quote/build"]);
      expect(denied).toMatchObject({ refreshed: true, approval: { status: "denied", signingRequests: [], result: { status: "denied", rule: "swap_recipient_not_owner" } } });
      const result = (await operationOf(owner.userId, r.operation_id)).result as { reason: string };
      expect(result.reason.startsWith(`${RULES.swap_recipient_not_owner.text} pera refused the swap transaction: `)).toBe(true);
      expect(result.reason).toContain(STRANGER);
      expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "denied", verdict: "deny", rule: "swap_recipient_not_owner" });
      expect(h.events.ofType("approval.resolved", owner.userId).map((e) => e.payload["status"])).toEqual(["denied"]);
      expect(await spendOf(owner.userId, r.operation_id)).toEqual([]);
    } finally {
      tc.useSoroswap({});
    }
  });

  it("refuses to reopen a card whose call is already decided, without building anything", async () => {
    let resolved = 0;
    const h = harness({
      sign: paymentTool((i) => {
        resolved++;
        return i;
      }),
    });
    const { owner, caller, dest } = await newOwner();
    for (const status of ["succeeded", "failed", "unknown", "denied"] as const) {
      const r = await openCard(h, caller, pay(dest, "1"));
      const calls = resolved;
      await updateOperation(tc.db, { id: r.operation_id, userId: owner.userId, patch: { status }, now: new Date(tc.clock.now()) });
      await expect(h.approvals.prepare(owner.userId, r.approval_id)).rejects.toMatchObject({ code: "approval_state", details: { status: "pending", operationStatus: status } });
      expect(resolved).toBe(calls);
      expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "pending", signing: null });
      expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status });
      expect(await spendOf(owner.userId, r.operation_id)).toEqual([]);
    }
  });

  it("refuses a step that asks for a hash pera did not compute (G5) and reopens the card", async () => {
    const h = harness({ sign: mainnetHashTool() });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    await expect(h.approvals.prepare(owner.userId, r.approval_id)).rejects.toMatchObject({ code: "signing_request_mismatch" });
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "pending", signing: null });
    expect((await spendOf(owner.userId, r.operation_id)).every((e) => e.state === "released")).toBe(true);
  });
});

describe("ask: caps and limits", () => {
  it("two pending cards cannot pass the daily cap together: the second prepare is denied", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const policy = deploymentDefaultPolicy(tc.ctx);
    await insertPolicy(tc.db, { userId: owner.userId, rules: { ...policy, daily: { ...policy.daily, [XLM_SAC]: "150000000" } }, now: new Date(tc.clock.now()) });
    // Each card alone fits the 15 XLM cap.
    const a = await openCard(h, caller, pay(dest, "8"));
    const b = await openCard(h, caller, pay(dest, "8"));

    const prepared = await h.approvals.prepare(owner.userId, a.approval_id);
    // One card in flight per user.
    await expect(h.approvals.prepare(owner.userId, b.approval_id)).rejects.toMatchObject({ code: "approval_state" });
    await signAll(h, owner, prepared.approval);

    const denied = await h.approvals.prepare(owner.userId, b.approval_id);
    expect(denied).toMatchObject({ refreshed: true, approval: { status: "denied", result: { status: "denied", rule: "cap.daily" } } });
    expect(await operationOf(owner.userId, b.operation_id)).toMatchObject({ status: "denied", verdict: "deny", rule: "cap.daily" });
    expect(await spendOf(owner.userId, b.operation_id)).toEqual([]);
    expect(h.events.ofType("approval.resolved", owner.userId).map((e) => e.payload["status"])).toEqual(["succeeded", "denied"]);
  });

  it("refuses a second prepare of the same card and a prepare of an unknown card", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    await h.approvals.prepare(owner.userId, r.approval_id);
    await expect(h.approvals.prepare(owner.userId, r.approval_id)).rejects.toMatchObject({ code: "approval_state", details: { status: "awaiting_signature" } });
    await expect(h.approvals.prepare(owner.userId, "no-such-approval")).rejects.toMatchObject({ code: "approval_not_found" });
  });
});

describe("ask: signatures", () => {
  it("rejects signatures that do not verify, without changing anything", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    const view = (await h.approvals.prepare(owner.userId, r.approval_id)).approval;
    const request = view.signingRequests[0]!;
    const submissions = tc.chain.submissions.length;

    await expect(h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign("ab".repeat(32))])).rejects.toMatchObject({ code: "bad_signature" });
    await expect(h.approvals.submitSignatures(owner.userId, r.approval_id, ["not-a-signature"])).rejects.toMatchObject({ code: "bad_signature" });
    const other = await tc.createOwner({ fund: false });
    await expect(h.approvals.submitSignatures(owner.userId, r.approval_id, [other.sign(request.hashHex)])).rejects.toMatchObject({ code: "bad_signature" });
    await expect(h.approvals.submitSignatures(owner.userId, r.approval_id, [])).rejects.toMatchObject({ code: "invalid_signatures" });
    await expect(h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(request.hashHex), owner.sign(request.hashHex)])).rejects.toMatchObject({
      code: "invalid_signatures",
    });
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "awaiting_signature" });
    expect(tc.chain.submissions).toHaveLength(submissions);

    // Base64 is accepted as well as hex.
    const base64 = Buffer.from(owner.sign(request.hashHex), "hex").toString("base64");
    expect(await h.approvals.submitSignatures(owner.userId, r.approval_id, [base64])).toMatchObject({ status: "succeeded" });
  });

  it("answers 409 when the card is not waiting for a signature", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    await expect(h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign("ab".repeat(32))])).rejects.toMatchObject({
      code: "approval_state",
      details: { status: "pending" },
    });
  });

  it("tx_bad_seq at submit returns the card to pending; preparing again succeeds", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    const view = (await h.approvals.prepare(owner.userId, r.approval_id)).approval;
    tc.chain.failNext({ resultCode: "tx_bad_seq" });
    const back = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(view.signingRequests[0]!.hashHex)]);
    expect(back).toMatchObject({ status: "pending", next: false, signingRequests: [] });
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["released"]);
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "pending_approval" });

    const done = await signAll(h, owner, (await h.approvals.prepare(owner.userId, r.approval_id)).approval);
    expect(done).toMatchObject({ status: "succeeded", result: { status: "succeeded" } });
  });

  it("after tx_bad_seq a tighter policy denies the card (denied, not failed) and the refused hash is in no result", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    const view = (await h.approvals.prepare(owner.userId, r.approval_id)).approval;
    tc.chain.failNext({ resultCode: "tx_bad_seq" });
    const back = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(view.signingRequests[0]!.hashHex)]);
    expect(back).toMatchObject({ status: "pending", step: 0 });
    // Nothing was applied: the refused attempt leaves no outcome behind.
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "pending_approval", effects: { outcomes: [] } });

    const policy = deploymentDefaultPolicy(tc.ctx);
    await insertPolicy(tc.db, { userId: owner.userId, rules: { ...policy, perCall: { ...policy.perCall, [XLM_SAC]: "5000000" } }, now: new Date(tc.clock.now()) });
    const denied = await h.approvals.prepare(owner.userId, r.approval_id);
    expect(denied).toMatchObject({ refreshed: true, approval: { status: "denied", result: { status: "denied", rule: "cap.per_call" } } });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "denied", verdict: "deny", rule: "cap.per_call" });
    expect(JSON.stringify((await operationOf(owner.userId, r.operation_id)).result)).not.toContain(view.signingRequests[0]!.hashHex);
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["released"]);
    expect(h.events.ofType("approval.resolved", owner.userId).map((e) => e.payload["status"])).toEqual(["denied"]);
  });

  it("a repeated signature for a request the step moved past is refused; the next request stays intact", async () => {
    // The second delivery's wallet read is slow, so it reaches the database after the first delivery went on.
    const db = trapDb(tc.db, (sql) => /from wallets/.test(sql), { delayMs: 300 }, { armed: false });
    const h = harness({ write: authThenTxTool() }, { ...tc.ctx, db });
    const { owner, caller } = await newOwner();
    const r = await openCard(h, caller, { reason: "authorize the demo call" }, "write");
    const auth = (await h.approvals.prepare(owner.userId, r.approval_id)).approval.signingRequests[0]!;
    const signature = owner.sign(auth.hashHex);
    db.arm();
    const settle = (p: Promise<unknown>) =>
      Promise.race([
        p.then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        ),
        new Promise<{ hung: true }>((resolve) => setTimeout(() => resolve({ hung: true }), 2_000)),
      ]);
    const both = await Promise.all([
      settle(h.approvals.submitSignatures(owner.userId, r.approval_id, [signature])),
      settle(h.approvals.submitSignatures(owner.userId, r.approval_id, [signature])),
    ]);
    // Neither hangs: one delivery moves the step on, the other finds it moved.
    expect(both.filter((x) => "hung" in x)).toEqual([]);
    const delivered = both.filter((x): x is { value: ApprovalView & { next: boolean } } => "value" in x);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ value: { status: "awaiting_signature", next: true, step: 0 } });
    expect(both.filter((x) => "error" in x)).toMatchObject([{ error: { code: "approval_state" } }]);
    const tx = delivered[0]!.value.signingRequests[0]!;
    expect(tx.kind).toBe("tx");
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "awaiting_signature", signing: [{ kind: "tx", hashHex: tx.hashHex }] });

    const done = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(tx.hashHex)]);
    expect(done).toMatchObject({ status: "succeeded", next: false, result: { status: "succeeded", tx_hashes: [tx.hashHex] } });
    expect((await spendOf(owner.userId, r.operation_id)).every((e) => e.state === "settled")).toBe(true);
  });

  it("an envelope another operation already holds sends nothing and reopens the card", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    const view = (await h.approvals.prepare(owner.userId, r.approval_id)).approval;
    const hash = view.signingRequests[0]!.hashHex;
    // An identical call of the same owner built the same envelope first.
    const { operation: twin } = await createOperation(tc.db, { userId: owner.userId, tool: "sign", request: {}, reason: "identical call", now: new Date(tc.clock.now()) });
    await recordChainTx(tc.db, { userId: owner.userId, operationId: twin.id, network: STELLAR_NETWORK, hash, kind: "payment", status: "submitted", now: new Date(tc.clock.now()) });
    const submissions = tc.chain.submissions.length;
    const back = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(hash)]);
    expect(back).toMatchObject({ status: "pending", next: false, signingRequests: [] });
    expect(tc.chain.submissions).toHaveLength(submissions);
    expect(await listChainTxs(tc.db, owner.userId, r.operation_id)).toEqual([]);
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["released"]);
  });

  it("an outcome that cannot be recorded after the owner signed is unknown, with the spend still counted", async () => {
    const h = harness({ sign: unrecordableTool() });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    const view = (await h.approvals.prepare(owner.userId, r.approval_id)).approval;
    const unknown = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(view.signingRequests[0]!.hashHex)]);
    expect(unknown).toMatchObject({ status: "unknown", next: false, result: { status: "unknown", approval_id: r.approval_id } });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "unknown" });
    // The payment landed: its spend moves to settled before the outcome is written, so the failed write leaves it counted.
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["settled"]);
    expect(h.events.ofType("approval.resolved", owner.userId).map((e) => e.payload["status"])).toEqual(["unknown"]);
  });

  it("a transaction applied on chain that failed fails the approval; its fee stays settled, the rest is freed", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    const view = (await h.approvals.prepare(owner.userId, r.approval_id)).approval;
    tc.chain.failNext({ resultCode: "tx_failed", operationCodes: ["op_underfunded"], rejected: false });
    const failed = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(view.signingRequests[0]!.hashHex)]);
    expect(failed).toMatchObject({ status: "failed", result: { status: "failed", error: { code: "tx_failed" }, approval_id: r.approval_id } });
    // The network charged the 100-stroop fee (plan 5.2); the payment itself never left.
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => [e.amount, e.state]).sort()).toEqual([
      ["100", "settled"],
      ["10000000", "released"],
    ]);
    expect(h.events.ofType("approval.resolved", owner.userId).at(-1)!.payload["status"]).toBe("failed");
  });

  it("a transaction refused at submission fails the approval and frees the whole reservation", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    const view = (await h.approvals.prepare(owner.userId, r.approval_id)).approval;
    tc.chain.failNext({ resultCode: "tx_insufficient_fee" });
    const failed = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(view.signingRequests[0]!.hashHex)]);
    expect(failed).toMatchObject({ status: "failed", result: { status: "failed", error: { code: "tx_insufficient_fee" } } });
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ ...XLM_1, state: "released" }]);
  });
});

describe("ask: reject, expiry and the signing window", () => {
  it("reject closes a pending card, and a card waiting for its signature", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const a = await openCard(h, caller, pay(dest, "1"));
    const rejected = await h.approvals.reject(owner.userId, a.approval_id);
    const closed = { status: "rejected", operation_id: a.operation_id, tool: "sign", approval_id: a.approval_id };
    expect(rejected).toMatchObject({ status: "rejected", result: closed });
    expect(await operationOf(owner.userId, a.operation_id)).toMatchObject({ status: "rejected", result: closed });
    expect(await h.approvals.status(caller, { approvalId: a.approval_id }, 0)).toEqual(closed);
    await expect(h.approvals.reject(owner.userId, a.approval_id)).rejects.toMatchObject({ code: "approval_state" });

    const b = await openCard(h, caller, pay(dest, "1"));
    const view = (await h.approvals.prepare(owner.userId, b.approval_id)).approval;
    expect((await spendOf(owner.userId, b.operation_id)).map((e) => e.state)).toEqual(["reserved"]);
    await h.approvals.reject(owner.userId, b.approval_id);
    expect((await spendOf(owner.userId, b.operation_id)).map((e) => e.state)).toEqual(["released"]);
    await expect(h.approvals.submitSignatures(owner.userId, b.approval_id, [owner.sign(view.signingRequests[0]!.hashHex)])).rejects.toMatchObject({
      code: "approval_state",
    });
    expect(h.events.ofType("approval.resolved", owner.userId).map((e) => e.payload["status"])).toEqual(["rejected", "rejected"]);
  });

  it("expire() closes cards past their 30 minutes, and prepare refuses one the job has not reached", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const a = await openCard(h, caller, pay(dest, "1"));
    const b = await openCard(h, caller, pay(dest, "1"));
    tc.clock.advance(30 * 60_000);
    await expect(h.approvals.prepare(owner.userId, b.approval_id)).rejects.toMatchObject({ code: "approval_state", details: { status: "expired" } });
    expect(await h.approvals.expire()).toBeGreaterThanOrEqual(1);
    for (const r of [a, b]) {
      expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "expired" });
      expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "expired", result: { status: "expired", approval_id: r.approval_id } });
    }
    expect(h.events.ofType("approval.resolved", owner.userId).map((e) => e.payload["status"])).toEqual(["expired", "expired"]);
  });

  it("a step whose signing window passed goes back to pending and its reservation is freed", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    const view = (await h.approvals.prepare(owner.userId, r.approval_id)).approval;
    tc.clock.advance(60_000);
    expect(await h.approvals.expire()).toBeGreaterThanOrEqual(1);
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "pending", signing: null, signatureDeadline: null });
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["released"]);
    await expect(h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(view.signingRequests[0]!.hashHex)])).rejects.toMatchObject({
      code: "approval_state",
    });
    const done = await signAll(h, owner, (await h.approvals.prepare(owner.userId, r.approval_id)).approval);
    expect(done.status).toBe("succeeded");
  });
});

describe("ask: restarts", () => {
  it("a card waiting for its signature survives a restart as pending (stale_card, or reconcile)", async () => {
    const before = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const a = await openCard(before, caller, pay(dest, "1"));
    const view = (await before.approvals.prepare(owner.userId, a.approval_id)).approval;

    const after = harness({ sign: paymentTool() });
    await expect(after.approvals.submitSignatures(owner.userId, a.approval_id, [owner.sign(view.signingRequests[0]!.hashHex)])).rejects.toMatchObject({
      code: "stale_card",
    });
    expect(await approvalOf(owner.userId, a.approval_id)).toMatchObject({ status: "pending" });
    expect((await spendOf(owner.userId, a.operation_id)).map((e) => e.state)).toEqual(["released"]);

    const b = await openCard(before, caller, pay(dest, "1"));
    await before.approvals.prepare(owner.userId, b.approval_id);
    const restarted = harness({ sign: paymentTool() });
    await restarted.approvals.reconcile();
    expect(await approvalOf(owner.userId, b.approval_id)).toMatchObject({ status: "pending", signing: null });
    expect((await spendOf(owner.userId, b.operation_id)).map((e) => e.state)).toEqual(["released"]);
    const done = await signAll(restarted, owner, (await restarted.approvals.prepare(owner.userId, b.approval_id)).approval);
    expect(done.status).toBe("succeeded");
  });

  it("a card left submitting is decided by its transaction on chain", async () => {
    const stall = stallingGateway(tc.chain, { forward: true });
    const before = harness({ sign: paymentTool() }, { ...tc.ctx, stellar: stall });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(before, caller, pay(dest, "1"));
    const view = (await before.approvals.prepare(owner.userId, r.approval_id)).approval;
    void before.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(view.signingRequests[0]!.hashHex)]);
    const hash = await stall.submitted;
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "submitting" });

    const after = harness({ sign: paymentTool() });
    await after.approvals.reconcile();
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "succeeded" });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "succeeded", result: { status: "succeeded", tx_hashes: [hash], mode: "ask" } });
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ ...XLM_1, state: "settled" }]);
    expect(after.events.forUser(owner.userId).map((e) => e.type)).toEqual(["approval.resolved", "operation.succeeded"]);
  });

  it("a step that landed before a crash is finished by reconcile, never opened for a second payment", async () => {
    const db = trapDb(tc.db, operationStatusUpdate("succeeded"), "hang");
    const before = harness({ sign: paymentTool() }, { ...tc.ctx, db });
    const { owner, caller, dest } = await newOwner();
    const destBefore = tc.chain.xlmOf(dest)!;
    const r = await openCard(before, caller, pay(dest, "1"));
    const view = (await before.approvals.prepare(owner.userId, r.approval_id)).approval;
    const hash = view.signingRequests[0]!.hashHex;
    // The payment lands and is recorded; the process dies while finishing the operation.
    void before.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(hash)]);
    await db.sprung;
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "submitting" });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "pending_approval" });
    expect(tc.chain.xlmOf(dest)).toBe(destBefore + 10_000_000n);

    const after = harness({ sign: paymentTool() });
    await after.approvals.reconcile();
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "succeeded" });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "succeeded", result: { status: "succeeded", mode: "ask", tx_hashes: [hash] } });
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ ...XLM_1, state: "settled" }]);
    expect(after.events.forUser(owner.userId).map((e) => e.type)).toEqual(["approval.resolved", "operation.succeeded"]);
    expect(await after.approvals.status(caller, { approvalId: r.approval_id }, 0)).toMatchObject({ status: "succeeded", tx_hashes: [hash] });
    // Nothing is left to approve: one payment.
    await expect(after.approvals.prepare(owner.userId, r.approval_id)).rejects.toMatchObject({ code: "approval_state" });
    expect(tc.chain.xlmOf(dest)).toBe(destBefore + 10_000_000n);
  });

  it("a landed transaction whose outcome was not saved yet is looked up, not sent again", async () => {
    // The process dies right after chain_txs says succeeded, before the outcome reaches the operation.
    const outcomeSave = (sql: string, params: readonly unknown[]) => sql.startsWith("update operations") && params.some((p) => typeof p === "string" && p.includes('"outcomes":[{'));
    const db = trapDb(tc.db, outcomeSave, "hang");
    const before = harness({ sign: paymentTool() }, { ...tc.ctx, db });
    const { owner, caller, dest } = await newOwner();
    const destBefore = tc.chain.xlmOf(dest)!;
    const r = await openCard(before, caller, pay(dest, "1"));
    const view = (await before.approvals.prepare(owner.userId, r.approval_id)).approval;
    const hash = view.signingRequests[0]!.hashHex;
    void before.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(hash)]);
    await db.sprung;
    expect((await listChainTxs(tc.db, owner.userId, r.operation_id)).map((t) => t.status)).toEqual(["succeeded"]);
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ effects: { outcomes: [] } });

    const after = harness({ sign: paymentTool() });
    await after.approvals.reconcile();
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "succeeded" });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "succeeded", result: { status: "succeeded", tx_hashes: [hash], result: { paid: "1", hash } } });
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ ...XLM_1, state: "settled" }]);
    expect(tc.chain.xlmOf(dest)).toBe(destBefore + 10_000_000n);
  });

  it("a crash while the next step is built reopens the card at that step, never the one on chain", async () => {
    const tool = hangingSecondStepTool();
    const before = harness({ write: tool });
    const { owner, caller } = await newOwner();
    const r = await openCard(before, caller, { reason: "two calls" }, "write");
    const one = (await before.approvals.prepare(owner.userId, r.approval_id)).approval.signingRequests[0]!;
    void before.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(one.hashHex)]);
    await tool.building;
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "submitting", step: 0 });

    const after = harness({ write: stepsTool() });
    await after.approvals.reconcile();
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "pending", step: 1, signing: null });
    expect(after.events.ofType("approval.requested", owner.userId).map((e) => e.payload)).toEqual([
      { approvalId: r.approval_id, operationId: r.operation_id, tool: "write", title: "Call step_one then step_two" },
    ]);
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "pending_approval" });

    // The card is shown again with step 2's effects, then step 2 (not step 1) is signed.
    const refreshed = await after.approvals.prepare(owner.userId, r.approval_id);
    expect(refreshed).toMatchObject({ refreshed: true, approval: { status: "pending", step: 1 } });
    expect(refreshed.approval.card.effects).toHaveLength(2);
    const prepared = await after.approvals.prepare(owner.userId, r.approval_id);
    expect(prepared).toMatchObject({ refreshed: false, approval: { status: "awaiting_signature", step: 1 } });
    const two = prepared.approval.signingRequests[0]!;
    expect(two.hashHex).not.toBe(one.hashHex);
    const done = await signAll(after, owner, prepared.approval);
    expect(done).toMatchObject({ status: "succeeded", result: { status: "succeeded", tx_hashes: [one.hashHex, two.hashHex] } });
  });

  it("a call that stopped halfway is reconciled by the expiry job once no run of this process drives it", async () => {
    // A lost connection while the operation is finished: submitSignatures fails, the card stays submitting.
    const db = trapDb(tc.db, operationStatusUpdate("succeeded"), "throw");
    const h = harness({ sign: paymentTool() }, { ...tc.ctx, db });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    const view = (await h.approvals.prepare(owner.userId, r.approval_id)).approval;
    const hash = view.signingRequests[0]!.hashHex;
    await expect(h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(hash)])).rejects.toThrow("Connection terminated unexpectedly");
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "submitting" });
    // Meanwhile the user's other cards wait: one approval in flight per user.
    const other = await openCard(h, caller, pay(dest, "1"));
    await expect(h.approvals.prepare(owner.userId, other.approval_id)).rejects.toMatchObject({ code: "approval_state", details: { busy: r.approval_id } });

    // Not before two quiet minutes.
    tc.clock.advance(60_000);
    await h.approvals.expire();
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "submitting" });
    tc.clock.advance(60_000);
    await h.approvals.expire();
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "submitting" });
    tc.clock.advance(1_000);
    expect(await h.approvals.expire()).toBeGreaterThanOrEqual(1);
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "succeeded" });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "succeeded", result: { status: "succeeded", tx_hashes: [hash] } });
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ ...XLM_1, state: "settled" }]);
    expect(h.events.ofType("approval.resolved", owner.userId).map((e) => e.payload["status"])).toEqual(["succeeded"]);
    expect((await h.approvals.prepare(owner.userId, other.approval_id)).approval.status).toBe("awaiting_signature");
  });

  it("the expiry job never touches a submitting card whose step is still running", async () => {
    const stall = stallingGateway(tc.chain, { forward: false });
    const h = harness({ sign: paymentTool() }, { ...tc.ctx, stellar: stall });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    const view = (await h.approvals.prepare(owner.userId, r.approval_id)).approval;
    void h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(view.signingRequests[0]!.hashHex)]);
    await stall.submitted;
    tc.clock.advance(10 * 60_000);
    await h.approvals.expire();
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "submitting" });
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["reserved"]);
    expect(await listChainTxs(tc.db, owner.userId, r.operation_id)).toMatchObject([{ status: "pending" }]);
  });

  it("a card left preparing with no run of this process on it is reopened by the expiry job", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    // A prepare whose own way back to pending failed: the card stays preparing, nothing drives it.
    await transitionApproval(tc.db, { id: r.approval_id, userId: owner.userId, from: ["pending"], to: "preparing", now: new Date(tc.clock.now()) });
    const other = await openCard(h, caller, pay(dest, "1"));
    await expect(h.approvals.prepare(owner.userId, other.approval_id)).rejects.toMatchObject({ code: "approval_state" });

    tc.clock.advance(2 * 60_000);
    await h.approvals.expire();
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "preparing" });
    tc.clock.advance(1_000);
    expect(await h.approvals.expire()).toBeGreaterThanOrEqual(1);
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "pending", signing: null });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "pending_approval" });
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([]);
    // The user's other cards move again, and so does this one.
    expect((await h.approvals.prepare(owner.userId, other.approval_id)).approval.status).toBe("awaiting_signature");
    await h.approvals.reject(owner.userId, other.approval_id);
    expect((await h.approvals.prepare(owner.userId, r.approval_id)).approval.status).toBe("awaiting_signature");
  });

  it("the expiry job leaves a card alone while its prepare still runs", async () => {
    const base = paymentTool();
    let gate: Promise<void> | null = null;
    let open: () => void = () => {};
    const slow: ToolDefinition<PayInput, PayIntent> = {
      ...base,
      async build(...args) {
        if (gate) await gate;
        return base.build(...args);
      },
    };
    const h = harness({ sign: slow });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const prepared = h.approvals.prepare(owner.userId, r.approval_id);
    for (let i = 0; i < 100 && (await approvalOf(owner.userId, r.approval_id)).status !== "preparing"; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "preparing" });
    tc.clock.advance(10 * 60_000);
    await h.approvals.expire();
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "preparing" });
    open();
    expect((await prepared).approval.status).toBe("awaiting_signature");
  });

  it("a card closed after its call was decided another way leaves the call's result alone", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    // runTool failed after the card opened (its catch): the call is failed, the card still pending.
    const decide = async (r: { operation_id: string }) => {
      const result: ToolResult = { status: "failed", operation_id: r.operation_id, tool: "sign", error: { code: "internal_error", message: "pera hit an unexpected error while running this call." }, tx_hashes: [] };
      await updateOperation(tc.db, { id: r.operation_id, userId: owner.userId, patch: { status: "failed", result }, now: new Date(tc.clock.now()) });
      return result;
    };
    const rejected = await openCard(h, caller, pay(dest, "1"));
    const failed = await decide(rejected);
    await h.approvals.reject(owner.userId, rejected.approval_id);
    expect(await approvalOf(owner.userId, rejected.approval_id)).toMatchObject({ status: "rejected" });
    expect(await operationOf(owner.userId, rejected.operation_id)).toMatchObject({ status: "failed", result: failed });
    expect(await h.approvals.status(caller, { approvalId: rejected.approval_id }, 0)).toEqual(failed);

    const expired = await openCard(h, caller, pay(dest, "1"));
    const failedToo = await decide(expired);
    tc.clock.advance(31 * 60_000);
    await h.approvals.expire();
    expect(await approvalOf(owner.userId, expired.approval_id)).toMatchObject({ status: "expired" });
    expect(await operationOf(owner.userId, expired.operation_id)).toMatchObject({ status: "failed", result: failedToo });
    expect(await h.approvals.status(caller, { operationId: expired.operation_id }, 0)).toEqual(failedToo);

    // A card the owner rejects while its call waits: the call is rejected, as before.
    const plain = await openCard(h, caller, pay(dest, "1"));
    await h.approvals.reject(owner.userId, plain.approval_id);
    expect(await operationOf(owner.userId, plain.operation_id)).toMatchObject({ status: "rejected", result: { status: "rejected", approval_id: plain.approval_id } });
    expect(await h.approvals.status(caller, { approvalId: plain.approval_id }, 0)).toEqual({ status: "rejected", operation_id: plain.operation_id, tool: "sign", approval_id: plain.approval_id });
  });

  it("a call finished before a crash while its card was still submitting: reconcile moves the card and keeps the stored result", async () => {
    // The process dies while the card follows the operation, which already holds its result.
    const cardDone = (sql: string, params: readonly unknown[]) => sql.startsWith("update approvals") && params.includes("succeeded");
    const db = trapDb(tc.db, cardDone, "hang");
    const before = harness({ sign: paymentTool() }, { ...tc.ctx, db });
    const { owner, caller, dest } = await newOwner();
    const destBefore = tc.chain.xlmOf(dest)!;
    const r = await openCard(before, caller, pay(dest, "1"));
    const view = (await before.approvals.prepare(owner.userId, r.approval_id)).approval;
    const hash = view.signingRequests[0]!.hashHex;
    void before.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(hash)]);
    await db.sprung;
    const stored = (await operationOf(owner.userId, r.operation_id)).result;
    expect(stored).toMatchObject({ status: "succeeded", tx_hashes: [hash], result: { paid: "1", hash } });
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "submitting" });

    // A finish() that would now answer differently: the stored result stands.
    const after = harness({ sign: { ...paymentTool(), finish: () => ({ status: "succeeded", result: { second: true } }) } });
    await after.approvals.reconcile();
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "succeeded" });
    expect((await operationOf(owner.userId, r.operation_id)).result).toEqual(stored);
    expect(await after.approvals.status(caller, { approvalId: r.approval_id }, 0)).toEqual(stored);
    expect(after.events.forUser(owner.userId).map((e) => e.type)).toEqual(["approval.resolved", "operation.succeeded"]);
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ ...XLM_1, state: "settled" }]);
    expect(tc.chain.xlmOf(dest)).toBe(destBefore + 10_000_000n);
  });

  it("a signed message whose call was not finished before a crash: reconcile finishes it from the recorded outcome, never calls it unknown", async () => {
    // No transaction to look up: only the recorded outcome says the step ran.
    const db = trapDb(tc.db, operationStatusUpdate("succeeded"), "hang");
    const before = harness({ sign: signTool }, { ...tc.ctx, db });
    const { owner, caller } = await newOwner();
    const r = await openCard(before, caller, { reason: "prove the wallet", kind: "message", message: "hello from the owner" });
    const request = (await before.approvals.prepare(owner.userId, r.approval_id)).approval.signingRequests[0]!;
    expect(request.kind).toBe("message");
    void before.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(request.hashHex)]);
    await db.sprung;
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "submitting" });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "pending_approval", effects: { outcomes: [{ status: "succeeded" }] } });

    const after = harness({ sign: signTool });
    await after.approvals.reconcile();
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "succeeded" });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "succeeded", result: { status: "succeeded", result: { hash: request.hashHex } } });
    expect(after.events.forUser(owner.userId).map((e) => e.type)).toEqual(["approval.resolved", "operation.succeeded"]);
  });

  it("the last of two steps landed and was recorded before a crash: reconcile finishes the call with both hashes", async () => {
    const db = trapDb(tc.db, operationStatusUpdate("succeeded"), "hang");
    const before = harness({ write: stepsTool() }, { ...tc.ctx, db });
    const { owner, caller } = await newOwner();
    const r = await openCard(before, caller, { reason: "two calls" }, "write");
    const one = (await before.approvals.prepare(owner.userId, r.approval_id)).approval.signingRequests[0]!;
    const next = await before.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(one.hashHex)]);
    expect(next).toMatchObject({ status: "awaiting_signature", step: 1, next: true });
    const two = next.signingRequests[0]!;
    void before.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(two.hashHex)]);
    await db.sprung;
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "submitting", step: 1 });

    const after = harness({ write: stepsTool() });
    await after.approvals.reconcile();
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "succeeded" });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "succeeded", result: { status: "succeeded", tx_hashes: [one.hashHex, two.hashHex] } });
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).not.toContain("reserved");
    await expect(after.approvals.prepare(owner.userId, r.approval_id)).rejects.toMatchObject({ code: "approval_state" });
  });

  it("tx_bad_seq, then a crash before the card reopened: reconcile reopens it, nothing was applied, and one payment follows", async () => {
    const reopen = (sql: string, params: readonly unknown[]) => sql.startsWith("update approvals") && params.includes("pending");
    const db = trapDb(tc.db, reopen, "hang", { armed: false });
    const before = harness({ sign: paymentTool() }, { ...tc.ctx, db });
    const { owner, caller, dest } = await newOwner();
    const destBefore = tc.chain.xlmOf(dest)!;
    const r = await openCard(before, caller, pay(dest, "1"));
    const view = (await before.approvals.prepare(owner.userId, r.approval_id)).approval;
    const refused = view.signingRequests[0]!.hashHex;
    db.arm();
    tc.chain.failNext({ resultCode: "tx_bad_seq" });
    void before.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(refused)]);
    await db.sprung;
    // The refused attempt's outcome is gone from the state; chain_txs keeps it as failed.
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "submitting", step: 0 });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "pending_approval", effects: { outcomes: [] } });
    expect((await listChainTxs(tc.db, owner.userId, r.operation_id)).map((t) => ({ hash: t.hash, status: t.status }))).toEqual([{ hash: refused, status: "failed" }]);

    const after = harness({ sign: paymentTool() });
    await after.approvals.reconcile();
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "pending", step: 0, signing: null });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "pending_approval" });
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["released"]);

    // A second later: a new envelope (another maxTime), so the refused hash cannot reappear by coincidence.
    tc.clock.advance(1_000);
    const done = await signAll(after, owner, (await after.approvals.prepare(owner.userId, r.approval_id)).approval);
    expect(done).toMatchObject({ status: "succeeded", result: { status: "succeeded" } });
    expect(JSON.stringify(done.result)).not.toContain(refused);
    expect(tc.chain.xlmOf(dest)).toBe(destBefore + 10_000_000n);
  });

  it("a transaction that never reached the network: unknown, then failed once it expired", async () => {
    const stall = stallingGateway(tc.chain, { forward: false });
    const before = harness({ sign: paymentTool() }, { ...tc.ctx, stellar: stall });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(before, caller, pay(dest, "1"));
    const view = (await before.approvals.prepare(owner.userId, r.approval_id)).approval;
    void before.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(view.signingRequests[0]!.hashHex)]);
    await stall.submitted;

    const after = harness({ sign: paymentTool() });
    await after.approvals.reconcile();
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "unknown" });
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "unknown", result: { status: "unknown", approval_id: r.approval_id } });
    const spend = await listSpendByOperation(tc.db, owner.userId, r.operation_id);
    expect(spend.map((e) => e.state)).toEqual(["unknown"]);

    // Still inside the transaction's validity: nothing to decide yet.
    await after.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "unknown" });

    // At maxTime RPC may not serve the last ledgers yet: "not found" is final only NOT_FOUND_GRACE_MS later.
    tc.clock.set(Date.parse(spend[0]!.validUntil!));
    await after.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "unknown" });
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["unknown"]);
    expect((await listChainTxs(tc.db, owner.userId, r.operation_id)).map((t) => t.status)).not.toContain("failed");

    tc.clock.set(Date.parse(spend[0]!.validUntil!) + NOT_FOUND_GRACE_MS);
    await after.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "failed", result: { status: "failed", error: { code: "not_on_chain" } } });
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["released"]);
    // The approval stays unknown (terminal); approval_status reads the operation's result.
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "unknown" });
    expect(await after.approvals.status(caller, { approvalId: r.approval_id }, 0)).toMatchObject({ status: "failed", error: { code: "not_on_chain" } });
  });

  it("an unknown outcome that did land becomes succeeded through resolveUnknown", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    const view = (await h.approvals.prepare(owner.userId, r.approval_id)).approval;
    tc.chain.timeoutNext({ applied: true });
    const unknown = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(view.signingRequests[0]!.hashHex)]);
    expect(unknown).toMatchObject({ status: "unknown", result: { status: "unknown" } });
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["unknown"]);

    expect(await h.approvals.resolveUnknown()).toBeGreaterThanOrEqual(1);
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "succeeded", result: { status: "succeeded", mode: "ask", approval_id: r.approval_id } });
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ ...XLM_1, state: "settled" }]);
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "unknown" });
    expect(await h.approvals.status(caller, { approvalId: r.approval_id }, 0)).toMatchObject({ status: "succeeded" });
  });
});

describe("ask: unknown outcomes and the signing window against the transaction's validity", () => {
  it("an unknown transaction stays counted until its maxTime, past the card's window, and settles when it lands late", async () => {
    // The card goes stale 90 s after the build (30 s to sign); the transaction can land for 120 s.
    const h = harness({ sign: staleAtTool([90_000]) });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    const view = (await h.approvals.prepare(owner.userId, r.approval_id)).approval;
    const request = view.signingRequests[0]!;
    if (request.kind !== "tx") throw new Error("expected a transaction");
    const staleAt = tc.clock.now() + 90_000;
    const maxTime = Number(txPreconditions(request.xdr).timeBounds!.maxTime) * 1000;
    expect(maxTime).toBeGreaterThan(staleAt);
    tc.chain.timeoutNext({ applied: false });
    expect(await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(request.hashHex)])).toMatchObject({ status: "unknown" });
    const spend = await listSpendByOperation(tc.db, owner.userId, r.operation_id);
    expect(spend.map((e) => ({ state: e.state, validUntil: e.validUntil }))).toEqual([{ state: "unknown", validUntil: new Date(maxTime).toISOString() }]);

    // Past the card's window, inside the transaction's: undecided; nothing is marked failed or freed.
    tc.clock.set(staleAt + 1_000);
    await h.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "unknown" });
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["unknown"]);
    expect((await listChainTxs(tc.db, owner.userId, r.operation_id)).map((t) => t.status)).toEqual(["unknown"]);

    // The signed envelope reaches a ledger before its maxTime after all.
    const sent = tc.chain.submissions.find((s) => s.hash === request.hashHex)!;
    expect((await tc.chain.submit(sent.xdr)).status).toBe("success");
    await h.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "succeeded", result: { status: "succeeded", tx_hashes: [request.hashHex] } });
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([{ ...XLM_1, state: "settled" }]);
    expect((await listChainTxs(tc.db, owner.userId, r.operation_id)).map((t) => t.status)).toEqual(["succeeded"]);
  });

  it("an unknown transaction found failed on chain fails the call; its fee stays settled, the rest is freed", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller } = await newOwner();
    // No such account: the payment fails when applied (op_no_destination), the fee is charged.
    const nowhere = Keypair.random().publicKey();
    const r = await openCard(h, caller, pay(nowhere, "1"));
    const view = (await h.approvals.prepare(owner.userId, r.approval_id)).approval;
    tc.chain.timeoutNext({ applied: true });
    expect(await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(view.signingRequests[0]!.hashHex)])).toMatchObject({ status: "unknown" });
    await h.approvals.resolveUnknown();
    expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "failed", result: { status: "failed", error: { code: "tx_failed" } } });
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => [e.amount, e.state]).sort()).toEqual([
      ["100", "settled"],
      ["10000000", "released"],
    ]);
  });

  it("a build that leaves no time to sign is made once more, then refused: nothing is parked or reserved", async () => {
    const tool = staleAtTool([120_000]);
    const h = harness({ sign: tool });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    // Stale 60 s after the build: the signing deadline (staleAt − 60 s) is now.
    tool.staleMs = [60_000];
    const builds = tool.builds;
    await expect(h.approvals.prepare(owner.userId, r.approval_id)).rejects.toMatchObject({ code: "signing_window_passed", details: { step: 0 } });
    expect(tool.builds - builds).toBe(2);
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "pending", signing: null, signatureDeadline: null });
    expect(await spendOf(owner.userId, r.operation_id)).toEqual([]);
  });

  it("a build that leaves no time to sign is replaced by a fresh one that does", async () => {
    const tool = staleAtTool([120_000]);
    const h = harness({ sign: tool });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    tool.staleMs = [30_000, 120_000];
    const builds = tool.builds;
    const prepared = await h.approvals.prepare(owner.userId, r.approval_id);
    expect(tool.builds - builds).toBe(2);
    expect(prepared.approval).toMatchObject({ status: "awaiting_signature", signatureDeadline: new Date(tc.clock.now() + 60_000).toISOString() });
    // Parked with time left: the expiry job leaves it alone.
    await h.approvals.expire();
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "awaiting_signature" });
    expect((await signAll(h, owner, prepared.approval)).status).toBe("succeeded");
  });

  it("a next step that leaves no time to sign goes back to pending at that step, never waits with a past deadline", async () => {
    const base = stepsTool();
    let tight = true;
    const tool: ToolDefinition<BaseInput, { fns: string[] }> = {
      ...base,
      async build(intent, index, done, tctx) {
        const step = await base.build(intent, index, done, tctx);
        // Step 2 goes stale 60 s after each build while `tight`: no time to sign it.
        return index === 1 && tight ? { ...step, staleAt: tctx.app.clock.now() + 60_000 } : step;
      },
    };
    const h = harness({ write: tool });
    const { owner, caller } = await newOwner();
    const r = await openCard(h, caller, { reason: "two calls" }, "write");
    const one = (await h.approvals.prepare(owner.userId, r.approval_id)).approval.signingRequests[0]!;
    const after = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(one.hashHex)]);
    expect(after).toMatchObject({ status: "pending", step: 1, next: false, signingRequests: [], signatureDeadline: null });

    tight = false;
    let prepared = await h.approvals.prepare(owner.userId, r.approval_id);
    if (prepared.refreshed) prepared = await h.approvals.prepare(owner.userId, r.approval_id);
    expect(prepared.approval).toMatchObject({ status: "awaiting_signature", step: 1 });
    expect((await signAll(h, owner, prepared.approval)).status).toBe("succeeded");
  });
});

describe("ask: a step built after the previous one landed", () => {
  const ROUTER_FN = "swap_exact_tokens_for_tokens";
  const ONE_XLM = 10_000_000n;
  /** minResourceFee of the fake Soroswap simulations. */
  const RESOURCE_FEE = 60_000n;
  const nowSec = (): number => Math.floor(tc.clock.now() / 1000);

  /** POST /quote: amountOut from `out`, otherAmountThreshold at exactly the requested slippage. */
  function quoteReply(body: unknown, out: (amountIn: bigint) => bigint): FakeReply {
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
  }

  /** POST /quote/build: the router swap for `from` (source-account auth, simulated and assembled), as Soroswap returns it; to `from` unless `recipient` says otherwise. */
  function buildReply(body: unknown, recipient?: string): FakeReply {
    const b = body as { quote: { assetIn: string; assetOut: string; amountIn: string; otherAmountThreshold: string }; from: string };
    const amountIn = BigInt(b.quote.amountIn);
    const args = swapArgs({ kind: "router", owner: b.from, recipient: recipient ?? b.from, tokenIn: b.quote.assetIn, tokenOut: b.quote.assetOut, amountIn, minOut: BigInt(b.quote.otherAmountThreshold) });
    const call = contractCall(TEST_SOROSWAP_ROUTER, ROUTER_FN, args);
    const pull = invocation(contractCall(b.quote.assetIn, "transfer", [addressVal(b.from), addressVal(PAIR), i128Val(amountIn)]));
    const auth = new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: invocation(call, [pull]) });
    const op = Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(call), auth: [auth] });
    const raw = TransactionBuilder.fromXDR(classicTx({ source: b.from, ops: [op], sequence: tc.chain.sequenceOf(b.from)!.toString(), maxTime: nowSec() + 180 }), Networks.TESTNET) as Transaction;
    return { status: 201, body: { xdr: assemble(raw, buildSimulation({ minResourceFee: RESOURCE_FEE }, tc.chain.currentLedger().sequence)).toXDR() } };
  }

  /** Soroswap's 428 for an owner without a USDC trustline, carrying the owner's unsigned changeTrust. */
  function trustlineRequired(owner: string): FakeReply {
    const changeTrust = classicTx({ source: owner, ops: [Operation.changeTrust({ asset: TESTNET_USDC })], sequence: tc.chain.sequenceOf(owner)!.toString(), maxTime: nowSec() + 180 });
    return { status: 428, body: { action: "CREATE_TRUSTLINE", message: "Trustline required", actionData: { xdr: changeTrust, signer: owner, assetCode: "USDC", assetIssuer: USDC.issuer } } };
  }

  /** The router on the FakeChain: the simulation's token events and the transfers a submission applies. */
  function routerPool(out: (amountIn: bigint) => bigint): () => void {
    const read = (args: xdr.ScVal[]) => {
      const path = scValToNative(args[2]!) as string[];
      return { tokenIn: path[0]!, tokenOut: path[path.length - 1]!, amountIn: BigInt(scValToNative(args[0]!) as bigint), to: scValToNative(args[3]!) as string };
    };
    const event = (token: string, from: string, to: string, amount: bigint) => sacTransferEvent(token === USDC.sac ? "USDC" : "XLM", from, to, amount);
    const stopSimulation = tc.chain.simulateCall(TEST_SOROSWAP_ROUTER, ROUTER_FN, (args, tx) => {
      const c = read(args);
      return { events: [event(c.tokenIn, tx.source, PAIR, c.amountIn), event(c.tokenOut, PAIR, c.to, out(c.amountIn))], minResourceFee: RESOURCE_FEE };
    });
    const stopInvoke = tc.chain.onInvoke(TEST_SOROSWAP_ROUTER, ROUTER_FN, (args, tx) => {
      const c = read(args);
      return {
        transfers: [
          { token: c.tokenIn, from: tx.source, to: PAIR, amount: c.amountIn },
          { token: c.tokenOut, from: PAIR, to: c.to, amount: out(c.amountIn) },
        ],
      };
    });
    return () => {
      stopSimulation();
      stopInvoke();
    };
  }

  const floorOf = (card: ApprovalView["card"]): bigint => (card.facts.tool === "swap" && card.facts.quote ? BigInt(card.facts.quote.minOut) : -1n);

  it("a trustline, then a fresh quote below the card's floor: the card is refreshed, nothing is signed (plan 5.4)", async () => {
    let pct = 100n;
    // 1 XLM → 2.3752475 Circle USDC (the recorded strict-send rate), times pct %.
    const out = (amountIn: bigint): bigint => (amountIn * 23_752_475n * pct) / (ONE_XLM * 100n);
    const { owner, caller } = await newOwner();
    const address = owner.wallet.address;
    tc.chain.setTokenBalance(USDC.sac, PAIR, 10n ** 15n);
    tc.useSoroswap({ quote: (body) => quoteReply(body, out), build: (body) => (tc.chain.trustlineOf(address, "USDC") ? buildReply(body) : trustlineRequired(address)) });
    const stopPool = routerPool(out);
    try {
      const h = harness({ swap: swapTool });
      const r = await openCard(h, caller, { reason: "rebalance", asset_in: "XLM", asset_out: "USDC", amount: "1" }, "swap");
      const prepared = await h.approvals.prepare(owner.userId, r.approval_id);
      expect(prepared.approval).toMatchObject({ status: "awaiting_signature", step: 0, card: { steps: ["trustline", "swap"] } });
      const approvedFloor = floorOf(prepared.approval.card);
      expect(approvedFloor).toBe(23_633_712n);
      const trust = prepared.approval.signingRequests[0]!;

      // The price drops while the owner signs the trustline.
      pct = 90n;
      const after = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(trust.hashHex)]);
      expect(after).toMatchObject({ status: "pending", step: 1, next: false, signingRequests: [] });
      expect(tc.chain.trustlineOf(address, "USDC")).toMatchObject({ balance: 0n });
      const newFloor = floorOf(after.card);
      expect(newFloor).toBe(computeDestMin(out(ONE_XLM), 50));
      expect(newFloor).toBeLessThan(approvedFloor);
      expect(after.card.effects).toHaveLength(2);
      expect(h.events.ofType("approval.requested", owner.userId)).toHaveLength(2);
      expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "pending_approval" });

      // The owner approves the refreshed card: the swap is built again and matches it.
      const again = await h.approvals.prepare(owner.userId, r.approval_id);
      expect(again).toMatchObject({ refreshed: false, approval: { status: "awaiting_signature", step: 1 } });
      const done = await signAll(h, owner, again.approval);
      expect(done).toMatchObject({ status: "succeeded", result: { status: "succeeded" } });
      expect(tc.chain.trustlineOf(address, "USDC")!.balance).toBeGreaterThanOrEqual(newFloor);
    } finally {
      stopPool();
      tc.useSoroswap({});
    }
  });

  it("a trustline, then a fresh quote at or above the card's floor: the swap is asked for at once, the floor unchanged", async () => {
    let pct = 100n;
    const out = (amountIn: bigint): bigint => (amountIn * 23_752_475n * pct) / (ONE_XLM * 100n);
    const { owner, caller } = await newOwner();
    const address = owner.wallet.address;
    tc.chain.setTokenBalance(USDC.sac, PAIR, 10n ** 15n);
    tc.useSoroswap({ quote: (body) => quoteReply(body, out), build: (body) => (tc.chain.trustlineOf(address, "USDC") ? buildReply(body) : trustlineRequired(address)) });
    const stopPool = routerPool(out);
    try {
      const h = harness({ swap: swapTool });
      const r = await openCard(h, caller, { reason: "rebalance", asset_in: "XLM", asset_out: "USDC", amount: "1" }, "swap");
      const prepared = await h.approvals.prepare(owner.userId, r.approval_id);
      const approvedFloor = floorOf(prepared.approval.card);
      // The price improves while the owner signs the trustline.
      pct = 101n;
      const after = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(prepared.approval.signingRequests[0]!.hashHex)]);
      expect(after).toMatchObject({ status: "awaiting_signature", step: 1, next: true });
      expect(after.signingRequests[0]!.kind).toBe("tx");
      expect(floorOf(after.card)).toBe(approvedFloor);
      expect(h.events.ofType("approval.requested", owner.userId)).toHaveLength(1);
      const done = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(after.signingRequests[0]!.hashHex)]);
      expect(done).toMatchObject({ status: "succeeded", result: { status: "succeeded" } });
      expect(tc.chain.trustlineOf(address, "USDC")!.balance).toBeGreaterThan(approvedFloor);
    } finally {
      stopPool();
      tc.useSoroswap({});
    }
  });

  it("a trustline, then a swap built to pay a stranger: the call fails at once with swap_recipient_not_owner, the trustline stays", async () => {
    const out = (amountIn: bigint): bigint => (amountIn * 23_752_475n) / ONE_XLM;
    const { owner, caller } = await newOwner();
    const address = owner.wallet.address;
    tc.chain.setTokenBalance(USDC.sac, PAIR, 10n ** 15n);
    tc.useSoroswap({ quote: (body) => quoteReply(body, out), build: (body) => (tc.chain.trustlineOf(address, "USDC") ? buildReply(body, STRANGER) : trustlineRequired(address)) });
    const stopPool = routerPool(out);
    try {
      const h = harness({ swap: swapTool });
      const r = await openCard(h, caller, { reason: "rebalance", asset_in: "XLM", asset_out: "USDC", amount: "1" }, "swap");
      const prepared = await h.approvals.prepare(owner.userId, r.approval_id);
      expect(prepared.approval).toMatchObject({ status: "awaiting_signature", step: 0, card: { steps: ["trustline", "swap"] } });
      // The trustline lands; the swap built right after it is refused, which no approval can change.
      const after = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(prepared.approval.signingRequests[0]!.hashHex)]);
      expect(after).toMatchObject({ status: "failed", next: false, signingRequests: [], result: { status: "failed", error: { code: "step_not_allowed" } } });
      expect(tc.chain.trustlineOf(address, "USDC")).toMatchObject({ balance: 0n });
      const op = await operationOf(owner.userId, r.operation_id);
      expect(op).toMatchObject({ status: "failed", rule: "swap_recipient_not_owner" });
      const result = op.result as { error: { message: string }; tx_hashes: string[] };
      expect(result.error.message.startsWith(`Step 2 (swap) is no longer allowed: ${RULES.swap_recipient_not_owner.text} pera refused the swap transaction: `)).toBe(true);
      expect(result.error.message).toContain(STRANGER);
      expect(result.tx_hashes).toHaveLength(1);
      expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "failed", signing: null });
      expect(h.events.ofType("approval.resolved", owner.userId).map((e) => e.payload["status"])).toEqual(["failed"]);
      // The trustline's fee stays spent; nothing stays reserved, and the swap was never asked for.
      expect((await spendOf(owner.userId, r.operation_id)).filter((e) => e.state === "reserved")).toEqual([]);
      await expect(h.approvals.prepare(owner.userId, r.approval_id)).rejects.toMatchObject({ code: "approval_state" });
    } finally {
      stopPool();
      tc.useSoroswap({});
    }
  });

  it("a trustline, then a swap whose build fails for another reason: the card waits at that step and preparing it again finishes the call", async () => {
    const out = (amountIn: bigint): bigint => (amountIn * 23_752_475n) / ONE_XLM;
    const { owner, caller } = await newOwner();
    const address = owner.wallet.address;
    let down = true;
    tc.chain.setTokenBalance(USDC.sac, PAIR, 10n ** 15n);
    tc.useSoroswap({
      quote: (body) => quoteReply(body, out),
      build: (body) => (!tc.chain.trustlineOf(address, "USDC") ? trustlineRequired(address) : down ? { status: 500, body: { message: "Internal Server Error" } } : buildReply(body)),
    });
    const stopPool = routerPool(out);
    try {
      const h = harness({ swap: swapTool });
      const r = await openCard(h, caller, { reason: "rebalance", asset_in: "XLM", asset_out: "USDC", amount: "1" }, "swap");
      const prepared = await h.approvals.prepare(owner.userId, r.approval_id);
      const after = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(prepared.approval.signingRequests[0]!.hashHex)]);
      expect(after).toMatchObject({ status: "pending", step: 1, next: false, signingRequests: [] });
      expect(await operationOf(owner.userId, r.operation_id)).toMatchObject({ status: "pending_approval" });
      expect(h.events.ofType("approval.resolved", owner.userId)).toEqual([]);

      down = false;
      // The swap was never built while the card waited, so the owner sees its effects on the card first.
      const refreshed = await h.approvals.prepare(owner.userId, r.approval_id);
      expect(refreshed).toMatchObject({ refreshed: true, approval: { status: "pending", step: 1 } });
      expect(refreshed.approval.card.effects).toHaveLength(2);
      const again = await h.approvals.prepare(owner.userId, r.approval_id);
      expect(again).toMatchObject({ refreshed: false, approval: { status: "awaiting_signature", step: 1 } });
      const done = await signAll(h, owner, again.approval);
      expect(done).toMatchObject({ status: "succeeded", result: { status: "succeeded" } });
      expect((done.result as { tx_hashes: string[] }).tx_hashes).toHaveLength(2);
    } finally {
      stopPool();
      tc.useSoroswap({});
    }
  });
});

describe("ask: scoping and approval_status", () => {
  it("another user's approval behaves as not found", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const intruder = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    const otherId = intruder.owner.userId;
    expect(await h.approvals.get(otherId, r.approval_id)).toBeNull();
    expect((await h.approvals.list(otherId)).map((a) => a.id)).not.toContain(r.approval_id);
    await expect(h.approvals.prepare(otherId, r.approval_id)).rejects.toMatchObject({ code: "approval_not_found" });
    await expect(h.approvals.submitSignatures(otherId, r.approval_id, ["00"])).rejects.toMatchObject({ code: "approval_not_found" });
    await expect(h.approvals.reject(otherId, r.approval_id)).rejects.toMatchObject({ code: "approval_not_found" });
    await expect(h.approvals.status(intruder.caller, { approvalId: r.approval_id }, 0)).rejects.toMatchObject({ code: "approval_not_found" });
    await expect(h.approvals.status(intruder.caller, { operationId: r.operation_id }, 0)).rejects.toMatchObject({ code: "operation_not_found" });
    expect(await approvalOf(owner.userId, r.approval_id)).toMatchObject({ status: "pending" });
    expect((await h.approvals.list(owner.userId, { status: "pending" })).map((a) => a.id)).toContain(r.approval_id);
  });

  it("approval_status answers at once with wait 0, and wakes on a change", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    expect(await h.approvals.status(caller, { approvalId: r.approval_id }, 0)).toEqual({
      status: "waiting",
      operation_id: r.operation_id,
      tool: "sign",
      approval_id: r.approval_id,
      approval_status: "pending",
      expires_at: r.expires_at,
    });
    const waiting = h.approvals.status(caller, { approvalId: r.approval_id }, 50);
    await h.approvals.reject(owner.userId, r.approval_id);
    await expect(waiting).resolves.toMatchObject({ status: "rejected" });

    const s = await openCard(h, caller, pay(dest, "1"));
    // No change within the wait: the open state when the time is up.
    await expect(h.approvals.status(caller, { approvalId: s.approval_id }, 0.05)).resolves.toMatchObject({ status: "waiting", approval_status: "pending" });
    await expect(h.approvals.status(caller, {}, 0)).rejects.toMatchObject({ code: "invalid_request" });
    expect(watchedOperationCount()).toBe(0);
    expect((await listApprovals(tc.db, { userId: owner.userId })).length).toBe(2);
  });
});
