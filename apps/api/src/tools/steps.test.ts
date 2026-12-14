import { BASE_FEE_STROOPS, USDC, XLM_SAC } from "@pera/core";
import { stellarTxUrl } from "@pera/core/explorer";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { defaultPolicy } from "@pera/policy";
import { parseTxEnvelope, scValToJson, txHashHex } from "@pera/stellar";
import { Account, Asset, Keypair, Networks, Operation, StrKey, TransactionBuilder, rpc, xdr, type Transaction } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_RESOURCE_FEE,
  TEST_DEMO_CONTRACT_ID,
  buildTestContext,
  sacApproveEvent,
  sacTransferEvent,
  sep41TransferEvent,
  type TestContext,
  type TestOwner,
} from "../testing";
import { decodeTx, ownerSorobanCall, signAndSubmit, signTx, submitOutcome, txExplorerUrl, txStep } from "./steps";
import type { StepSigner, ToolContext } from "./types";

const BASE_FEE = BigInt(BASE_FEE_STROOPS);
const CONTRACT = TEST_DEMO_CONTRACT_ID;
const SEP41 = StrKey.encodeContract(Buffer.alloc(32, 0x42));

let tc: TestContext;
let owner: TestOwner;
let tctx: ToolContext;

beforeAll(async () => {
  tc = await buildTestContext();
  owner = await tc.createOwner({ usdc: "100000000" });
  tctx = { app: tc.ctx, owner: owner.wallet, operationId: "op-steps", policy: defaultPolicy(), signal: new AbortController().signal };
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => tc?.close());

const nowSec = (): number => Math.floor(tc.clock.now() / 1000);

/** An unsigned classic payment from the owner on the chain's current sequence. */
function ownerPayment(destination: string, opts: { maxTime?: number } = {}): string {
  return new TransactionBuilder(new Account(owner.wallet.address, tc.chain.sequenceOf(owner.wallet.address)!.toString()), {
    fee: String(BASE_FEE),
    networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: opts.maxTime ?? nowSec() + 300 },
  })
    .addOperation(Operation.payment({ destination, asset: Asset.native(), amount: "1" }))
    .build()
    .toXDR();
}

const zeroSigner: StepSigner = { mode: "ask", sign: async () => new Uint8Array(64) };

describe("ownerSorobanCall", () => {
  it("builds the owner's call on a fresh sequence, simulates and assembles it", async () => {
    const r = await ownerSorobanCall(tctx, { contract: CONTRACT, fn: "ping", args: [xdr.ScVal.scvString("hi")] });
    expect(r.failed).toBe(false);
    expect(rpc.Api.isSimulationSuccess(r.simulation)).toBe(true);
    expect(r.latestLedger).toBe(tc.chain.currentLedger().sequence);
    expect(r.hashHex).toBe(txHashHex(r.xdr));
    expect(r.xdr).toBe(r.tx.toXDR());
    expect(r.tx.source).toBe(owner.wallet.address);
    expect(BigInt(r.tx.sequence)).toBe(tc.chain.sequenceOf(owner.wallet.address)! + 1n);
    expect(r.tx.timeBounds?.maxTime).toBe(String(nowSec() + 300));
    expect(BigInt(r.tx.fee)).toBe(BASE_FEE + DEFAULT_RESOURCE_FEE);
  });

  it("takes a shorter validity window and refuses one outside 1-300 s", async () => {
    const r = await ownerSorobanCall(tctx, { contract: CONTRACT, fn: "ping", args: [], timeoutSec: 30 });
    expect(r.tx.timeBounds?.maxTime).toBe(String(nowSec() + 30));
    await expect(ownerSorobanCall(tctx, { contract: CONTRACT, fn: "ping", args: [], timeoutSec: 301 })).rejects.toMatchObject({ code: "invalid_timeout" });
  });

  it("returns a contract error as failed with the unassembled transaction", async () => {
    const off = tc.chain.simulateCall(CONTRACT, "boom", { error: "HostError: Error(Contract, #10)" });
    try {
      const r = await ownerSorobanCall(tctx, { contract: CONTRACT, fn: "boom", args: [] });
      expect(r.failed).toBe(true);
      expect(rpc.Api.isSimulationError(r.simulation)).toBe(true);
      expect(BigInt(r.tx.fee)).toBe(BASE_FEE);
      expect(r.hashHex).toBe(txHashHex(r.xdr));
    } finally {
      off();
    }
  });

  it("treats a simulation that needs a restore as failed", async () => {
    const off = tc.chain.simulateCall(CONTRACT, "archived", { restore: true });
    try {
      expect((await ownerSorobanCall(tctx, { contract: CONTRACT, fn: "archived", args: [] })).failed).toBe(true);
    } finally {
      off();
    }
  });

  it("lets network errors through (a missing owner account)", async () => {
    const ghost = { ...tctx, owner: { ...owner.wallet, address: Keypair.random().publicKey() } };
    await expect(ownerSorobanCall(ghost, { contract: CONTRACT, fn: "ping", args: [] })).rejects.toMatchObject({ code: "account_not_found" });
  });
});

describe("decodeTx", () => {
  async function simulatedEffects(fn: string, events: string[]) {
    const off = tc.chain.simulateCall(CONTRACT, fn, { events });
    try {
      const r = await ownerSorobanCall(tctx, { contract: CONTRACT, fn, args: [] });
      return decodeTx(tctx, r.xdr, r.simulation);
    } finally {
      off();
    }
  }

  it("reads a SAC transfer from the owner as a verified outflow", async () => {
    const dest = Keypair.random().publicKey();
    const effects = await simulatedEffects("tip", [sacTransferEvent("USDC", owner.wallet.address, dest, 12_345n)]);
    expect(effects.simulated).toBe(true);
    expect(effects.outflows).toEqual([{ asset: USDC.sac, amount: "12345", counterparty: dest, source: "sac_event", verifiedSac: true }]);
    expect(effects.fullyDecoded).toBe(true);
  });

  it("does not trust an outflow from a SEP-41 token, but accepts one coming in", async () => {
    const other = Keypair.random().publicKey();
    const out = await simulatedEffects("send", [sep41TransferEvent(SEP41, owner.wallet.address, other, 5n)]);
    expect(out.outflows).toEqual([{ asset: SEP41, amount: "5", counterparty: other, source: "sep41_event", verifiedSac: false }]);
    expect(out.fullyDecoded).toBe(false);
    expect(out.notes.length).toBeGreaterThan(0);

    const incoming = await simulatedEffects("receive", [sep41TransferEvent(SEP41, other, owner.wallet.address, 5n, { toMuxedId: 9n })]);
    expect(incoming.inflows).toEqual([{ asset: SEP41, amount: "5", counterparty: other, source: "sep41_event", verifiedSac: false }]);
    expect(incoming.fullyDecoded).toBe(true);
  });

  it("reads a SAC approve as an allowance", async () => {
    const spender = StrKey.encodeContract(Buffer.alloc(32, 0x33));
    const until = tc.chain.currentLedger().sequence + 100;
    const effects = await simulatedEffects("approve_it", [sacApproveEvent("USDC", owner.wallet.address, spender, 7n, until)]);
    expect(effects.allowances).toEqual([{ asset: USDC.sac, spender, amount: "7", expirationLedger: until, source: "sac_event", verifiedSac: true }]);
  });

  it("decodes a classic payment without a simulation", () => {
    const dest = Keypair.random().publicKey();
    const effects = decodeTx(tctx, ownerPayment(dest));
    expect(effects.soroban).toBe(false);
    expect(effects.source).toBe(owner.wallet.address);
    expect(effects.outflows).toEqual([{ asset: XLM_SAC, amount: "10000000", counterparty: dest, source: "classic_op", verifiedSac: true }]);
  });
});

describe("signTx and signAndSubmit", () => {
  it("asks the signer for the testnet hash pera computed and attaches the signature", async () => {
    const r = await ownerSorobanCall(tctx, { contract: CONTRACT, fn: "ping", args: [] });
    const signer = owner.signer();
    const signed = await signTx(tctx, signer, r.xdr);
    expect(signer.requests).toEqual([{ kind: "tx", xdr: r.xdr, hashHex: r.hashHex }]);
    expect(signed.hashHex).toBe(r.hashHex);
    expect((parseTxEnvelope(signed.xdr) as Transaction).signatures).toHaveLength(1);
  });

  it("refuses a signature that does not verify and submits nothing", async () => {
    const r = await ownerSorobanCall(tctx, { contract: CONTRACT, fn: "ping", args: [] });
    const before = tc.chain.submissions.length;
    await expect(signAndSubmit(tctx, zeroSigner, r.xdr, { kind: "write" })).rejects.toMatchObject({ code: "bad_signature" });
    expect(tc.chain.submissions).toHaveLength(before);
  });

  it("maps a success with the contract's return value", async () => {
    const off = tc.chain.onInvoke(CONTRACT, "count", () => ({ returnValue: xdr.ScVal.scvU32(7) }));
    try {
      const r = await ownerSorobanCall(tctx, { contract: CONTRACT, fn: "count", args: [] });
      const outcome = await signAndSubmit(tctx, owner.signer(), r.xdr, { kind: "write" });
      expect(outcome).toEqual({
        status: "succeeded",
        chainTxs: [{ network: "stellar:testnet", hash: r.hashHex, kind: "write", status: "succeeded" }],
        result: { hash: r.hashHex, ledger: tc.chain.currentLedger().sequence, return_value: scValToJson(xdr.ScVal.scvU32(7)) },
      });
    } finally {
      off();
    }
  });

  it("maps an applied failure, a refusal and tx_bad_seq", async () => {
    tc.chain.failNext({ resultCode: "tx_failed", operationCodes: ["invoke_host_function_trapped"] });
    let r = await ownerSorobanCall(tctx, { contract: CONTRACT, fn: "ping", args: [] });
    const applied = await signAndSubmit(tctx, owner.signer(), r.xdr, { kind: "write" });
    expect(applied).toMatchObject({
      status: "failed",
      chainTxs: [{ hash: r.hashHex, kind: "write", status: "failed" }],
      result: { result_code: "tx_failed", operation_codes: ["invoke_host_function_trapped"], rejected: false },
      error: { code: "tx_failed" },
    });
    expect(applied.error?.message).toMatch(/fee was charged/);
    expect(applied.badSequence).toBeUndefined();

    tc.chain.failNext({ resultCode: "tx_insufficient_fee" });
    r = await ownerSorobanCall(tctx, { contract: CONTRACT, fn: "ping", args: [] });
    const refused = await signAndSubmit(tctx, owner.signer(), r.xdr, { kind: "write" });
    expect(refused).toMatchObject({ status: "failed", result: { rejected: true }, error: { code: "tx_insufficient_fee" } });
    expect(refused.error?.message).toMatch(/nothing was charged/);

    tc.chain.failNext({ resultCode: "tx_bad_seq" });
    const stale = await signAndSubmit(tctx, owner.signer(), r.xdr, { kind: "write" });
    expect(stale).toMatchObject({ status: "failed", badSequence: true, error: { code: "tx_bad_seq" } });
    expect(stale.error?.message).toMatch(/sequence/);
  });

  it("keeps a timeout unknown", async () => {
    tc.chain.timeoutNext({ applied: false });
    const r = await ownerSorobanCall(tctx, { contract: CONTRACT, fn: "ping", args: [] });
    expect(await signAndSubmit(tctx, owner.signer(), r.xdr, { kind: "write" })).toEqual({
      status: "unknown",
      chainTxs: [{ network: "stellar:testnet", hash: r.hashHex, kind: "write", status: "unknown" }],
      result: { hash: r.hashHex },
      error: expect.objectContaining({ code: "tx_unknown" }),
    });
  });

  it("fills defaults when the network says little", () => {
    const hash = "ab".repeat(32);
    expect(submitOutcome({ status: "success", hash }, "payment").result).toEqual({ hash, ledger: null });
    expect(submitOutcome({ status: "failed", hash }, "payment")).toMatchObject({
      status: "failed",
      result: { result_code: "tx_failed", operation_codes: [], rejected: false },
      error: { code: "tx_failed" },
    });
  });
});

describe("txStep", () => {
  it("refuses a hashHex that is not the envelope's testnet hash", () => {
    const envelope = ownerPayment(Keypair.random().publicKey());
    expect(() =>
      txStep({ tctx, label: "pay", kind: "payment", xdr: envelope, hashHex: "00".repeat(32), effects: decodeTx(tctx, envelope), staleAt: null, summary: [], warnings: [] }),
    ).toThrow(expect.objectContaining({ code: "hash_mismatch" }));
  });

  it("carries the card fields and signs and submits on execute", async () => {
    const dest = Keypair.random().publicKey();
    tc.chain.fund(dest);
    const envelope = ownerPayment(dest);
    const effects = decodeTx(tctx, envelope);
    const step = txStep({ tctx, label: "Pay 1 XLM", kind: "payment", xdr: envelope, hashHex: txHashHex(envelope), effects, staleAt: 123, summary: [{ label: "To", value: dest }], warnings: ["w"] });
    expect(step).toMatchObject({ label: "Pay 1 XLM", effects, staleAt: 123, summary: [{ label: "To", value: dest }], warnings: ["w"] });
    expect("minOut" in step).toBe(false);
    const outcome = await step.execute(owner.signer());
    expect(outcome.status).toBe("succeeded");
    expect(tc.chain.xlmOf(dest)).toBe(10_000n * 10_000_000n + 10_000_000n);

    const withMinOut = txStep({ tctx, label: "x", kind: "swap", xdr: envelope, hashHex: txHashHex(envelope), effects, staleAt: null, summary: [], warnings: [], minOut: { asset: USDC.sac, amount: "5" } });
    expect(withMinOut.minOut).toEqual({ asset: USDC.sac, amount: "5" });
  });

  it("with submit: false signs only and reports the unsubmitted transaction", async () => {
    const maxTime = nowSec() + 120;
    const envelope = ownerPayment(Keypair.random().publicKey(), { maxTime });
    const hash = txHashHex(envelope);
    const before = { submissions: tc.chain.submissions.length, seq: tc.chain.sequenceOf(owner.wallet.address) };
    const step = txStep({ tctx, label: "sign", kind: "sign_tx", xdr: envelope, hashHex: hash, effects: decodeTx(tctx, envelope), staleAt: maxTime * 1000, summary: [], warnings: [], submit: false });
    const outcome = await step.execute(owner.signer());
    expect(outcome).toMatchObject({
      status: "succeeded",
      chainTxs: [],
      result: { hash },
      unsubmitted: { kind: "tx", hash, validUntil: new Date(maxTime * 1000).toISOString() },
    });
    const signed = (outcome.result as { signed_xdr: string }).signed_xdr;
    expect((parseTxEnvelope(signed) as Transaction).signatures).toHaveLength(1);
    expect({ submissions: tc.chain.submissions.length, seq: tc.chain.sequenceOf(owner.wallet.address) }).toEqual(before);
  });

  it("reports no validUntil for a transaction without maxTime", async () => {
    const envelope = ownerPayment(Keypair.random().publicKey(), { maxTime: 0 });
    const step = txStep({ tctx, label: "sign", kind: "sign_tx", xdr: envelope, hashHex: txHashHex(envelope), effects: decodeTx(tctx, envelope), staleAt: null, summary: [], warnings: [], submit: false });
    expect((await step.execute(owner.signer())).unsubmitted).toEqual({ kind: "tx", hash: txHashHex(envelope), validUntil: null });
  });
});

describe("txExplorerUrl", () => {
  it("links a lower-cased testnet hash and refuses anything else", () => {
    expect(txExplorerUrl("AB".repeat(32))).toBe(stellarTxUrl("ab".repeat(32)));
    expect(() => txExplorerUrl("xyz")).toThrow(expect.objectContaining({ code: "invalid_hash" }));
  });
});
