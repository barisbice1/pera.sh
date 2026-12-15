import { randomBytes } from "node:crypto";
import { STELLAR_NETWORK, XLM_SAC, type Tool } from "@pera/core";
import { stellarTxUrl } from "@pera/core/explorer";
import { createOperation, getApproval, getOperation, insertPolicy, listApprovals, listChainTxs, listSpendByOperation, recordChainTx } from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import type { JsonValue, RequestFacts } from "@pera/policy";
import { applyAuthEntrySignature, assemble, authEntryPayload, txHashHex, txPreconditions } from "@pera/stellar";
import { call } from "@pera/stellar/testing";
import { Account, Address, Asset, Keypair, Networks, Operation, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { AppContext, StellarGateway } from "../context";
import { TEST_DEMO_CONTRACT_ID, buildTestContext, fakeServices, recordingEvents, type FakeChain, type RecordingEvents, type TestContext, type TestOwner } from "../testing";
import { decimalAmount, inputBase } from "../tools/common";
import { decodeTx, ownerSorobanCall, signAndSubmit, txStep } from "../tools/steps";
import type { AgentCaller, ToolContext, ToolDefinition, ToolRegistry, ToolResult } from "../tools/types";
import { createApprovalsService } from "./approvals";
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
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["unknown"]);
    expect(h.events.ofType("approval.resolved", owner.userId).map((e) => e.payload["status"])).toEqual(["unknown"]);
  });

  it("a failed transaction fails the approval and frees the reservation", async () => {
    const h = harness({ sign: paymentTool() });
    const { owner, caller, dest } = await newOwner();
    const r = await openCard(h, caller, pay(dest, "1"));
    const view = (await h.approvals.prepare(owner.userId, r.approval_id)).approval;
    tc.chain.failNext({ resultCode: "tx_failed", operationCodes: ["op_underfunded"], rejected: false });
    const failed = await h.approvals.submitSignatures(owner.userId, r.approval_id, [owner.sign(view.signingRequests[0]!.hashHex)]);
    expect(failed).toMatchObject({ status: "failed", result: { status: "failed", error: { code: "tx_failed" }, approval_id: r.approval_id } });
    expect((await spendOf(owner.userId, r.operation_id)).map((e) => e.state)).toEqual(["released"]);
    expect(h.events.ofType("approval.resolved", owner.userId).at(-1)!.payload["status"]).toBe("failed");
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

    tc.clock.set(Date.parse(spend[0]!.validUntil!));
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
