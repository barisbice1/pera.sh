import { BASE_SEPOLIA_CAIP2, PeraError, STELLAR_NETWORK, XLM_SAC } from "@pera/core";
import { baseTxUrl, stellarTxUrl } from "@pera/core/explorer";
import {
  createOperation,
  getOperation,
  insertPolicy,
  listChainTxs,
  listSpendByOperation,
  recordChainTx,
  reserveSpend,
  updateOperation,
  withSpendLock,
  type Db,
  type Operation,
  type SpendEntry,
} from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import type { DecodedEffects, JsonValue, RequestFacts } from "@pera/policy";
import { attachSignature, sep53HashHex, txHashHex } from "@pera/stellar";
import { Account, Asset, Keypair, Networks, Operation as StellarOp, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildTestContext, recordingEvents, type RecordingEvents, type TestContext, type TestOwner } from "../testing";
import { inputBase } from "../tools/common";
import { decodeTx, submitOutcome, txStep } from "../tools/steps";
import type { BuiltStep, StepOutcome, StepSigner, ToolContext, ToolDefinition, ToolResult } from "../tools/types";
import { deploymentDefaultPolicy } from "./loaders";
import {
  STILL_RUNNING_MESSAGE,
  UNKNOWN_MESSAGE,
  closedResult,
  decidedResult,
  deniedResult,
  effectsValidUntilMs,
  emitSafe,
  evaluateAndReserve,
  explorerOf,
  failedResult,
  finishOperation,
  holdFor,
  notifyOperation,
  patchOperation,
  pendingResult,
  publicError,
  readState,
  releaseReserved,
  runStep,
  stepEffects,
  toolContextFor,
  txHashesOf,
  unknownResult,
  usageWithout,
  watchOperation,
  watchedOperationCount,
  type ToolDef,
} from "./pipeline";
import type { EventsService, OperationState } from "./types";

let tc: TestContext;
/** A funded payee, so a payment step can land. */
const PAYEE = Keypair.random().publicKey();

beforeAll(async () => {
  tc = await buildTestContext();
  tc.chain.fund(PAYEE);
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => tc?.close());

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const BASE_HASH = `0x${"c".repeat(64)}`;

const succeeded = (hash: string, network: "stellar:testnet" | "eip155:84532" = STELLAR_NETWORK): StepOutcome => ({
  status: "succeeded",
  chainTxs: [{ network, hash, kind: "payment", status: "succeeded" }],
  result: { hash },
});

/** Resolves when `p` settles within `ms`, else "pending". */
const settledWithin = async (p: Promise<unknown>, ms: number): Promise<"settled" | "pending"> =>
  Promise.race([p.then(() => "settled" as const), new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), ms))]);

// ---------------------------------------------------------------------------
// Notifier and hold
// ---------------------------------------------------------------------------

describe("notifier", () => {
  it("wakes every watcher of the operation once, and only changes after the watch started", async () => {
    const a = watchOperation("op-n1");
    const b = watchOperation("op-n1");
    const other = watchOperation("op-n2");
    expect(watchedOperationCount()).toBe(2);
    notifyOperation("op-n1");
    await expect(settledWithin(a.changed, 50)).resolves.toBe("settled");
    await expect(settledWithin(b.changed, 50)).resolves.toBe("settled");
    await expect(settledWithin(other.changed, 20)).resolves.toBe("pending");
    // A watch started after the change waits for the next one.
    const late = watchOperation("op-n1");
    await expect(settledWithin(late.changed, 20)).resolves.toBe("pending");
    late.cancel();
    other.cancel();
    expect(watchedOperationCount()).toBe(0);
    // Nobody listening: nothing happens.
    notifyOperation("op-n3");
    expect(watchedOperationCount()).toBe(0);
  });

  it("cancel stops a watcher without touching the others", async () => {
    const a = watchOperation("op-n4");
    const b = watchOperation("op-n4");
    a.cancel();
    notifyOperation("op-n4");
    await expect(settledWithin(b.changed, 50)).resolves.toBe("settled");
    await expect(settledWithin(a.changed, 20)).resolves.toBe("pending");
    a.cancel();
    expect(watchedOperationCount()).toBe(0);
  });

  it("holdFor resolves after the time, at once for 0, and never once cancelled", async () => {
    await expect(settledWithin(holdFor(0).done, 5)).resolves.toBe("settled");
    await expect(settledWithin(holdFor(-1).done, 5)).resolves.toBe("settled");
    await expect(settledWithin(holdFor(5).done, 200)).resolves.toBe("settled");
    const cancelled = holdFor(10);
    cancelled.cancel();
    await expect(settledWithin(cancelled.done, 60)).resolves.toBe("pending");
    // Cancelling a finished or zero hold is harmless.
    holdFor(0).cancel();
  });
});

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

describe("results", () => {
  const op = { id: "op-1", tool: "sign" as const };

  it("lists each transaction once, in order, with its explorer link", () => {
    const outcomes = [succeeded(HASH_A), succeeded(HASH_B), succeeded(HASH_A), succeeded(BASE_HASH, BASE_SEPOLIA_CAIP2)];
    expect(txHashesOf(outcomes)).toEqual([HASH_A, HASH_B, BASE_HASH]);
    expect(explorerOf(outcomes)).toEqual([stellarTxUrl(HASH_A), stellarTxUrl(HASH_B), baseTxUrl(BASE_HASH)]);
    expect(txHashesOf([])).toEqual([]);
  });

  it("builds every result shape", () => {
    expect(deniedResult(op, { rule: "cap.daily", reason: "Over." })).toEqual({ status: "denied", operation_id: "op-1", tool: "sign", rule: "cap.daily", reason: "Over." });
    expect(failedResult(op, { code: "tx_failed", message: "No." }, [succeeded(HASH_A)])).toEqual({
      status: "failed",
      operation_id: "op-1",
      tool: "sign",
      error: { code: "tx_failed", message: "No." },
      tx_hashes: [HASH_A],
    });
    expect(failedResult(op, { code: "x", message: "y" }, [], "ap-1")).toMatchObject({ approval_id: "ap-1" });
    expect(failedResult(op, { code: "x", message: "y" }, [], null)).not.toHaveProperty("approval_id");
    expect(unknownResult(op, [succeeded(HASH_B)])).toEqual({ status: "unknown", operation_id: "op-1", tool: "sign", message: UNKNOWN_MESSAGE, tx_hashes: [HASH_B] });
    expect(unknownResult(op, [], "ap-2", STILL_RUNNING_MESSAGE)).toMatchObject({ message: STILL_RUNNING_MESSAGE, approval_id: "ap-2" });
    expect(closedResult(op, "expired", "ap-3")).toEqual({ status: "expired", operation_id: "op-1", tool: "sign", approval_id: "ap-3" });
    expect(pendingResult(tc.ctx, op, { id: "ap 4", expiresAt: "2026-12-14T12:30:00.000Z" }, { rule: "no_grant", reason: "Ask." })).toEqual({
      status: "pending_approval",
      operation_id: "op-1",
      tool: "sign",
      approval_id: "ap 4",
      approve_url: `${tc.ctx.env.DASHBOARD_URL}/approvals/ap%204`,
      expires_at: "2026-12-14T12:30:00.000Z",
      rule: "no_grant",
      reason: "Ask.",
    });
  });

  it("decidedResult accepts only stored decisions", () => {
    for (const status of ["succeeded", "submitted", "failed", "unknown", "denied", "rejected", "expired"]) {
      expect(decidedResult({ status, operation_id: "op-1" })).toEqual({ status, operation_id: "op-1" });
    }
    expect(decidedResult({ status: "pending_approval", operation_id: "op-1" })).toBeNull();
    expect(decidedResult({ status: "waiting", operation_id: "op-1" })).toBeNull();
    expect(decidedResult({ status: "succeeded" })).toBeNull();
    expect(decidedResult(null)).toBeNull();
    expect(decidedResult("succeeded")).toBeNull();
    expect(decidedResult(undefined)).toBeNull();
  });

  it("publicError keeps PeraError codes and hides everything else", () => {
    expect(publicError(new PeraError("quote_failed", "No route."))).toEqual({ code: "quote_failed", message: "No route." });
    const hidden = publicError(new Error("ECONNREFUSED postgres://u:secret@host"));
    expect(hidden.code).toBe("internal_error");
    expect(hidden.message).not.toContain("secret");
    expect(publicError("boom").code).toBe("internal_error");
  });

  it("effectsValidUntilMs reads a transaction's maxTime", () => {
    const tx = (maxTime: number) => ({ kind: "transaction", timeBounds: { minTime: 0, maxTime } }) as unknown as DecodedEffects;
    expect(effectsValidUntilMs(tx(1_800_000_000))).toBe(1_800_000_000_000);
    expect(effectsValidUntilMs(tx(0))).toBeNull();
    expect(effectsValidUntilMs({ kind: "transaction", timeBounds: null } as unknown as DecodedEffects)).toBeNull();
    expect(effectsValidUntilMs({ kind: "auth_entry" } as unknown as DecodedEffects)).toBeNull();
    expect(effectsValidUntilMs(undefined)).toBeNull();
  });

  it("readState reads older or missing shapes as empty", () => {
    expect(readState({ effects: null })).toEqual({ intent: null, steps: [], outcomes: [] });
    expect(readState({ effects: { intent: { a: 1 }, steps: "nope", outcomes: [succeeded(HASH_A)] } as never })).toEqual({
      intent: { a: 1 },
      steps: [],
      outcomes: [succeeded(HASH_A)],
    });
  });

  it("emitSafe never turns a failed emit into an error", async () => {
    const broken: EventsService = {
      emit: async () => {
        throw new Error("stream closed");
      },
    } as unknown as EventsService;
    await expect(emitSafe(tc.ctx, broken, "user-1", "approval.requested", { approvalId: "a" })).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Spend
// ---------------------------------------------------------------------------

const entry = (over: Partial<SpendEntry>): SpendEntry => ({
  id: "e",
  userId: "u",
  operationId: "op",
  asset: XLM_SAC,
  amount: "100",
  state: "reserved",
  validUntil: null,
  createdAt: new Date(tc.clock.now()).toISOString(),
  updatedAt: new Date(tc.clock.now()).toISOString(),
  ...over,
});

describe("usageWithout", () => {
  it("takes the operation's own counted entries out of the rolling usage", () => {
    const now = tc.clock.now();
    const usage = { [XLM_SAC]: "1000", USDC: "50" };
    const own = [
      entry({ amount: "300" }),
      entry({ amount: "200", state: "settled" }),
      entry({ amount: "100", state: "unknown" }),
      entry({ amount: "999", state: "released" }),
      // Outside the 24 h window: not in usage either.
      entry({ amount: "999", createdAt: new Date(now - 25 * 60 * 60 * 1000).toISOString() }),
      entry({ asset: "USDC", amount: "50" }),
    ];
    expect(usageWithout(usage, own, now)).toEqual({ [XLM_SAC]: "400" });
    expect(usage).toEqual({ [XLM_SAC]: "1000", USDC: "50" });
    expect(usageWithout({}, [entry({ amount: "5" })], now)).toEqual({});
    expect(usageWithout({ [XLM_SAC]: "7" }, [], now)).toEqual({ [XLM_SAC]: "7" });
  });
});

interface Fixture {
  owner: TestOwner;
  op: Operation;
  tctx: ToolContext;
  events: RecordingEvents;
}

async function fixture(): Promise<Fixture> {
  const owner = await tc.createOwner();
  const { operation: op } = await createOperation(tc.db, { userId: owner.userId, tool: "sign", request: {}, reason: "test", now: new Date(tc.clock.now()) });
  return { owner, op, tctx: await toolContextFor(tc.ctx, op), events: recordingEvents({ clock: tc.clock }) };
}

function payment(owner: string, sequence: string, amount: string, maxTime: number): string {
  return new TransactionBuilder(new Account(owner, sequence), { fee: "100", networkPassphrase: Networks.TESTNET, timebounds: { minTime: 0, maxTime } })
    .addOperation(StellarOp.payment({ destination: PAYEE, asset: Asset.native(), amount }))
    .build()
    .toXDR();
}

const spendOf = async (f: Fixture) => (await listSpendByOperation(tc.db, f.owner.userId, f.op.id)).map((e) => ({ amount: e.amount, state: e.state, validUntil: e.validUntil }));

async function reserve(f: Fixture, amount: bigint): Promise<void> {
  await withSpendLock(tc.db, { userId: f.owner.userId, now: new Date(tc.clock.now()) }, (tx) =>
    reserveSpend(tx, { userId: f.owner.userId, operationId: f.op.id, rows: [{ asset: XLM_SAC, amount }], now: new Date(tc.clock.now()) }),
  );
}

describe("evaluateAndReserve", () => {
  function check(f: Fixture, amounts: string[], reserveOn: ("ask" | "allow")[] = ["ask", "allow"]) {
    const steps = amounts.map((a) => stepEffects(decodeTx(f.tctx, payment(f.owner.wallet.address, "1", a, 0))));
    const facts: RequestFacts = { tool: "sign", kind: "transaction", effects: steps[0]!.effects };
    return evaluateAndReserve(tc.ctx, { userId: f.owner.userId, operationId: f.op.id, owner: f.owner.wallet.address, tool: "sign", facts, steps, caller: "", grant: null, chain: null, reserveOn });
  }

  it("reserves the call's outflows once, then only what the operation does not hold yet", async () => {
    const f = await fixture();
    expect(await check(f, ["1"])).toMatchObject({ verdict: "ask", rule: "no_grant" });
    expect(await spendOf(f)).toEqual([{ amount: "10000100", state: "reserved", validUntil: null }]);
    await check(f, ["1"]);
    expect(await spendOf(f)).toHaveLength(1);
    await check(f, ["1", "2"]);
    // Same timestamp: the ledger's order between the two rows is not defined.
    expect((await spendOf(f)).map((e) => e.amount).sort()).toEqual(["10000100", "20000100"]);
  });

  it("reserves nothing for a verdict outside reserveOn", async () => {
    const f = await fixture();
    expect((await check(f, ["1"], ["allow"])).verdict).toBe("ask");
    expect(await spendOf(f)).toEqual([]);
  });

  it("counts other operations against the daily cap, but not the operation's own reservation", async () => {
    const f = await fixture();
    const policy = deploymentDefaultPolicy(tc.ctx);
    await insertPolicy(tc.db, { userId: f.owner.userId, rules: { ...policy, daily: { ...policy.daily, [XLM_SAC]: "150000000" } }, now: new Date(tc.clock.now()) });
    expect((await check(f, ["8"])).verdict).toBe("ask");
    // The same 8 XLM again (prepare after a refresh): its own reservation is not counted twice.
    expect((await check(f, ["8"])).verdict).toBe("ask");
    expect(await spendOf(f)).toHaveLength(1);

    const { operation: second } = await createOperation(tc.db, { userId: f.owner.userId, tool: "sign", request: {}, reason: "test", now: new Date(tc.clock.now()) });
    const other: Fixture = { ...f, op: second };
    expect(await check(other, ["8"])).toMatchObject({ verdict: "deny", rule: "cap.daily" });
    expect(await spendOf(other)).toEqual([]);

    await releaseReserved(tc.ctx, f.op);
    expect((await spendOf(f)).map((e) => e.state)).toEqual(["released"]);
    expect((await check(other, ["8"])).verdict).toBe("ask");
  });
});

// ---------------------------------------------------------------------------
// The step runner
// ---------------------------------------------------------------------------

/** A payment step from the owner whose execute() is replaced by `run` (given the envelope and its hash). */
async function step(f: Fixture, run: (signer: StepSigner, xdr: string, hash: string) => Promise<StepOutcome>, staleAt?: number | null): Promise<BuiltStep & { hash: string }> {
  const sequence = await tc.chain.accountSequence(f.owner.wallet.address);
  const maxTime = Math.floor(tc.clock.now() / 1000) + 120;
  const xdr = payment(f.owner.wallet.address, sequence, "1", maxTime);
  const hash = txHashHex(xdr);
  return {
    hash,
    label: "payment",
    effects: decodeTx(f.tctx, xdr),
    staleAt: staleAt === undefined ? maxTime * 1000 : staleAt,
    summary: [],
    warnings: [],
    execute: (signer) => run(signer, xdr, hash),
  };
}

const freshState = (): OperationState => ({ intent: { paid: "1" }, steps: [], outcomes: [] });
const chainTxsOf = async (f: Fixture) => (await listChainTxs(tc.db, f.owner.userId, f.op.id)).map((t) => ({ hash: t.hash, status: t.status, kind: t.kind }));
const storedState = async (f: Fixture) => readState((await getOperation(tc.db, f.owner.userId, f.op.id))!);
/** The step's transaction maxTime, as an ISO string. */
const maxTimeOf = (built: BuiltStep): string => new Date(effectsValidUntilMs(built.effects)!).toISOString();
/** Signs the step's envelope with `signer`, submits it to the FakeChain and maps the answer. */
const submitted = async (f: Fixture, signer: StepSigner, xdr: string, hash: string): Promise<StepOutcome> =>
  submitOutcome(await tc.chain.submit(attachSignature(xdr, f.owner.wallet.address, await signer.sign({ kind: "tx", xdr, hashHex: hash }))), "payment");

/** tc.db, except that the first query `matches` accepts fails (a lost connection, a value the column refuses). */
function failingOnce(db: Db, matches: (sql: string, params: readonly unknown[]) => boolean): Db {
  let armed = true;
  return {
    kind: db.kind,
    inTransaction: false,
    async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      if (armed && matches(sql, params)) {
        armed = false;
        throw new Error("outcome write failed");
      }
      return db.query<T>(sql, params);
    },
    exec: (sql) => db.exec(sql),
    transaction: (fn) => db.transaction(fn),
    close: async () => {},
  };
}

/** The OperationState write that carries a step's outcome. */
const outcomeSave = (sql: string, params: readonly unknown[]): boolean =>
  sql.startsWith("update operations") && params.some((p) => typeof p === "string" && p.includes('"outcomes":[{'));

describe("runStep", () => {
  it("saves the step first, records the transaction before the tool sees its signature, then the outcome", async () => {
    const f = await fixture();
    await reserve(f, 10_000_100n);
    const state = freshState();
    // A stale outcome at this index (an earlier try that hit tx_bad_seq) must not survive.
    state.outcomes = [{ status: "failed", chainTxs: [], result: null, badSequence: true }];
    const seen: { atStart?: OperationState; afterSign?: unknown } = {};
    const built = await step(f, async (signer, xdr, hash) => {
      seen.atStart = await storedState(f);
      const signature = await signer.sign({ kind: "tx", xdr, hashHex: hash });
      seen.afterSign = await chainTxsOf(f);
      const outcome = submitOutcome(await tc.chain.submit(attachSignature(xdr, f.owner.wallet.address, signature)), "payment");
      return { ...outcome, events: [{ type: "wallet.funded", payload: { hash } }] };
    });
    const watch = watchOperation(f.op.id);
    const outcome = await runStep({ ctx: tc.ctx, events: f.events, op: f.op, index: 0, built, signer: f.owner.signer(), state });

    expect(seen.atStart).toEqual({ intent: { paid: "1" }, steps: [built.effects], outcomes: [] });
    expect(seen.afterSign).toEqual([{ hash: built.hash, status: "pending", kind: "payment" }]);
    expect(outcome.status).toBe("succeeded");
    expect(await chainTxsOf(f)).toEqual([{ hash: built.hash, status: "succeeded", kind: "payment" }]);
    expect(await spendOf(f)).toEqual([{ amount: "10000100", state: "settled", validUntil: null }]);
    expect(await storedState(f)).toEqual({ intent: { paid: "1" }, steps: [built.effects], outcomes: [JSON.parse(JSON.stringify(outcome))] });
    expect(state.outcomes).toEqual([outcome]);
    expect(f.events.ofType("wallet.funded", f.owner.userId).map((e) => e.payload)).toEqual([{ hash: built.hash }]);
    await expect(settledWithin(watch.changed, 50)).resolves.toBe("settled");
  });

  it("drops later slots when an earlier step runs again", async () => {
    const f = await fixture();
    const state: OperationState = { intent: null, steps: [], outcomes: [succeeded(HASH_A), succeeded(HASH_B)] };
    const built = await step(f, async () => ({ status: "failed", chainTxs: [], result: null, error: { code: "x", message: "y" } }));
    state.steps = [built.effects, built.effects];
    await runStep({ ctx: tc.ctx, events: f.events, op: f.op, index: 1, built, signer: f.owner.signer(), state });
    expect(state.outcomes.map((o) => o.status)).toEqual(["succeeded", "failed"]);
    expect(state.steps).toHaveLength(2);
  });

  it("failed releases the reservation; tx_bad_seq keeps it for the retry", async () => {
    const f = await fixture();
    await reserve(f, 10_000_100n);
    const badSeq = await step(f, async () => ({ status: "failed", chainTxs: [], result: null, error: { code: "tx_bad_seq", message: "Bad sequence." }, badSequence: true }));
    await runStep({ ctx: tc.ctx, events: f.events, op: f.op, index: 0, built: badSeq, signer: f.owner.signer(), state: freshState() });
    expect((await spendOf(f)).map((e) => e.state)).toEqual(["reserved"]);

    const failed = await step(f, async () => ({ status: "failed", chainTxs: [], result: null, error: { code: "tx_failed", message: "Failed." } }));
    await runStep({ ctx: tc.ctx, events: f.events, op: f.op, index: 0, built: failed, signer: f.owner.signer(), state: freshState() });
    expect((await spendOf(f)).map((e) => e.state)).toEqual(["released"]);
  });

  it("a transaction applied on chain that failed keeps the fee it was charged settled; a refused one frees everything", async () => {
    const f = await fixture();
    await reserve(f, 10_000_100n);
    const ownerBefore = tc.chain.xlmOf(f.owner.wallet.address)!;
    tc.chain.failNext({ resultCode: "tx_failed", operationCodes: ["op_underfunded"], rejected: false });
    const applied = await step(f, (signer, xdr, hash) => submitted(f, signer, xdr, hash));
    expect(await runStep({ ctx: tc.ctx, events: f.events, op: f.op, index: 0, built: applied, signer: f.owner.signer(), state: freshState() })).toMatchObject({
      status: "failed",
      result: { rejected: false },
    });
    // The network took the 100-stroop fee (plan 5.2: an XLM outflow) and nothing else.
    expect(tc.chain.xlmOf(f.owner.wallet.address)).toBe(ownerBefore - 100n);
    expect((await spendOf(f)).map((e) => [e.amount, e.state]).sort()).toEqual([
      ["100", "settled"],
      ["10000000", "released"],
    ]);

    const g = await fixture();
    await reserve(g, 10_000_100n);
    tc.chain.failNext({ resultCode: "tx_insufficient_fee" });
    const refused = await step(g, (signer, xdr, hash) => submitted(g, signer, xdr, hash));
    expect(await runStep({ ctx: tc.ctx, events: g.events, op: g.op, index: 0, built: refused, signer: g.owner.signer(), state: freshState() })).toMatchObject({
      status: "failed",
      result: { rejected: true },
    });
    expect(await spendOf(g)).toEqual([{ amount: "10000100", state: "released", validUntil: null }]);
  });

  it("a step that landed keeps its spend settled even when its outcome cannot be saved", async () => {
    const f = await fixture();
    await reserve(f, 10_000_100n);
    const ctx = { ...tc.ctx, db: failingOnce(tc.db, outcomeSave) };
    const built = await step(f, (signer, xdr, hash) => submitted(f, signer, xdr, hash));
    await expect(runStep({ ctx, events: f.events, op: f.op, index: 0, built, signer: f.owner.signer(), state: freshState() })).rejects.toThrow("outcome write failed");
    expect(await chainTxsOf(f)).toEqual([{ hash: built.hash, status: "succeeded", kind: "payment" }]);
    expect((await spendOf(f)).map((e) => e.state)).toEqual(["settled"]);
    // What runTool does with the error next: it frees a reservation, never what landed.
    await releaseReserved(tc.ctx, f.op);
    expect((await spendOf(f)).map((e) => e.state)).toEqual(["settled"]);
  });

  it("unknown keeps the spend counted until the transaction's maxTime, whatever the signing window", async () => {
    const f = await fixture();
    await reserve(f, 10_000_100n);
    // The card goes stale after 60 s; the transaction can land for 120 s.
    const unknown = async (_s: StepSigner, _x: string, hash: string): Promise<StepOutcome> => ({
      status: "unknown",
      chainTxs: [{ network: STELLAR_NETWORK, hash, kind: "payment", status: "unknown" }],
      result: { hash },
    });
    const built = await step(f, unknown, tc.clock.now() + 60_000);
    await runStep({ ctx: tc.ctx, events: f.events, op: f.op, index: 0, built, signer: f.owner.signer(), state: freshState() });
    expect(await spendOf(f)).toEqual([{ amount: "10000100", state: "unknown", validUntil: maxTimeOf(built) }]);
    expect(Date.parse(maxTimeOf(built))).toBe(built.staleAt! + 60_000);
    expect(await chainTxsOf(f)).toEqual([{ hash: built.hash, status: "unknown", kind: "payment" }]);
  });

  it("unknown without staleAt falls back to the transaction's maxTime", async () => {
    const f = await fixture();
    await reserve(f, 1n);
    const built = await step(f, async () => ({ status: "unknown", chainTxs: [], result: null }), null);
    await runStep({ ctx: tc.ctx, events: f.events, op: f.op, index: 0, built, signer: f.owner.signer(), state: freshState() });
    const maxTime = (built.effects as { timeBounds: { maxTime: number } }).timeBounds.maxTime;
    expect((await spendOf(f))[0]!.validUntil).toBe(new Date(maxTime * 1000).toISOString());
  });

  it("a transaction signed and handed back unsent counts until its maxTime, and is kept for lookup", async () => {
    const f = await fixture();
    await reserve(f, 10_000_100n);
    const sequence = await tc.chain.accountSequence(f.owner.wallet.address);
    const maxTime = Math.floor(tc.clock.now() / 1000) + 120;
    const xdr = payment(f.owner.wallet.address, sequence, "1", maxTime);
    const built = txStep({ tctx: f.tctx, label: "sign", kind: "sign", xdr, hashHex: txHashHex(xdr), effects: decodeTx(f.tctx, xdr), staleAt: maxTime * 1000, summary: [], warnings: [], submit: false });
    const outcome = await runStep({ ctx: tc.ctx, events: f.events, op: f.op, index: 0, built, signer: f.owner.signer(), state: freshState() });
    expect(outcome).toMatchObject({ status: "succeeded", unsubmitted: { kind: "tx", hash: txHashHex(xdr) } });
    expect(await spendOf(f)).toEqual([{ amount: "10000100", state: "unknown", validUntil: new Date(maxTime * 1000).toISOString() }]);
    expect(await chainTxsOf(f)).toEqual([{ hash: txHashHex(xdr), status: "unknown", kind: "sign" }]);
  });

  it("a throw after a message or authorization was signed is unknown too, and the spend stays counted", async () => {
    const f = await fixture();
    await reserve(f, 10_000_100n);
    const built = await step(f, async (signer) => {
      await signer.sign({ kind: "message", message: "pay 1 XLM", hashHex: sep53HashHex("pay 1 XLM") });
      throw new Error("resource unreachable");
    });
    const outcome = await runStep({ ctx: tc.ctx, events: f.events, op: f.op, index: 0, built, signer: f.owner.signer(), state: freshState() });
    expect(outcome).toMatchObject({ status: "unknown", chainTxs: [], error: { code: "step_interrupted" } });
    expect(await spendOf(f)).toEqual([{ amount: "10000100", state: "unknown", validUntil: maxTimeOf(built) }]);
  });

  it("an envelope another operation holds is not sent: failed like tx_bad_seq, reservation kept", async () => {
    const f = await fixture();
    await reserve(f, 10_000_100n);
    let toolSawSignature = false;
    const built = await step(f, async (signer, xdr, hash) => {
      await signer.sign({ kind: "tx", xdr, hashHex: hash });
      toolSawSignature = true;
      throw new Error("unreachable: the runner keeps the signature from the tool");
    });
    const { operation: twin } = await createOperation(tc.db, { userId: f.owner.userId, tool: "sign", request: {}, reason: "identical call", now: new Date(tc.clock.now()) });
    await recordChainTx(tc.db, { userId: f.owner.userId, operationId: twin.id, network: STELLAR_NETWORK, hash: built.hash, kind: "payment", status: "submitted", now: new Date(tc.clock.now()) });
    const outcome = await runStep({ ctx: tc.ctx, events: f.events, op: f.op, index: 0, built, signer: f.owner.signer(), state: freshState() });
    expect(outcome).toEqual({ status: "failed", chainTxs: [], result: null, error: { code: "chain_tx_conflict", message: expect.any(String) }, badSequence: true });
    expect(toolSawSignature).toBe(false);
    expect(await chainTxsOf(f)).toEqual([]);
    expect((await spendOf(f)).map((e) => e.state)).toEqual(["reserved"]);
  });

  it("a throw before any transaction was signed propagates and records no outcome", async () => {
    const f = await fixture();
    await reserve(f, 10_000_100n);
    const built = await step(f, async () => {
      throw new PeraError("approval_rejected", "The owner rejected the approval.");
    });
    const state = freshState();
    await expect(runStep({ ctx: tc.ctx, events: f.events, op: f.op, index: 0, built, signer: f.owner.signer(), state })).rejects.toMatchObject({ code: "approval_rejected" });
    expect(state.outcomes).toEqual([]);
    expect(await chainTxsOf(f)).toEqual([]);
    expect((await spendOf(f)).map((e) => e.state)).toEqual(["reserved"]);
  });

  it("a throw after a transaction was signed is unknown (step_interrupted), never failed", async () => {
    const f = await fixture();
    await reserve(f, 10_000_100n);
    const built = await step(f, async (signer, xdr, hash) => {
      await signer.sign({ kind: "tx", xdr, hashHex: hash });
      throw new Error("socket hang up");
    });
    const outcome = await runStep({ ctx: tc.ctx, events: f.events, op: f.op, index: 0, built, signer: f.owner.signer(), state: freshState() });
    expect(outcome).toEqual({
      status: "unknown",
      chainTxs: [{ network: STELLAR_NETWORK, hash: built.hash, kind: "payment", status: "unknown" }],
      result: { hashes: [built.hash] },
      error: { code: "step_interrupted", message: expect.any(String) },
    });
    expect(await chainTxsOf(f)).toEqual([{ hash: built.hash, status: "unknown", kind: "payment" }]);
    expect(await spendOf(f)).toEqual([{ amount: "10000100", state: "unknown", validUntil: maxTimeOf(built) }]);
  });
});

// ---------------------------------------------------------------------------
// Finishing
// ---------------------------------------------------------------------------

function defWith(finish: ToolDefinition<{ reason: string }, JsonValue>["finish"]): ToolDef {
  const def: ToolDefinition<{ reason: string }, JsonValue> = {
    name: "sign",
    title: "Finish test",
    description: "Finish test tool.",
    input: z.object({ ...inputBase }),
    requestFacts: () => ({ tool: "sign", kind: "message", message: "x" }),
    resolve: async () => ({ intent: null, facts: { tool: "sign", kind: "message", message: "x" } }),
    steps: () => ["one"],
    build: async () => {
      throw new Error("not built in these tests");
    },
    cardTitle: () => "Finish test",
    finish,
  };
  return def as ToolDef;
}

describe("finishOperation", () => {
  const moveTo = (f: Fixture, status: Operation["status"], result?: ToolResult) =>
    updateOperation(tc.db, { id: f.op.id, userId: f.owner.userId, patch: { status, ...(result ? { result } : {}) }, now: new Date(tc.clock.now()) });

  it("stores the result, settles the rest and announces it", async () => {
    const f = await fixture();
    await moveTo(f, "running");
    await reserve(f, 5n);
    const state: OperationState = { intent: { a: 1 }, steps: [], outcomes: [succeeded(HASH_A)] };
    const r = await finishOperation({ ctx: tc.ctx, events: f.events, op: f.op, def: defWith((intent) => ({ status: "succeeded", result: { intent } })), state, tctx: f.tctx, mode: "auto" });
    const expected: ToolResult = {
      status: "succeeded",
      operation_id: f.op.id,
      tool: "sign",
      mode: "auto",
      tx_hashes: [HASH_A],
      explorer: [stellarTxUrl(HASH_A)],
      result: { intent: { a: 1 } },
    };
    expect(r).toEqual(expected);
    expect(await getOperation(tc.db, f.owner.userId, f.op.id)).toMatchObject({ status: "succeeded", result: expected });
    expect((await spendOf(f)).map((e) => e.state)).toEqual(["settled"]);
    expect(f.events.ofType("operation.succeeded", f.owner.userId).map((e) => e.payload)).toEqual([
      { operationId: f.op.id, tool: "sign", mode: "auto", status: "succeeded", txHashes: [HASH_A] },
    ]);
  });

  it("a finish() that throws still succeeds, with the raw step results", async () => {
    const f = await fixture();
    await moveTo(f, "pending_approval");
    const state: OperationState = { intent: null, steps: [], outcomes: [succeeded(HASH_A), succeeded(HASH_B)] };
    const def = defWith(() => {
      throw new Error("tool bug");
    });
    const r = await finishOperation({ ctx: tc.ctx, events: f.events, op: f.op, def, state, tctx: f.tctx, mode: "ask", approvalId: "ap-9" });
    expect(r).toMatchObject({ status: "succeeded", mode: "ask", result: [{ hash: HASH_A }, { hash: HASH_B }], approval_id: "ap-9" });
    expect(f.events.ofType("operation.succeeded", f.owner.userId)[0]!.payload).toMatchObject({ approvalId: "ap-9" });
  });

  it("submitted stays submitted; announce false emits nothing; from guards the status", async () => {
    const f = await fixture();
    const state: OperationState = { intent: null, steps: [], outcomes: [succeeded(HASH_A)] };
    const def = defWith(() => ({ status: "submitted", result: { minting: true } }));
    const quiet = await finishOperation({ ctx: tc.ctx, events: f.events, op: f.op, def, state, tctx: f.tctx, mode: "auto", announce: false, from: ["unknown"] });
    expect(quiet.status).toBe("submitted");
    expect(f.events.forUser(f.owner.userId)).toEqual([]);
    // The operation was "received", not "unknown": left as it was.
    expect(await getOperation(tc.db, f.owner.userId, f.op.id)).toMatchObject({ status: "received", result: null });

    await updateOperation(tc.db, { id: f.op.id, userId: f.owner.userId, patch: { status: "unknown" }, now: new Date(tc.clock.now()) });
    await finishOperation({ ctx: tc.ctx, events: f.events, op: f.op, def, state, tctx: f.tctx, mode: "auto", from: ["unknown"] });
    expect(await getOperation(tc.db, f.owner.userId, f.op.id)).toMatchObject({ status: "submitted", result: { status: "submitted", result: { minting: true } } });
    expect(f.events.ofType("operation.succeeded", f.owner.userId).map((e) => e.payload["status"])).toEqual(["submitted"]);
  });

  it("never overwrites a decided operation: its stored result comes back and nothing is announced again", async () => {
    const f = await fixture();
    await reserve(f, 5n);
    const state: OperationState = { intent: null, steps: [], outcomes: [succeeded(HASH_A)] };
    const def = defWith(() => ({ status: "succeeded", result: { second: true } }));
    // Not started yet: nothing to finish.
    expect(await finishOperation({ ctx: tc.ctx, events: f.events, op: f.op, def, state, tctx: f.tctx, mode: "auto" })).toMatchObject({ result: { second: true } });
    expect(await getOperation(tc.db, f.owner.userId, f.op.id)).toMatchObject({ status: "received", result: null });

    const first: ToolResult = { status: "succeeded", operation_id: f.op.id, tool: "sign", mode: "ask", tx_hashes: [HASH_A], explorer: [stellarTxUrl(HASH_A)], result: { first: true } };
    for (const [status, stored] of [
      ["succeeded", first],
      ["failed", { status: "failed", operation_id: f.op.id, tool: "sign", error: { code: "step_failed", message: "Step 1 failed." } }],
    ] as const) {
      await moveTo(f, status, stored as ToolResult);
      const r = await finishOperation({ ctx: tc.ctx, events: f.events, op: f.op, def, state, tctx: f.tctx, mode: "ask", approvalId: "ap-1" });
      expect(r).toEqual(stored);
      expect(await getOperation(tc.db, f.owner.userId, f.op.id)).toMatchObject({ status, result: stored });
    }
    expect(f.events.forUser(f.owner.userId)).toEqual([]);
  });

  it("patchOperation wakes approval_status and honours its guard", async () => {
    const f = await fixture();
    const watch = watchOperation(f.op.id);
    expect(await patchOperation(tc.ctx, f.op, { status: "running" }, ["pending_approval"])).toBeNull();
    await expect(settledWithin(watch.changed, 50)).resolves.toBe("settled");
    expect(await patchOperation(tc.ctx, f.op, { status: "running" }, ["received"])).toMatchObject({ status: "running" });
  });
});
