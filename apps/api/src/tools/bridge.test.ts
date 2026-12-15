import { randomUUID } from "node:crypto";
import { CCTP, STELLAR_NETWORK, USDC, XLM_SAC } from "@pera/core";
import { getBridgeTransfer, markTransferBurned } from "@pera/db";
import { seedOperation, TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { callOutflows, defaultPolicy, evaluate, type DecodedEffects, type GrantRules, type Policy, type RequestFacts } from "@pera/policy";
import { bySourceAccount, call } from "@pera/stellar/testing";
import { scValToNative, type xdr } from "@stellar/stellar-sdk";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activateTestGrant, buildTestContext, sacApproveEvent, sacTransferEvent, TEST_DEMO_CONTRACT_ID, TEST_DEMO_HOST, type TestContext, type TestOwner } from "../testing";
import { bridgeTool, bridgeTxLanded, type BridgeIntent } from "./bridge";
import type { BuiltStep, StepOutcome, StepSigner, ToolContext } from "./types";

const TMM = CCTP.tokenMessengerMinter;
const EVM = `0x${"ab".repeat(20)}`;
const EVM_BYTES32 = `0x${"0".repeat(24)}${"ab".repeat(20)}`;
const OTHER_EVM = `0x${"cd".repeat(20)}`;
const ZERO32 = `0x${"0".repeat(64)}`;
const REASON = "move test USDC to Base Sepolia";
const LEDGER_MS = 5_000;

let tc: TestContext;

/** USDC allowances the fake SAC granted (approve) and the TMM spends (deposit_for_burn). */
const allowances = new Map<string, { amount: bigint; liveUntil: number }>();

const native = (v: xdr.ScVal | undefined): unknown => (v === undefined ? undefined : scValToNative(v));
const bigOf = (v: xdr.ScVal | undefined): bigint => BigInt(native(v) as bigint);

/**
 * Circle's contracts as the FakeChain sees them: the SAC approve emits its CAP-67 event and records
 * the allowance; deposit_for_burn needs a live allowance, moves the owner's USDC (transfer_from to
 * the TMM, then burned) and is authorized by the owner as transaction source, like the recorded
 * testnet burn af92872d.
 */
function installCctp(t: TestContext): void {
  t.chain.simulateCall(USDC.sac, "approve", (args) => ({
    events: [sacApproveEvent("USDC", native(args[0]) as string, native(args[1]) as string, bigOf(args[2]), native(args[3]) as number)],
    auth: [bySourceAccount(call(USDC.sac, "approve", args))],
  }));
  t.chain.onInvoke(USDC.sac, "approve", (args) => {
    allowances.set(native(args[0]) as string, { amount: bigOf(args[2]), liveUntil: native(args[3]) as number });
  });
  t.chain.simulateCall(TMM, "deposit_for_burn", (args) => {
    const from = native(args[0]) as string;
    const amount = bigOf(args[1]);
    const a = allowances.get(from);
    if (!a || a.amount < amount || a.liveUntil < t.chain.currentLedger().sequence) return { error: "HostError: Error(Contract, #9)" };
    return { events: [sacTransferEvent("USDC", from, TMM, amount)], auth: [bySourceAccount(call(TMM, "deposit_for_burn", args))] };
  });
  t.chain.onInvoke(TMM, "deposit_for_burn", (args) => {
    const from = native(args[0]) as string;
    const amount = bigOf(args[1]);
    const a = allowances.get(from);
    if (!a || a.amount < amount || a.liveUntil < t.chain.currentLedger().sequence) return { fail: "invoke_host_function_trapped" };
    allowances.delete(from);
    return { transfers: [{ token: USDC.sac, from, amount }] };
  });
}

beforeAll(async () => {
  tc = await buildTestContext();
  installCctp(tc);
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => tc?.close());

const basePolicy = (): Policy => defaultPolicy({ demoContractId: TEST_DEMO_CONTRACT_ID, demoResourceHost: TEST_DEMO_HOST });

interface Bridge {
  owner: TestOwner;
  tctx: ToolContext;
}

/** An owner with USDC, a bridge operation row (bridge_transfers needs it) and a registered address. */
async function newBridge(opts: { usdc?: string | null; destination?: string | null; operationId?: string } = {}): Promise<Bridge> {
  const owner = await tc.createOwner(opts.usdc === null ? {} : { usdc: opts.usdc ?? "50000000" });
  const operationId = opts.operationId ?? (await seedOperation(tc.db, { userId: owner.userId, tool: "bridge", request: { amount: "0.5" }, status: "running" })).id;
  const policy: Policy = { ...basePolicy(), bridgeDestination: (opts.destination === undefined ? EVM : opts.destination) as Policy["bridgeDestination"] };
  return { owner, tctx: { app: tc.ctx, owner: owner.wallet, operationId, policy, signal: new AbortController().signal } };
}

const parse = (input: Record<string, unknown>) => bridgeTool.input.parse({ reason: REASON, ...input });

async function resolve(b: Bridge, input: Record<string, unknown> = { amount: "0.5" }): Promise<{ intent: BridgeIntent; facts: RequestFacts }> {
  return bridgeTool.resolve(parse(input), b.tctx);
}

/** Runs approve then burn the way the pipeline does in ask mode: build, owner signs, next step. */
async function runBoth(b: Bridge, input: Record<string, unknown> = { amount: "0.5" }) {
  const { intent, facts } = await resolve(b, input);
  const signer = b.owner.signer();
  const s0 = await bridgeTool.build(intent, 0, [], b.tctx);
  const o0 = await s0.execute(signer);
  tc.clock.advance(LEDGER_MS);
  const s1 = await bridgeTool.build(intent, 1, [o0], b.tctx);
  const o1 = await s1.execute(signer);
  return { intent, facts, signer, s0, o0, s1, o1 };
}

const transfer = (b: Bridge) => getBridgeTransfer(tc.db, b.owner.userId, b.tctx.operationId);
const lastSubmission = () => tc.chain.submissions.at(-1)!;
const usdcOf = (owner: TestOwner) => tc.chain.trustlineOf(owner.wallet.address, "USDC")?.balance ?? null;

function requestEval(b: Bridge, facts: RequestFacts, grant: { rules: GrantRules } | null = null) {
  return evaluate({
    phase: "request",
    tool: "bridge",
    facts,
    owner: b.owner.wallet.address,
    policy: b.tctx.policy,
    grant: grant ? { rules: grant.rules, status: "active", endReason: null } : null,
    chain: null,
    caller: "a".repeat(64),
    usage: {},
    now: tc.clock.now(),
    registry: tc.ctx.registry,
  });
}

describe("bridge input and request facts", () => {
  it("takes a USDC amount, a reason and an optional EVM destination", () => {
    expect(parse({ amount: "1.5" })).toEqual({ reason: REASON, amount: "1.5" });
    expect(parse({ amount: "0.25", destination: ` ${EVM} ` })).toMatchObject({ destination: EVM });
    expect(bridgeTool.input.safeParse({ reason: REASON, amount: "1", destination: "0x1234" }).success).toBe(false);
    expect(bridgeTool.input.safeParse({ reason: REASON, amount: "1", destination: `${EVM}00` }).success).toBe(false);
    expect(bridgeTool.input.safeParse({ reason: REASON, amount: "1.12345678" }).success).toBe(false);
    expect(bridgeTool.input.safeParse({ reason: REASON, amount: "-1" }).success).toBe(false);
    expect(bridgeTool.input.safeParse({ amount: "1" }).success).toBe(false);
    expect(bridgeTool.steps({} as BridgeIntent)).toEqual(["approve", "burn"]);
  });

  it("states the amount in stroops before rounding and the destination in lower case", async () => {
    const b = await newBridge();
    expect(bridgeTool.requestFacts(parse({ amount: "0.1234567" }), b.tctx)).toEqual({ tool: "bridge", amount: "1234567", destination: null });
    expect(bridgeTool.requestFacts(parse({ amount: "2", destination: EVM.toUpperCase().replace("0X", "0x") }), b.tctx)).toEqual({ tool: "bridge", amount: "20000000", destination: EVM });
  });
});

describe("request-phase policy on the bridge facts (plan 7 case 4)", () => {
  it("denies a destination other than the registered one, without and with an active auto grant", async () => {
    const b = await newBridge();
    const facts = bridgeTool.requestFacts(parse({ amount: "0.5", destination: OTHER_EVM }), b.tctx);
    expect(requestEval(b, facts)).toMatchObject({ verdict: "deny", rule: "bridge_destination_mismatch" });

    const { caller } = await tc.createAgent(b.owner.userId);
    const { rules } = await activateTestGrant(tc, b.owner, { autoTools: ["bridge"], agentTokenHashes: [caller.tokenHash], policy: { ...b.tctx.policy, autoTools: ["bridge"] } });
    expect(requestEval(b, facts, { rules })).toMatchObject({ verdict: "deny", rule: "bridge_destination_mismatch" });
  });

  it("denies a bridge when no address is registered", async () => {
    const b = await newBridge({ destination: null });
    expect(requestEval(b, bridgeTool.requestFacts(parse({ amount: "0.5" }), b.tctx))).toMatchObject({ verdict: "deny", rule: "bridge_destination_missing" });
  });

  it("lets the registered destination through in any case, and no destination at all", async () => {
    const b = await newBridge();
    for (const input of [{ amount: "0.5" }, { amount: "0.5", destination: EVM }, { amount: "0.5", destination: EVM.toUpperCase().replace("0X", "0x") }]) {
      expect(requestEval(b, bridgeTool.requestFacts(parse(input), b.tctx))).toEqual({ verdict: "continue" });
    }
  });
});

describe("resolve", () => {
  it("reads Iris fees 27 → 6 and rounds the amount down to 6 decimals", async () => {
    const b = await newBridge();
    const before = tc.iris.calls.length;
    const { intent, facts } = await resolve(b, { amount: "0.1234567", destination: EVM });
    expect(tc.iris.calls.slice(before)).toEqual(["/v2/burn/USDC/fees/27/6"]);
    expect(facts).toEqual({ tool: "bridge", amount: "1234567", destination: EVM });
    expect(intent).toEqual({
      amount: "1234560",
      requested: "1234567",
      dust: "7",
      maxFee: "0",
      minimumFeeBps: 0,
      mintRecipient: EVM_BYTES32,
      destinationDomain: 6,
      minFinality: 2000,
      evmAddress: EVM,
    });
    expect(bridgeTool.cardTitle(intent)).toBe("Bridge 0.123456 USDC to 0xabab…abab on Base Sepolia");
  });

  it("sets max_fee to ceil(amount × bps / 10 000), rounded up to 10 stroops", async () => {
    const b = await newBridge();
    tc.iris.setFees([
      { finalityThreshold: 1000, minimumFee: 1 },
      { finalityThreshold: 2000, minimumFee: 1.3 },
    ]);
    try {
      // 1 234 560 × 1.3 / 10 000 = 160.49… → 161 → 170.
      expect((await resolve(b, { amount: "0.1234567" })).intent).toMatchObject({ amount: "1234560", maxFee: "170", minimumFeeBps: 1.3 });
      // 10 000 000 × 1.3 / 10 000 = 1 300 exactly.
      expect((await resolve(b, { amount: "1" })).intent).toMatchObject({ amount: "10000000", maxFee: "1300" });
    } finally {
      tc.iris.setFees([
        { finalityThreshold: 1000, minimumFee: 0 },
        { finalityThreshold: 2000, minimumFee: 0 },
      ]);
    }
  });

  it("refuses amounts CCTP cannot carry and fees that eat the amount", async () => {
    const b = await newBridge();
    await expect(resolve(b, { amount: "0.0000009" })).rejects.toMatchObject({ code: "bridge_amount_too_small" });
    await expect(resolve(b, { amount: "0" })).rejects.toMatchObject({ code: "bridge_amount_too_small" });
    expect((await resolve(b, { amount: "0.000001" })).intent).toMatchObject({ amount: "10", dust: "0" });
    tc.iris.setFees([{ finalityThreshold: 2000, minimumFee: 5000 }]);
    try {
      await expect(resolve(b, { amount: "0.000001" })).rejects.toMatchObject({ code: "bridge_fee_too_high" });
    } finally {
      tc.iris.setFees([{ finalityThreshold: 2000, minimumFee: 0 }]);
    }
  });

  it("fails loudly when Iris has no fee for standard finality", async () => {
    const b = await newBridge();
    tc.iris.setFees([{ finalityThreshold: 1000, minimumFee: 0 }]);
    try {
      await expect(resolve(b)).rejects.toMatchObject({ code: "iris_fee_missing" });
    } finally {
      tc.iris.setFees([{ finalityThreshold: 2000, minimumFee: 0 }]);
    }
  });

  it("never picks another address: no registration or another destination stops before Iris", async () => {
    const before = tc.iris.calls.length;
    await expect(resolve(await newBridge({ destination: null }))).rejects.toMatchObject({ code: "bridge_destination_missing" });
    await expect(resolve(await newBridge(), { amount: "0.5", destination: OTHER_EVM })).rejects.toMatchObject({ code: "bridge_destination_mismatch" });
    expect(tc.iris.calls.length).toBe(before);
  });
});

describe("approve and burn on the FakeChain", () => {
  it("runs both owner-signed steps, opens and burns the transfer row and returns submitted", async () => {
    const b = await newBridge();
    const usdcBefore = usdcOf(b.owner)!;
    const ledger0 = tc.chain.currentLedger().sequence;
    const now0 = tc.clock.now();
    const { intent, signer, s0, o0, s1, o1 } = await runBoth(b);
    const amount = intent.amount;
    expect(amount).toBe("5000000");

    // Step 0: approve exactly the amount to the TMM, lapsing 120 ledgers out.
    expect(s0.label).toBe("approve");
    expect(s0.staleAt).toBe((Math.floor(now0 / 1000) + 300) * 1000);
    expect(s0.warnings).toEqual([]);
    expect(s0.effects).toMatchObject({ simulated: true, fullyDecoded: true, source: b.owner.wallet.address, network: STELLAR_NETWORK });
    expect(s0.effects.allowances).toEqual([{ asset: USDC.sac, spender: TMM, amount, expirationLedger: ledger0 + 120, source: "sac_event", verifiedSac: true }]);
    expect(s0.effects.outflows).toEqual([]);
    expect(s0.effects.calls.find((c) => c.root)).toMatchObject({ contract: USDC.sac, fn: "approve", args: [b.owner.wallet.address, TMM, amount, ledger0 + 120] });
    expect(s0.summary.map((i) => i.label)).toEqual(["Amount", "Max fee", "Destination", "Network", "Allowance", "Contract", "Valid until"]);
    expect(s0.summary.find((i) => i.label === "Destination")).toEqual({ label: "Destination", value: EVM, href: `https://sepolia.basescan.org/address/${EVM}` });
    expect(s0.summary.find((i) => i.label === "Allowance")?.value).toContain(`lapses at ledger ${ledger0 + 120}`);
    expect(s0.summary.find((i) => i.label === "Network")?.value).toContain("Base Sepolia");

    const approveTx = tc.chain.submissions.at(-2)!.hash;
    expect(o0).toMatchObject({
      status: "succeeded",
      chainTxs: [{ network: STELLAR_NETWORK, hash: approveTx, kind: "approve", status: "succeeded" }],
      result: { hash: approveTx, allowance_expiration_ledger: ledger0 + 120 },
    });
    expect(o0.events).toBeUndefined();

    // Step 1: deposit_for_burn to domain 6 with the registered address as mint recipient.
    expect(s1.label).toBe("burn");
    expect(s1.warnings).toEqual([]);
    expect(s1.effects).toMatchObject({ simulated: true, fullyDecoded: true });
    expect(s1.effects.outflows).toEqual([{ asset: USDC.sac, amount, counterparty: TMM, source: "sac_event", verifiedSac: true }]);
    expect(s1.effects.calls.find((c) => c.root)).toMatchObject({
      contract: TMM,
      fn: "deposit_for_burn",
      args: [b.owner.wallet.address, amount, 6, EVM_BYTES32, USDC.sac, ZERO32, "0", 2000],
    });
    expect(s1.summary.map((i) => i.label)).toEqual(["Amount", "Max fee", "Destination", "Network", "Contract", "Mint", "Valid until"]);

    const burnTx = lastSubmission().hash;
    expect(o1).toMatchObject({
      status: "succeeded",
      chainTxs: [{ network: STELLAR_NETWORK, hash: burnTx, kind: "burn", status: "succeeded" }],
      result: { hash: burnTx, burn_tx: burnTx, amount: "0.5", evm_address: EVM },
      events: [{ type: "bridge.burned", payload: { operationId: b.tctx.operationId, burnTx, amount: "0.5", evmAddress: EVM } }],
    });

    // Two owner signatures over the hashes pera computed, in order; pera's key never signed.
    expect(signer.requests).toEqual([
      { kind: "tx", xdr: expect.any(String), hashHex: approveTx },
      { kind: "tx", xdr: expect.any(String), hashHex: burnTx },
    ]);
    expect(tc.privy.rawSignCount).toBe(0);
    expect(usdcOf(b.owner)).toBe(usdcBefore - 5_000_000n);

    expect(await transfer(b)).toMatchObject({
      status: "burned",
      amount,
      approveTx,
      burnTx,
      mintRecipient: EVM_BYTES32,
      destDomain: 6,
      mintTx: null,
      attempts: 0,
    });

    expect(bridgeTool.finish(intent, [o0, o1], b.tctx)).toEqual({
      status: "submitted",
      result: {
        burn_tx: burnTx,
        amount: "0.5",
        evm_address: EVM,
        mint: "pending",
        iris: `https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=${burnTx}`,
      },
    });
  });

  it("opens the row as approved_only once the approve lands", async () => {
    const b = await newBridge();
    const { intent } = await resolve(b, { amount: "0.3000004" });
    const o0 = await (await bridgeTool.build(intent, 0, [], b.tctx)).execute(b.owner.signer());
    expect(o0.status).toBe("succeeded");
    expect(await transfer(b)).toMatchObject({ status: "approved_only", amount: "3000000", approveTx: lastSubmission().hash, burnTx: null, mintRecipient: null, destDomain: null });
  });

  it("shows the rounded amount and what stays in the wallet on the card", async () => {
    const b = await newBridge();
    const { intent } = await resolve(b, { amount: "0.3000004" });
    const s0 = await bridgeTool.build(intent, 0, [], b.tctx);
    expect(s0.summary[0]).toEqual({ label: "Amount", value: "0.3 USDC (requested 0.3000004 USDC; CCTP carries 6 decimals, so 0.0000004 USDC stays in the wallet)" });
    expect(s0.summary[1]).toEqual({ label: "Max fee", value: "0 USDC (Circle's minimum fee: 0 bps)" });
  });

  it("builds the burn only after the approve succeeded", async () => {
    const b = await newBridge();
    const { intent } = await resolve(b);
    const failed: StepOutcome = { status: "failed", chainTxs: [], result: null, error: { code: "tx_failed", message: "x" } };
    await expect(bridgeTool.build(intent, 1, [], b.tctx)).rejects.toMatchObject({ code: "bridge_approve_missing" });
    await expect(bridgeTool.build(intent, 1, [failed], b.tctx)).rejects.toMatchObject({ code: "bridge_approve_missing" });
    await expect(bridgeTool.build(intent, 2, [], b.tctx)).rejects.toMatchObject({ code: "invalid_step" });
    expect(() => bridgeTool.finish(intent, [], b.tctx)).toThrow(expect.objectContaining({ code: "bridge_burn_missing" }));
  });

  it("builds later steps from the intent and outcomes as stored in the database", async () => {
    const b = await newBridge();
    const { intent } = await resolve(b);
    const o0 = await (await bridgeTool.build(intent, 0, [], b.tctx)).execute(b.owner.signer());
    const stored = JSON.parse(JSON.stringify({ intent, outcomes: [o0] })) as { intent: BridgeIntent; outcomes: StepOutcome[] };
    const o1 = await (await bridgeTool.build(stored.intent, 1, stored.outcomes, b.tctx)).execute(b.owner.signer());
    expect(o1.status).toBe("succeeded");
    expect((await transfer(b))?.status).toBe("burned");
  });

  it("refuses a stored intent that no longer parses or whose recipient does not match its address", async () => {
    const b = await newBridge();
    const { intent } = await resolve(b);
    for (const bad of [null, { ...intent, amount: "1.5" }, { ...intent, destinationDomain: 3 }, { ...intent, mintRecipient: `0x${"0".repeat(24)}${"cd".repeat(20)}` }]) {
      await expect(bridgeTool.build(bad as BridgeIntent, 0, [], b.tctx)).rejects.toMatchObject({ code: "bridge_intent_invalid" });
    }
    expect(() => bridgeTool.cardTitle({ ...intent, evmAddress: "0x12" })).toThrow(expect.objectContaining({ code: "bridge_intent_invalid" }));
  });

  it("counts the bridged USDC once across approve and burn, plus both fees in XLM", async () => {
    const b = await newBridge();
    const { facts, s0, s1 } = await runBoth(b);
    const out = callOutflows({ tool: "bridge", owner: b.owner.wallet.address, facts, steps: [{ effects: s0.effects }, { effects: s1.effects }], registry: tc.ctx.registry });
    const fees = BigInt(s0.effects.declaredFee!) + BigInt(s1.effects.declaredFee!);
    expect(out).toEqual({ [USDC.sac]: 5_000_000n, [XLM_SAC]: fees });
  });
});

describe("effects-phase policy on the built steps", () => {
  it("asks without a grant: nothing in the steps trips a deny rule", async () => {
    const b = await newBridge();
    const { facts, s0, s1 } = await runBoth(b);
    const decision = evaluate({
      phase: "effects",
      tool: "bridge",
      facts,
      steps: [{ effects: s0.effects }, { effects: s1.effects }],
      owner: b.owner.wallet.address,
      policy: b.tctx.policy,
      grant: null,
      chain: null,
      caller: "a".repeat(64),
      usage: {},
      now: tc.clock.now(),
      registry: tc.ctx.registry,
    });
    expect(decision).toMatchObject({ verdict: "ask", rule: "no_grant" });
  });

  it("allows both steps inside an active grant that covers bridge and names the registered address", async () => {
    const b = await newBridge();
    const { caller } = await tc.createAgent(b.owner.userId);
    const policy: Policy = { ...b.tctx.policy, autoTools: ["bridge"] };
    const { rules, rulesHash } = await activateTestGrant(tc, b.owner, { autoTools: ["bridge"], agentTokenHashes: [caller.tokenHash], policy });
    b.tctx.policy = policy;
    const { intent, facts } = await resolve(b);
    const evalSteps = (steps: BuiltStep[]) =>
      evaluate({
        phase: "effects",
        tool: "bridge",
        facts,
        steps: steps.map((s) => ({ effects: s.effects })),
        owner: b.owner.wallet.address,
        policy,
        grant: { rules, status: "active", endReason: null },
        chain: { grantHash: rulesHash, ledger: tc.chain.currentLedger().sequence },
        caller: caller.tokenHash,
        usage: {},
        now: tc.clock.now(),
        registry: tc.ctx.registry,
      });
    const s0 = await bridgeTool.build(intent, 0, [], b.tctx);
    expect(evalSteps([s0])).toMatchObject({ verdict: "allow", rule: "grant_allow" });
    const o0 = await s0.execute(b.owner.signer());
    tc.clock.advance(LEDGER_MS);
    const s1 = await bridgeTool.build(intent, 1, [o0], b.tctx);
    expect(evalSteps([s0, s1])).toMatchObject({ verdict: "allow", rule: "grant_allow" });
  });

  it("denies a burn built for an address that is no longer the registered one", async () => {
    const b = await newBridge();
    const { intent, facts, s0, s1 } = await runBoth(b);
    expect(intent.evmAddress).toBe(EVM);
    const decision = evaluate({
      phase: "effects",
      tool: "bridge",
      facts,
      steps: [{ effects: s0.effects }, { effects: s1.effects }],
      owner: b.owner.wallet.address,
      policy: { ...b.tctx.policy, bridgeDestination: OTHER_EVM as Policy["bridgeDestination"] },
      grant: null,
      chain: null,
      caller: "a".repeat(64),
      usage: {},
      now: tc.clock.now(),
      registry: tc.ctx.registry,
    });
    expect(decision).toMatchObject({ verdict: "deny", rule: "bridge_destination_mismatch" });
  });
});

describe("chain failures and edge cases", () => {
  it("opens no transfer when the approve fails on chain", async () => {
    const b = await newBridge();
    const { intent } = await resolve(b);
    const s0 = await bridgeTool.build(intent, 0, [], b.tctx);
    tc.chain.failNext({ resultCode: "tx_failed", operationCodes: ["invoke_host_function_trapped"] });
    const o0 = await s0.execute(b.owner.signer());
    expect(o0).toMatchObject({ status: "failed", error: { code: "tx_failed" }, chainTxs: [{ kind: "approve", status: "failed" }] });
    expect(await transfer(b)).toBeNull();
  });

  it("keeps the row approved_only and emits nothing when the burn fails or its outcome is unknown", async () => {
    for (const script of ["fail", "timeout"] as const) {
      const b = await newBridge();
      const { intent } = await resolve(b);
      const o0 = await (await bridgeTool.build(intent, 0, [], b.tctx)).execute(b.owner.signer());
      const s1 = await bridgeTool.build(intent, 1, [o0], b.tctx);
      if (script === "fail") tc.chain.failNext({ resultCode: "tx_failed", operationCodes: ["invoke_host_function_trapped"] });
      else tc.chain.timeoutNext({ applied: false });
      const o1 = await s1.execute(b.owner.signer());
      expect(o1.status).toBe(script === "fail" ? "failed" : "unknown");
      expect(o1.events).toBeUndefined();
      expect(o1.chainTxs).toEqual([{ network: STELLAR_NETWORK, hash: lastSubmission().hash, kind: "burn", status: script === "fail" ? "failed" : "unknown" }]);
      expect(await transfer(b)).toMatchObject({ status: "approved_only", burnTx: null });
    }
  });

  it("does not ask for a signature once the allowance lapsed", async () => {
    const b = await newBridge();
    const { intent } = await resolve(b);
    const o0 = await (await bridgeTool.build(intent, 0, [], b.tctx)).execute(b.owner.signer());
    const expiry = (o0.result as { allowance_expiration_ledger: number }).allowance_expiration_ledger;
    tc.clock.advance(122 * LEDGER_MS);
    expect(tc.chain.currentLedger().sequence).toBeGreaterThan(expiry);
    const s1 = await bridgeTool.build(intent, 1, [o0], b.tctx);
    expect(s1.effects.simulated).toBe(false);
    expect(s1.warnings).toEqual([
      "The burn cannot be signed: the simulation failed: HostError: Error(Contract, #9).",
      `The USDC allowance from the approve lapsed at ledger ${expiry}: this bridge has to start again.`,
    ]);
    const submissions = tc.chain.submissions.length;
    const signer = b.owner.signer();
    expect(await s1.execute(signer)).toEqual({
      status: "failed",
      chainTxs: [],
      result: null,
      error: { code: "simulation_failed", message: "The burn cannot be signed: the simulation failed: HostError: Error(Contract, #9)." },
    });
    expect(signer.requests).toEqual([]);
    expect(tc.chain.submissions.length).toBe(submissions);
    expect((await transfer(b))?.status).toBe("approved_only");
  });

  it("does not ask for a signature when the approve simulation fails", async () => {
    const b = await newBridge();
    const { intent } = await resolve(b);
    const off = tc.chain.simulateCall(USDC.sac, "approve", { error: "HostError: Error(Storage, MissingValue)" });
    try {
      const s0 = await bridgeTool.build(intent, 0, [], b.tctx);
      expect(s0.warnings).toEqual(["The approve cannot be signed: the simulation failed: HostError: Error(Storage, MissingValue)."]);
      const signer = b.owner.signer();
      expect(await s0.execute(signer)).toMatchObject({ status: "failed", chainTxs: [], error: { code: "simulation_failed" } });
      expect(signer.requests).toEqual([]);
    } finally {
      off();
    }
    expect(await transfer(b)).toBeNull();
  });

  it("warns on the card when the wallet cannot cover the burn", async () => {
    const poor = await newBridge({ usdc: "1000000" });
    const s0 = await bridgeTool.build((await resolve(poor)).intent, 0, [], poor.tctx);
    expect(s0.warnings).toEqual(["The wallet holds 0.1 USDC; this bridge burns 0.5 USDC."]);
    const noLine = await newBridge({ usdc: null });
    const s0b = await bridgeTool.build((await resolve(noLine)).intent, 0, [], noLine.tctx);
    expect(s0b.warnings).toEqual(["The wallet has no USDC trustline: the burn would fail."]);
  });

  it("keeps the first row when the approve of the same operation runs again", async () => {
    const b = await newBridge();
    const { intent } = await resolve(b);
    const first = await (await bridgeTool.build(intent, 0, [], b.tctx)).execute(b.owner.signer());
    const again = await (await bridgeTool.build(intent, 0, [], b.tctx)).execute(b.owner.signer());
    expect(again.status).toBe("succeeded");
    expect((await transfer(b))?.approveTx).toBe(first.chainTxs[0]!.hash);
  });

  it("fails the approve step without a burn when the transfer row cannot be written", async () => {
    // No operations row: the bridge_transfers foreign key refuses the insert.
    const b = await newBridge({ operationId: randomUUID() });
    const { intent } = await resolve(b);
    const o0 = await (await bridgeTool.build(intent, 0, [], b.tctx)).execute(b.owner.signer());
    expect(o0).toMatchObject({
      status: "failed",
      chainTxs: [{ kind: "approve", status: "succeeded" }],
      error: { code: "bridge_record_failed" },
      result: { allowance_expiration_ledger: expect.any(Number) },
    });
    expect(o0.error?.message).toMatch(/nothing was burned/);
  });

  it("reports a landed burn as succeeded even when its row was already moved on, and logs it", async () => {
    const lines: string[] = [];
    const log = pino({ level: "error" }, { write: (l: string) => void lines.push(l) });
    const b = await newBridge();
    b.tctx = { ...b.tctx, app: { ...tc.ctx, log } };
    const { intent } = await resolve(b);
    const o0 = await (await bridgeTool.build(intent, 0, [], b.tctx)).execute(b.owner.signer());
    const s1 = await bridgeTool.build(intent, 1, [o0], b.tctx);
    // Something else burned the row first (a stale duplicate of this step).
    await markTransferBurned(tc.db, { userId: b.owner.userId, operationId: b.tctx.operationId, burnTx: "f".repeat(64), mintRecipient: EVM_BYTES32, destDomain: 6 });
    const o1 = await s1.execute(b.owner.signer());
    expect(o1.status).toBe("succeeded");
    expect(o1.events?.[0]?.type).toBe("bridge.burned");
    expect((await transfer(b))?.burnTx).toBe("f".repeat(64));
    expect(lines.join("\n")).toContain("the relayer will not mint it");
  });

  it("treats a row already burned with this very burn as recorded", async () => {
    const lines: string[] = [];
    const log = pino({ level: "error" }, { write: (l: string) => void lines.push(l) });
    const b = await newBridge();
    b.tctx = { ...b.tctx, app: { ...tc.ctx, log } };
    const { intent } = await resolve(b);
    const o0 = await (await bridgeTool.build(intent, 0, [], b.tctx)).execute(b.owner.signer());
    const s1 = await bridgeTool.build(intent, 1, [o0], b.tctx);
    // An earlier run of this step recorded the same burn hash before this one submits it.
    const inner = b.owner.signer();
    const signer: StepSigner = {
      mode: "ask",
      async sign(request) {
        await markTransferBurned(tc.db, { userId: b.owner.userId, operationId: b.tctx.operationId, burnTx: request.hashHex, mintRecipient: EVM_BYTES32, destDomain: 6 });
        return inner.sign(request);
      },
    };
    const o1 = await s1.execute(signer);
    expect(o1.status).toBe("succeeded");
    expect((await transfer(b))?.burnTx).toBe(lastSubmission().hash);
    expect(lines).toEqual([]);
  });
});

describe("bridgeTxLanded: a step that ended unknown and landed later", () => {
  function errorLog() {
    const lines: string[] = [];
    return { lines, log: pino({ level: "error" }, { write: (l: string) => void lines.push(l) }) };
  }

  it("marks a late burn burned with the intent's recipient, so the relayer mints it, and emits bridge.burned once", async () => {
    const b = await newBridge();
    const { intent } = await resolve(b);
    const o0 = await (await bridgeTool.build(intent, 0, [], b.tctx)).execute(b.owner.signer());
    const s1 = await bridgeTool.build(intent, 1, [o0], b.tctx);
    // The burn reaches the ledger, but the submit times out: the step ends unknown and the row stays approved_only.
    tc.chain.timeoutNext({ applied: true });
    const o1 = await s1.execute(b.owner.signer());
    expect(o1.status).toBe("unknown");
    expect(await transfer(b)).toMatchObject({ status: "approved_only", burnTx: null });
    const hash = o1.chainTxs[0]!.hash;
    expect(hash).toBe(lastSubmission().hash);

    const { lines, log } = errorLog();
    const app = { ...tc.ctx, log };
    const landed = { userId: b.owner.userId, operationId: b.tctx.operationId, intent: JSON.parse(JSON.stringify(intent)) as unknown, kind: "burn", hash: hash.toUpperCase() };
    expect(await bridgeTxLanded(app, landed)).toEqual([
      { type: "bridge.burned", payload: { operationId: b.tctx.operationId, burnTx: hash, amount: "0.5", evmAddress: EVM } },
    ]);
    expect(await transfer(b)).toMatchObject({ status: "burned", burnTx: hash, mintRecipient: EVM_BYTES32, destDomain: 6 });
    // Again: nothing changes and nothing is emitted twice.
    expect(await bridgeTxLanded(app, landed)).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("opens the approved_only row for a late approve, once", async () => {
    const b = await newBridge();
    const { intent } = await resolve(b);
    const s0 = await bridgeTool.build(intent, 0, [], b.tctx);
    tc.chain.timeoutNext({ applied: true });
    const o0 = await s0.execute(b.owner.signer());
    expect(o0.status).toBe("unknown");
    expect(await transfer(b)).toBeNull();

    const { lines, log } = errorLog();
    const landed = { userId: b.owner.userId, operationId: b.tctx.operationId, intent, kind: "approve", hash: o0.chainTxs[0]!.hash };
    expect(await bridgeTxLanded({ ...tc.ctx, log }, landed)).toEqual([]);
    expect(await transfer(b)).toMatchObject({ status: "approved_only", approveTx: o0.chainTxs[0]!.hash, amount: intent.amount });
    // The burn then goes through as usual, and the approve resolving again later changes nothing.
    tc.clock.advance(LEDGER_MS);
    const o1 = await (await bridgeTool.build(intent, 1, [{ ...o0, status: "succeeded" }], b.tctx)).execute(b.owner.signer());
    expect(o1.status).toBe("succeeded");
    expect(await bridgeTxLanded({ ...tc.ctx, log }, landed)).toEqual([]);
    expect(await transfer(b)).toMatchObject({ status: "burned", approveTx: o0.chainTxs[0]!.hash });
    expect(lines).toEqual([]);
  });

  it("logs and emits nothing when the burn has no approved_only row to move, or belongs to another user", async () => {
    const b = await newBridge();
    const { intent } = await resolve(b);
    const { lines, log } = errorLog();
    const app = { ...tc.ctx, log };
    const burn = { userId: b.owner.userId, operationId: b.tctx.operationId, intent, kind: "burn", hash: "e".repeat(64) };
    expect(await bridgeTxLanded(app, burn)).toEqual([]);
    expect(lines.join("\n")).toContain("the relayer will not mint it");

    await (await bridgeTool.build(intent, 0, [], b.tctx)).execute(b.owner.signer());
    const stranger = await tc.createOwner({});
    lines.length = 0;
    expect(await bridgeTxLanded(app, { ...burn, userId: stranger.userId })).toEqual([]);
    expect(await bridgeTxLanded(app, { ...burn, userId: stranger.userId, kind: "approve" })).toEqual([]);
    expect(lines).toHaveLength(2);
    expect(await transfer(b)).toMatchObject({ status: "approved_only", burnTx: null });
  });

  it("ignores other kinds and refuses an invalid intent or hash", async () => {
    const b = await newBridge();
    const { intent } = await resolve(b);
    const base = { userId: b.owner.userId, operationId: b.tctx.operationId, intent, hash: "a".repeat(64) };
    expect(await bridgeTxLanded(tc.ctx, { ...base, kind: "mint" })).toEqual([]);
    expect(await bridgeTxLanded(tc.ctx, { ...base, kind: "payment", intent: null })).toEqual([]);
    await expect(bridgeTxLanded(tc.ctx, { ...base, kind: "burn", intent: { ...intent, evmAddress: OTHER_EVM } })).rejects.toMatchObject({ code: "bridge_intent_invalid" });
    await expect(bridgeTxLanded(tc.ctx, { ...base, kind: "burn", hash: "0x1234" })).rejects.toMatchObject({ code: "bridge_tx_hash_invalid" });
    expect(await transfer(b)).toBeNull();
  });
});

describe("decoded effects are JSON-safe", () => {
  it("stores both steps' effects as JSON without loss", async () => {
    const b = await newBridge();
    const { s0, s1 } = await runBoth(b);
    for (const e of [s0.effects, s1.effects]) expect(JSON.parse(JSON.stringify(e)) as DecodedEffects).toEqual(e);
  });
});
