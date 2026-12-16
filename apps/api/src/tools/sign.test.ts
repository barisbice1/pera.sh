import { USDC, XLM_SAC } from "@pera/core/constants";
import { stellarAccountUrl, stellarContractUrl } from "@pera/core/explorer";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { callOutflows, evaluate, type DecodedEffects, type EvaluateContext, type Policy, type RequestFacts } from "@pera/policy";
import {
  assemble,
  attachSignature,
  authEntryPayload,
  buildContractCallTx,
  normaliseSignature,
  parseTxEnvelope,
  sep53HashHex,
  txHashHex,
  verifySep53,
  verifySignature,
} from "@pera/stellar";
import { addr, byDelegates, bySourceAccount, call, i128, str, u32 } from "@pera/stellar/testing";
import {
  Account,
  Address,
  Asset,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { deploymentDefaultPolicy, loadGrantState, loadPolicy, loadUsage, readChainState } from "../services/loaders";
import {
  DEFAULT_RESOURCE_FEE,
  FRIENDBOT_STROOPS,
  TEST_DEMO_CONTRACT_ID,
  activateTestGrant,
  buildTestContext,
  sacTransferEvent,
  type SimulationSpec,
  type TestContext,
  type TestOwner,
} from "../testing";
import { MESSAGE_MAX_BYTES, NO_EXPIRY_WARNING, signTool } from "./sign";
import { ownerSorobanCall } from "./steps";
import type { SigningRequest, StepSigner, ToolContext } from "./types";

const DEMO = TEST_DEMO_CONTRACT_ID;
const XLM = 10_000_000n;

let tc: TestContext;
let owner: TestOwner;
let tctx: ToolContext;

beforeAll(async () => {
  tc = await buildTestContext();
  owner = await tc.createOwner({ usdc: "100000000" });
  tctx = toolContext(owner, deploymentDefaultPolicy(tc.ctx));
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => tc?.close());

function toolContext(o: TestOwner, policy: Policy): ToolContext {
  return { app: tc.ctx, owner: o.wallet, operationId: "op-sign", policy, signal: new AbortController().signal };
}

const nowSec = (): number => Math.floor(tc.clock.now() / 1000);
const iso = (sec: number): string => new Date(sec * 1000).toISOString();
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const parse = (raw: Record<string, unknown>) => signTool.input.parse({ reason: "test", ...raw });

/** A new funded account nobody signs for (a payee). */
function funded(): string {
  const g = Keypair.random().publicKey();
  tc.chain.fund(g);
  return g;
}

const pay = (destination: string, amount = "1"): xdr.Operation => Operation.payment({ destination, asset: Asset.native(), amount });

/** An unsigned transaction from `source` (default the owner) on its current sequence, fee 100 per operation. */
function sourceTx(ops: xdr.Operation[], opts: { source?: string; maxTime?: number; minTime?: number } = {}): Transaction {
  const source = opts.source ?? owner.wallet.address;
  const builder = new TransactionBuilder(new Account(source, tc.chain.sequenceOf(source)!.toString()), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: opts.minTime ?? 0, maxTime: opts.maxTime ?? nowSec() + 120 },
  });
  for (const op of ops) builder.addOperation(op);
  return builder.build();
}

let nonce = 1_000n;
/** An unsigned address-credential entry with a fresh nonce (the chain refuses a nonce twice). */
function addressEntry(address: string, expiration: number, root: xdr.SorobanAuthorizedInvocation, v2 = false): xdr.SorobanAuthorizationEntry {
  const creds = new xdr.SorobanAddressCredentials({ address: new Address(address).toScAddress(), nonce: nonce++, signatureExpirationLedger: expiration, signature: xdr.ScVal.scvVoid() });
  return new xdr.SorobanAuthorizationEntry({
    credentials: v2 ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds) : xdr.SorobanCredentials.sorobanCredentialsAddress(creds),
    rootInvocation: root,
  });
}

const tipTree = (from: string, amount: bigint): xdr.SorobanAuthorizedInvocation =>
  call(DEMO, "tip", [addr(from), i128(amount)], [call(USDC.sac, "transfer", [addr(from), addr(DEMO), i128(amount)])]);

async function prepare(raw: Record<string, unknown>, ctx: ToolContext = tctx) {
  const input = parse(raw);
  const requestFacts = signTool.requestFacts(input, ctx);
  const { intent, facts } = await signTool.resolve(input, ctx);
  const step = await signTool.build(intent, 0, [], ctx);
  return { requestFacts, intent, facts, step };
}

function effectsOf(facts: RequestFacts): DecodedEffects {
  if (facts.tool !== "sign" || facts.kind === "message") throw new Error("expected sign facts with effects");
  return facts.effects;
}

function txRequest(r: SigningRequest | undefined): Extract<SigningRequest, { kind: "tx" }> {
  if (r?.kind !== "tx") throw new Error(`expected a transaction signing request, got ${r?.kind}`);
  return r;
}

function evalContext(o: TestOwner, policy: Policy = tctx.policy): EvaluateContext {
  return { owner: o.wallet.address, policy, grant: null, chain: null, caller: "00".repeat(32), usage: {}, now: tc.clock.now(), registry: tc.ctx.registry };
}

describe("sign input", () => {
  const issues = (raw: Record<string, unknown>) => {
    const r = signTool.input.safeParse({ reason: "test", ...raw });
    return r.success ? [] : [...new Set(r.error.issues.map((i) => i.path.join(".")))];
  };

  it("requires the field each kind needs and refuses the others", () => {
    const envelope = sourceTx([pay(funded())]).toXDR();
    expect(issues({ kind: "transaction", xdr: envelope })).toEqual([]);
    expect(issues({ kind: "transaction" })).toEqual(["xdr"]);
    expect(issues({ kind: "transaction", xdr: envelope, message: "hi" })).toEqual(["message"]);
    expect(issues({ kind: "auth_entry" })).toEqual(["xdr"]);
    expect(issues({ kind: "auth_entry", xdr: "AAAA", submit: true })).toEqual(["submit"]);
    expect(issues({ kind: "auth_entry", xdr: "AAAA", submit: false })).toEqual([]);
    expect(issues({ kind: "message" })).toEqual(["message"]);
    expect(issues({ kind: "message", message: "hi", xdr: envelope })).toEqual(["xdr"]);
    expect(issues({ kind: "message", message: "hi", submit: true })).toEqual(["submit"]);
    expect(issues({ kind: "contract", xdr: envelope })).toEqual(["kind"]);
    expect(signTool.input.safeParse({ kind: "message", message: "hi" }).success).toBe(false);
  });

  it("limits messages to 2 KB of UTF-8 and to well-formed text", () => {
    expect(issues({ kind: "message", message: "a".repeat(MESSAGE_MAX_BYTES) })).toEqual([]);
    expect(issues({ kind: "message", message: "a".repeat(MESSAGE_MAX_BYTES + 1) })).toEqual(["message"]);
    // 1025 characters, 2050 bytes.
    expect(issues({ kind: "message", message: "é".repeat(1025) })).toEqual(["message"]);
    expect(issues({ kind: "message", message: "half a pair \ud800" })).toEqual(["message"]);
    expect(issues({ kind: "message", message: "" })).toEqual(["message"]);
  });

  it("keeps submit false by default and the XDR exactly as given", async () => {
    const envelope = sourceTx([pay(funded())]).toXDR();
    const { intent } = await signTool.resolve(parse({ kind: "transaction", xdr: `  ${envelope}\n` }), tctx);
    expect(intent).toEqual({ kind: "transaction", xdr: envelope, submit: false });
  });

  it("has a flat JSON Schema an assistant can fill", () => {
    const schema = z.toJSONSchema(signTool.input, { io: "input" }) as { type: string; properties: Record<string, unknown>; required: string[]; oneOf?: unknown };
    expect(schema.type).toBe("object");
    expect(Object.keys(schema.properties).sort()).toEqual(["client_request_id", "kind", "message", "reason", "submit", "xdr"]);
    expect(schema.required.sort()).toEqual(["kind", "reason"]);
    expect(schema.oneOf).toBeUndefined();
  });
});

describe("sign transaction", () => {
  it("signs a classic payment and hands it back unsubmitted (submit false)", async () => {
    const dest = funded();
    const maxTime = nowSec() + 120;
    const envelope = sourceTx([pay(dest)], { maxTime }).toXDR();
    const hash = txHashHex(envelope);
    const { requestFacts, intent, facts, step } = await prepare({ kind: "transaction", xdr: envelope });

    expect(intent).toEqual({ kind: "transaction", xdr: envelope, submit: false });
    expect(requestFacts).toEqual(facts);
    expect(effectsOf(facts)).toMatchObject({ kind: "transaction", source: owner.wallet.address, feeSource: owner.wallet.address, soroban: false, fullyDecoded: true });
    expect(effectsOf(facts).outflows).toEqual([{ asset: XLM_SAC, amount: "10000000", counterparty: dest, source: "classic_op", verifiedSac: true }]);
    expect(signTool.steps(intent)).toEqual(["transaction"]);
    expect(signTool.cardTitle(intent)).toBe("Sign a transaction");
    expect(step).toMatchObject({ label: "transaction", staleAt: maxTime * 1000, warnings: [] });
    expect(step.summary).toEqual([
      { label: "Source", value: owner.wallet.address, href: stellarAccountUrl(owner.wallet.address) },
      { label: "Operations", value: "payment" },
      { label: "Sends", value: `1 XLM to ${dest}`, href: stellarAccountUrl(dest) },
      { label: "Fee", value: "up to 0.00001 XLM" },
      { label: "Valid until", value: iso(maxTime) },
      { label: "Submit", value: "pera returns it signed and does not submit it" },
    ]);

    const before = { submissions: tc.chain.submissions.length, seq: tc.chain.sequenceOf(owner.wallet.address) };
    const signer = owner.signer();
    const outcome = await step.execute(signer);
    expect(signer.requests).toEqual([{ kind: "tx", xdr: envelope, hashHex: hash }]);
    expect(outcome).toMatchObject({ status: "succeeded", chainTxs: [], result: { hash }, unsubmitted: { kind: "tx", hash, validUntil: iso(maxTime) } });
    const signed = parseTxEnvelope((outcome.result as { signed_xdr: string }).signed_xdr) as Transaction;
    expect(signed.signatures).toHaveLength(1);
    expect(verifySignature(owner.wallet.address, hash, signed.signatures[0]!.signature.value)).toBe(true);
    expect({ submissions: tc.chain.submissions.length, seq: tc.chain.sequenceOf(owner.wallet.address) }).toEqual(before);
    expect(signTool.finish(intent, [outcome], tctx)).toEqual({ status: "succeeded", result: outcome.result });
    expect(tc.privy.rawSignCount).toBe(0);
  });

  it("submits it with submit true and returns the hash", async () => {
    const dest = funded();
    const envelope = sourceTx([pay(dest, "2")]).toXDR();
    const hash = txHashHex(envelope);
    const { step } = await prepare({ kind: "transaction", xdr: envelope, submit: true });
    expect(step.summary).toContainEqual({ label: "Submit", value: "pera submits it once signed" });
    const outcome = await step.execute(owner.signer());
    expect(outcome).toEqual({
      status: "succeeded",
      chainTxs: [{ network: "stellar:testnet", hash, kind: "sign_tx", status: "succeeded" }],
      result: { hash, ledger: tc.chain.currentLedger().sequence },
    });
    expect(tc.chain.xlmOf(dest)).toBe(FRIENDBOT_STROOPS + 2n * XLM);
    expect(tc.chain.submissions.at(-1)?.hash).toBe(hash);
  });

  it("accepts the owner's own valid signature already in the envelope and does not add it twice", async () => {
    const tx = sourceTx([pay(funded())]);
    const hash = hex(tx.hash());
    const presigned = attachSignature(tx.toXDR(), owner.wallet.address, owner.sign(hash));
    const { step } = await prepare({ kind: "transaction", xdr: presigned });
    const outcome = await step.execute(owner.signer());
    expect((parseTxEnvelope((outcome.result as { signed_xdr: string }).signed_xdr) as Transaction).signatures).toHaveLength(1);
  });

  it("leaves signatures by keys it cannot know alone", async () => {
    const tx = sourceTx([pay(funded())]);
    tx.sign(Keypair.random());
    const { step } = await prepare({ kind: "transaction", xdr: tx.toXDR() });
    const outcome = await step.execute(owner.signer());
    expect((parseTxEnvelope((outcome.result as { signed_xdr: string }).signed_xdr) as Transaction).signatures).toHaveLength(2);
  });

  it("shows the data entries a transaction writes", async () => {
    const tx = sourceTx([Operation.manageData({ name: "app.theme", value: "dark" }), Operation.manageData({ name: "app.old", value: null })]);
    const { facts, step } = await prepare({ kind: "transaction", xdr: tx.toXDR() });
    expect(effectsOf(facts).dataWrites).toEqual([
      { name: "app.theme", value: Buffer.from("dark").toString("base64") },
      { name: "app.old", value: null },
    ]);
    expect(step.summary.filter((i) => i.label === "Data")).toEqual([
      { label: "Data", value: 'sets "app.theme"' },
      { label: "Data", value: 'deletes "app.old"' },
    ]);
  });

  it("simulates a Soroban transaction again for its events, never changing it", async () => {
    const amount = 5_000_000n;
    const offSim = tc.chain.simulateCall(DEMO, "tip", {
      events: [sacTransferEvent("USDC", owner.wallet.address, DEMO, amount)],
      auth: [bySourceAccount(tipTree(owner.wallet.address, amount))],
    });
    const offInvoke = tc.chain.onInvoke(DEMO, "tip", () => ({ transfers: [{ token: USDC.sac, from: owner.wallet.address, to: DEMO, amount }] }));
    try {
      const built = await ownerSorobanCall(tctx, { contract: DEMO, fn: "tip", args: [addr(owner.wallet.address), i128(amount)] });
      const input = parse({ kind: "transaction", xdr: built.xdr, submit: true });
      const simulations = tc.chain.simulations.length;

      // Request facts: static decoding, no request at all.
      expect(effectsOf(signTool.requestFacts(input, tctx))).toMatchObject({ soroban: true, simulated: false, fullyDecoded: false });
      expect(tc.chain.simulations).toHaveLength(simulations);

      const { intent, facts } = await signTool.resolve(input, tctx);
      expect(tc.chain.simulations).toHaveLength(simulations + 1);
      expect(tc.chain.simulations.at(-1)!.tx.toXDR()).toBe(built.xdr);
      expect(effectsOf(facts)).toMatchObject({ simulated: true, fullyDecoded: true, simulatedFee: String(DEFAULT_RESOURCE_FEE + 100n) });
      expect(effectsOf(facts).outflows).toEqual([{ asset: USDC.sac, amount: "5000000", counterparty: DEMO, source: "sac_event", verifiedSac: true }]);

      const step = await signTool.build(intent, 0, [], tctx);
      expect(tc.chain.simulations).toHaveLength(simulations + 2);
      expect(step.summary).toContainEqual({ label: "Calls", value: `tip on ${DEMO}`, href: stellarContractUrl(DEMO) });
      expect(step.summary).toContainEqual({ label: "Sends", value: `0.5 USDC to ${DEMO}`, href: stellarContractUrl(DEMO) });

      const usdc = tc.chain.trustlineOf(owner.wallet.address, "USDC")!.balance;
      const signer = owner.signer();
      const outcome = await step.execute(signer);
      expect(signer.requests).toEqual([{ kind: "tx", xdr: built.xdr, hashHex: built.hashHex }]);
      expect(outcome).toMatchObject({ status: "succeeded", result: { hash: built.hashHex } });
      expect(tc.chain.trustlineOf(owner.wallet.address, "USDC")!.balance).toBe(usdc - amount);
    } finally {
      offSim();
      offInvoke();
    }
  });

  it("refuses a transaction whose authorization for the owner is not signed yet, and signs it once it is", async () => {
    const amount = 2_000_000n;
    const entry = addressEntry(owner.wallet.address, 0, tipTree(owner.wallet.address, amount));
    const args = [addr(owner.wallet.address), i128(amount)];
    const offSim = tc.chain.simulateCall(DEMO, "tip", { events: [sacTransferEvent("USDC", owner.wallet.address, DEMO, amount)], auth: [entry] });
    const offInvoke = tc.chain.onInvoke(DEMO, "tip", () => ({ transfers: [{ token: USDC.sac, from: owner.wallet.address, to: DEMO, amount }] }));
    try {
      // The recording simulation asked for the owner's address credentials: assembled as they are, unsigned.
      const built = await ownerSorobanCall(tctx, { contract: DEMO, fn: "tip", args });
      await expect(signTool.resolve(parse({ kind: "transaction", xdr: built.xdr, submit: true }), tctx)).rejects.toMatchObject({
        code: "tx_auth_unsigned",
        details: { entries: 1 },
      });

      // The assistant's way out: the entry first (kind auth_entry), then the call that carries it.
      const auth = await prepare({ kind: "auth_entry", xdr: entry.toXDR("base64") });
      const { signed_entry_xdr } = (await auth.step.execute(owner.signer())).result as { signed_entry_xdr: string };
      const raw = new TransactionBuilder(new Account(owner.wallet.address, tc.chain.sequenceOf(owner.wallet.address)!.toString()), {
        fee: "100",
        networkPassphrase: Networks.TESTNET,
        timebounds: { minTime: 0, maxTime: nowSec() + 120 },
      })
        .addOperation(Operation.invokeContractFunction({ contract: DEMO, function: "tip", args, auth: [xdr.SorobanAuthorizationEntry.fromXDR(signed_entry_xdr, "base64")] }))
        .build();
      const assembled = assemble(raw, await tc.chain.simulate(raw)).toXDR();
      const { step } = await prepare({ kind: "transaction", xdr: assembled, submit: true });
      const usdc = tc.chain.trustlineOf(owner.wallet.address, "USDC")!.balance;
      expect(await step.execute(owner.signer())).toMatchObject({ status: "succeeded", result: { hash: txHashHex(assembled) } });
      expect(tc.chain.trustlineOf(owner.wallet.address, "USDC")!.balance).toBe(usdc - amount);
    } finally {
      offSim();
      offInvoke();
    }
  });

  it("warns when the new simulation fails, needs a restore or asks for more resources", async () => {
    const built = await ownerSorobanCall(tctx, { contract: DEMO, fn: "ping", args: [] });
    const cases: [SimulationSpec, string][] = [
      [{ error: "HostError: Error(Contract, #3)\n\nEvent log (newest first): ..." }, "The simulation failed (HostError: Error(Contract, #3)): submitting it now would fail"],
      [{ restore: true }, "Archived ledger entries must be restored before this transaction can run"],
      [{ minResourceFee: 80_000n }, `The resource fee (${DEFAULT_RESOURCE_FEE} stroops) is below what the simulation needs now (80000 stroops): it may fail on chain`],
    ];
    for (const [reply, warning] of cases) {
      const off = tc.chain.simulateCall(DEMO, "ping", reply);
      try {
        const { facts, step } = await prepare({ kind: "transaction", xdr: built.xdr });
        expect(step.warnings).toContain(warning);
        if ("error" in reply) expect(effectsOf(facts)).toMatchObject({ simulated: false, fullyDecoded: false });
      } finally {
        off();
      }
    }
  });

  it("refuses a Soroban transaction nobody assembled", async () => {
    const raw = buildContractCallTx({
      source: owner.wallet.address,
      sequence: tc.chain.sequenceOf(owner.wallet.address)!.toString(),
      contract: DEMO,
      fn: "ping",
      args: [],
      nowSec: nowSec(),
    });
    const input = parse({ kind: "transaction", xdr: raw.toXDR() });
    expect(() => signTool.requestFacts(input, tctx)).not.toThrow();
    await expect(signTool.resolve(input, tctx)).rejects.toMatchObject({ code: "tx_not_assembled" });
  });

  it("warns about a transaction without maxTime: never stale, nothing to release", async () => {
    const envelope = sourceTx([pay(funded())], { maxTime: 0 }).toXDR();
    const { step } = await prepare({ kind: "transaction", xdr: envelope });
    expect(step.warnings).toEqual([NO_EXPIRY_WARNING]);
    expect(NO_EXPIRY_WARNING).toBe("No expiry: pera will only ask, never auto-sign it");
    expect(step.staleAt).toBeNull();
    expect(step.summary).toContainEqual({ label: "Valid until", value: "no expiry" });
    expect((await step.execute(owner.signer())).unsubmitted).toEqual({ kind: "tx", hash: txHashHex(envelope), validUntil: null });
  });

  it("warns when it is not valid yet, sets other preconditions or needs another signer", async () => {
    const helper = funded();
    const later = nowSec() + 60;
    const tx = sourceTx([pay(funded()), Operation.payment({ destination: owner.wallet.address, asset: Asset.native(), amount: "1", source: helper })], {
      minTime: later,
      maxTime: later + 120,
    });
    const { step } = await prepare({ kind: "transaction", xdr: tx.toXDR() });
    expect(step.warnings).toEqual([`Not valid before ${iso(later)}`, `Also needs the signature of ${helper}: pera signs only for the owner`]);
    expect(step.summary).toContainEqual({ label: "Operations", value: `payment, payment (source ${helper})` });
    expect(step.summary).toContainEqual({ label: "Receives", value: `1 XLM from ${helper}`, href: stellarAccountUrl(helper) });

    const pinned = new TransactionBuilder(new Account(owner.wallet.address, tc.chain.sequenceOf(owner.wallet.address)!.toString()), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
      timebounds: { minTime: 0, maxTime: nowSec() + 120 },
      minAccountSequence: "1",
    })
      .addOperation(pay(funded()))
      .build();
    expect((await prepare({ kind: "transaction", xdr: pinned.toXDR() })).step.warnings).toEqual([
      "Preconditions beyond time bounds (minSeqNum): pera will only ask, never auto-sign it",
    ]);
  });

  it("refuses an expired transaction, also when it expires while waiting for the owner", async () => {
    const dest = funded();
    const expired = sourceTx([pay(dest)], { maxTime: nowSec() - 1 });
    await expect(signTool.resolve(parse({ kind: "transaction", xdr: expired.toXDR() }), tctx)).rejects.toMatchObject({ code: "tx_expired" });

    const short = sourceTx([pay(dest)], { maxTime: nowSec() + 10 });
    const { intent } = await signTool.resolve(parse({ kind: "transaction", xdr: short.toXDR() }), tctx);
    tc.clock.advance(11_000);
    await expect(signTool.build(intent, 0, [], tctx)).rejects.toMatchObject({ code: "tx_expired" });
  });

  it("refuses XDR that is not a testnet envelope or was changed after signing", async () => {
    const dest = funded();
    const facts = (envelopeXdr: string) => () => signTool.requestFacts(parse({ kind: "transaction", xdr: envelopeXdr }), tctx);
    const tx = sourceTx([pay(dest)]);
    const envelope = tx.toXDR();

    // Not base64, a truncated envelope, an auth entry instead of a transaction.
    expect(facts("not base64!")).toThrow(expect.objectContaining({ code: "invalid_xdr" }));
    expect(facts(Buffer.from(envelope, "base64").subarray(0, 40).toString("base64"))).toThrow(expect.objectContaining({ code: "invalid_xdr" }));
    expect(facts(addressEntry(owner.wallet.address, 0, call(DEMO, "ping", [])).toXDR("base64"))).toThrow(expect.objectContaining({ code: "invalid_xdr" }));

    // Signed by the owner for mainnet: the facts name that network (the policy denies it) and the
    // envelope is never resolved or built, as pera would only ever sign the testnet hash.
    const mainnet = TransactionBuilder.fromXDR(envelope, Networks.PUBLIC) as Transaction;
    mainnet.addSignature(owner.wallet.address, Buffer.from(owner.sign(hex(mainnet.hash())), "hex").toString("base64"));
    expect(effectsOf(facts(mainnet.toXDR())())).toMatchObject({ network: "stellar:pubnet", source: owner.wallet.address });
    await expect(signTool.resolve(parse({ kind: "transaction", xdr: mainnet.toXDR() }), tctx)).rejects.toMatchObject({ code: "invalid_xdr", message: expect.stringMatching(/another network/) });
    const futurenet = TransactionBuilder.fromXDR(envelope, Networks.FUTURENET) as Transaction;
    futurenet.addSignature(owner.wallet.address, Buffer.from(owner.sign(hex(futurenet.hash())), "hex").toString("base64"));
    expect(effectsOf(facts(futurenet.toXDR())())).toMatchObject({ network: "stellar:futurenet" });

    // The owner's signature copied onto another amount with the same source and sequence.
    const signed = parseTxEnvelope(attachSignature(envelope, owner.wallet.address, owner.sign(hex(tx.hash())))) as Transaction;
    const altered = sourceTx([pay(dest, "900")], { maxTime: Number(tx.timeBounds!.maxTime) });
    altered.addDecoratedSignature(signed.signatures[0]!);
    expect(facts(altered.toXDR())).toThrow(expect.objectContaining({ code: "invalid_xdr", message: expect.stringMatching(/changed after signing/) }));
    await expect(signTool.resolve(parse({ kind: "transaction", xdr: altered.toXDR() }), tctx)).rejects.toMatchObject({ code: "invalid_xdr" });
  });
});

describe("sign transaction: fee bumps", () => {
  it("paid by the owner: signs the inner transaction, then the fee bump, and submits it", async () => {
    const dest = funded();
    const inner = sourceTx([pay(dest)]);
    const fb = TransactionBuilder.buildFeeBumpTransaction(owner.wallet.address, "200", inner, Networks.TESTNET);
    const { facts, step } = await prepare({ kind: "transaction", xdr: fb.toXDR(), submit: true });
    expect(effectsOf(facts)).toMatchObject({ source: owner.wallet.address, feeSource: owner.wallet.address, declaredFee: "400" });
    expect(step.summary).toContainEqual({ label: "Fee", value: "up to 0.00004 XLM" });
    expect(step.warnings).toEqual([]);

    const xlm = tc.chain.xlmOf(owner.wallet.address)!;
    const signer = owner.signer();
    const outcome = await step.execute(signer);
    expect(signer.requests).toHaveLength(2);
    expect(signer.requests[0]).toEqual({ kind: "tx", xdr: inner.toXDR(), hashHex: hex(inner.hash()) });
    const outer = txRequest(signer.requests[1]);
    expect(outer.hashHex).toBe(txHashHex(outer.xdr));
    const wrapped = parseTxEnvelope(outer.xdr) as FeeBumpTransaction;
    expect(wrapped).toBeInstanceOf(FeeBumpTransaction);
    expect(wrapped.innerTransaction.signatures).toHaveLength(1);
    expect(outcome).toMatchObject({ status: "succeeded", chainTxs: [{ hash: outer.hashHex, kind: "sign_tx", status: "succeeded" }], result: { hash: outer.hashHex } });
    // 1 XLM plus the fee bump's charged fee (base fee for the operation and the bump).
    expect(tc.chain.xlmOf(owner.wallet.address)).toBe(xlm - XLM - 200n);
    expect(tc.chain.xlmOf(dest)).toBe(FRIENDBOT_STROOPS + XLM);
  });

  it("paid by someone else: returns it signed by the owner; once the fee source signs, pera can submit it", async () => {
    const sponsor = await tc.createOwner();
    const dest = funded();
    const inner = sourceTx([pay(dest)]);
    const fb = TransactionBuilder.buildFeeBumpTransaction(sponsor.wallet.address, "200", inner, Networks.TESTNET);
    // The sponsor signed first: that signature covers the unsigned inner transaction and cannot survive.
    const early = attachSignature(fb.toXDR(), sponsor.wallet.address, sponsor.sign(txHashHex(fb.toXDR())));
    const { facts, step } = await prepare({ kind: "transaction", xdr: early });
    expect(effectsOf(facts)).toMatchObject({ source: owner.wallet.address, feeSource: sponsor.wallet.address, innerFee: "100" });
    // The owner's own exposure first: the signed inner transaction can be submitted without the bump.
    expect(step.summary).toContainEqual({
      label: "Fee",
      value: `up to 0.00001 XLM from you if the signed inner transaction is submitted on its own; with the fee bump, ${sponsor.wallet.address} pays up to 0.00004 XLM`,
    });
    expect(step.warnings).toEqual([`The fee source ${sponsor.wallet.address} still has to sign the fee bump after you: pera returns it signed by you and does not submit it`]);

    const submissions = tc.chain.submissions.length;
    const signer = owner.signer();
    const outcome = await step.execute(signer);
    expect(signer.requests).toEqual([{ kind: "tx", xdr: inner.toXDR(), hashHex: hex(inner.hash()) }]);
    const result = outcome.result as { signed_xdr: string; hash: string; inner_hash: string };
    const returned = parseTxEnvelope(result.signed_xdr) as FeeBumpTransaction;
    expect(returned.signatures).toHaveLength(0);
    expect(returned.innerTransaction.signatures).toHaveLength(1);
    expect(result.hash).toBe(txHashHex(result.signed_xdr));
    expect(result.hash).not.toBe(hex(fb.hash()));
    expect(result.inner_hash).toBe(hex(inner.hash()));
    expect(outcome.unsubmitted).toEqual({ kind: "tx", hash: result.hash, validUntil: iso(Number(inner.timeBounds!.maxTime)) });
    expect(tc.chain.submissions).toHaveLength(submissions);

    const complete = attachSignature(result.signed_xdr, sponsor.wallet.address, sponsor.sign(result.hash));
    const again = await prepare({ kind: "transaction", xdr: complete, submit: true });
    expect(again.step.warnings).toEqual([]);
    const paid = tc.chain.xlmOf(sponsor.wallet.address)!;
    const second = owner.signer();
    const landed = await again.step.execute(second);
    // The owner's signature is deterministic: signing again changes nothing and the sponsor's holds.
    expect(second.requests).toHaveLength(1);
    expect(landed).toMatchObject({ status: "succeeded", chainTxs: [{ hash: result.hash, kind: "sign_tx" }], result: { hash: result.hash } });
    expect(tc.chain.xlmOf(dest)).toBe(FRIENDBOT_STROOPS + XLM);
    expect(tc.chain.xlmOf(sponsor.wallet.address)).toBe(paid - 200n);
  });

  it("refuses to submit a fee bump whose fee source still has to sign after the owner", async () => {
    const sponsor = await tc.createOwner();
    const inner = sourceTx([pay(funded())]);
    const fb = TransactionBuilder.buildFeeBumpTransaction(sponsor.wallet.address, "200", inner, Networks.TESTNET);
    const early = attachSignature(fb.toXDR(), sponsor.wallet.address, sponsor.sign(txHashHex(fb.toXDR())));
    for (const envelope of [fb.toXDR(), early]) {
      await expect(signTool.resolve(parse({ kind: "transaction", xdr: envelope, submit: true }), tctx)).rejects.toMatchObject({
        code: "fee_bump_needs_fee_source",
        details: { feeSource: sponsor.wallet.address },
      });
    }
  });

  it("a fee bump around an inner transaction the owner signed for another network names that network", async () => {
    const inner = sourceTx([pay(funded())]);
    const mainnet = TransactionBuilder.fromXDR(inner.toXDR(), Networks.PUBLIC) as Transaction;
    mainnet.addSignature(owner.wallet.address, Buffer.from(owner.sign(hex(mainnet.hash())), "hex").toString("base64"));
    const signedElsewhere = TransactionBuilder.fromXDR(mainnet.toXDR(), Networks.TESTNET) as Transaction;
    const fb = TransactionBuilder.buildFeeBumpTransaction(owner.wallet.address, "200", signedElsewhere, Networks.TESTNET);
    expect(effectsOf(signTool.requestFacts(parse({ kind: "transaction", xdr: fb.toXDR() }), tctx))).toMatchObject({ network: "stellar:pubnet" });
    await expect(signTool.resolve(parse({ kind: "transaction", xdr: fb.toXDR() }), tctx)).rejects.toMatchObject({
      code: "invalid_xdr",
      message: expect.stringMatching(/^The inner transaction carries a signature/),
    });
  });

  it("a fee bump whose fee source signed another network's hash names that network; a changed one is invalid", async () => {
    const sponsor = await tc.createOwner();
    const fb = TransactionBuilder.buildFeeBumpTransaction(sponsor.wallet.address, "200", sourceTx([pay(funded())]), Networks.TESTNET);
    const mainnet = TransactionBuilder.fromXDR(fb.toXDR(), Networks.PUBLIC) as FeeBumpTransaction;
    mainnet.addSignature(sponsor.wallet.address, Buffer.from(sponsor.sign(hex(mainnet.hash())), "hex").toString("base64"));
    expect(effectsOf(signTool.requestFacts(parse({ kind: "transaction", xdr: mainnet.toXDR() }), tctx))).toMatchObject({ network: "stellar:pubnet" });
    await expect(signTool.resolve(parse({ kind: "transaction", xdr: mainnet.toXDR() }), tctx)).rejects.toMatchObject({ code: "invalid_xdr", message: expect.stringMatching(/fee bump/) });

    // The fee source's signature over a different fee bump verifies on no network.
    const other = TransactionBuilder.buildFeeBumpTransaction(sponsor.wallet.address, "300", sourceTx([pay(funded())]), Networks.TESTNET);
    other.addDecoratedSignature(mainnet.signatures[0]!);
    expect(() => signTool.requestFacts(parse({ kind: "transaction", xdr: other.toXDR() }), tctx)).toThrow(
      expect.objectContaining({ code: "invalid_xdr", message: expect.stringMatching(/fee bump/) }),
    );
  });
});

describe("sign auth_entry", () => {
  it("signs the owner's entry until latest + 60 and the chain accepts it in another account's transaction", async () => {
    const amount = 1_000_000n;
    const latest = tc.chain.currentLedger().sequence;
    const entryXdr = addressEntry(owner.wallet.address, 0, tipTree(owner.wallet.address, amount)).toXDR("base64");
    const input = parse({ kind: "auth_entry", xdr: entryXdr });

    expect(effectsOf(signTool.requestFacts(input, tctx))).toMatchObject({ kind: "auth_entry", source: owner.wallet.address, authExpirations: [0] });
    const { intent, facts } = await signTool.resolve(input, tctx);
    expect(intent).toEqual({ kind: "auth_entry", xdr: entryXdr });
    expect(signTool.steps(intent)).toEqual(["auth_entry"]);
    expect(signTool.cardTitle(intent)).toBe("Sign an authorization");
    expect(effectsOf(facts)).toMatchObject({ kind: "auth_entry", source: owner.wallet.address, authExpirations: [latest + 60], fullyDecoded: true });
    expect(effectsOf(facts).outflows).toEqual([{ asset: USDC.sac, amount: "1000000", counterparty: DEMO, source: "auth_tree", verifiedSac: true }]);

    const step = await signTool.build(intent, 0, [], tctx);
    expect(step).toMatchObject({ label: "auth_entry", staleAt: tc.clock.now() + 60 * 5_000, warnings: [] });
    expect(step.summary).toEqual([
      { label: "Authorizes", value: `tip on ${DEMO} and 1 nested call(s)`, href: stellarContractUrl(DEMO) },
      { label: "Signer", value: owner.wallet.address, href: stellarAccountUrl(owner.wallet.address) },
      { label: "Sends", value: `0.1 USDC to ${DEMO}`, href: stellarContractUrl(DEMO) },
      { label: "Valid until", value: `ledger ${latest + 60} (about 5 min)` },
    ]);

    const signer = owner.signer();
    const outcome = await step.execute(signer);
    const payload = authEntryPayload(entryXdr, latest + 60);
    expect(signer.requests).toEqual([{ kind: "auth_entry", preimageXdr: payload.preimageXdr, hashHex: payload.hashHex, validUntilLedger: latest + 60, entryXdr }]);
    expect(outcome).toMatchObject({ status: "succeeded", chainTxs: [], unsubmitted: { kind: "auth_entry", hash: null, validUntil: null } });
    const result = outcome.result as { signed_entry_xdr: string; valid_until_ledger: number };
    expect(result.valid_until_ledger).toBe(latest + 60);

    // A relayer submits the call carrying the signed entry; the chain checks it against the testnet preimage.
    const relayer = await tc.createOwner();
    const offInvoke = tc.chain.onInvoke(DEMO, "tip", () => ({ transfers: [{ token: USDC.sac, from: owner.wallet.address, to: DEMO, amount }] }));
    try {
      const raw = new TransactionBuilder(new Account(relayer.wallet.address, tc.chain.sequenceOf(relayer.wallet.address)!.toString()), {
        fee: "100",
        networkPassphrase: Networks.TESTNET,
        timebounds: { minTime: 0, maxTime: nowSec() + 60 },
      })
        .addOperation(
          Operation.invokeContractFunction({
            contract: DEMO,
            function: "tip",
            args: [addr(owner.wallet.address), i128(amount)],
            auth: [xdr.SorobanAuthorizationEntry.fromXDR(result.signed_entry_xdr, "base64")],
          }),
        )
        .build();
      const assembled = assemble(raw, await tc.chain.simulate(raw)).toXDR();
      const relayed = attachSignature(assembled, relayer.wallet.address, relayer.sign(txHashHex(assembled)));
      const usdc = tc.chain.trustlineOf(owner.wallet.address, "USDC")!.balance;
      expect(await tc.chain.submit(relayed)).toMatchObject({ status: "success" });
      expect(tc.chain.trustlineOf(owner.wallet.address, "USDC")!.balance).toBe(usdc - amount);
    } finally {
      offInvoke();
    }
  });

  it("keeps the entry's own expiration, capped at latest + 120", async () => {
    const latest = tc.chain.currentLedger().sequence;
    const tree = call(DEMO, "ping", [str("hi")]);
    const near = await prepare({ kind: "auth_entry", xdr: addressEntry(owner.wallet.address, latest + 30, tree).toXDR("base64") });
    expect(effectsOf(near.facts).authExpirations).toEqual([latest + 30]);
    expect(near.step.warnings).toEqual([]);
    expect(near.step.staleAt).toBe(tc.clock.now() + 30 * 5_000);
    expect(near.step.summary).toEqual([
      { label: "Authorizes", value: `ping on ${DEMO}`, href: stellarContractUrl(DEMO) },
      { label: "Signer", value: owner.wallet.address, href: stellarAccountUrl(owner.wallet.address) },
      { label: "Valid until", value: `ledger ${latest + 30} (about 3 min)` },
    ]);

    const far = await prepare({ kind: "auth_entry", xdr: addressEntry(owner.wallet.address, latest + 500, tree).toXDR("base64") });
    expect(effectsOf(far.facts).authExpirations).toEqual([latest + 120]);
    expect(far.step.warnings).toEqual([`The entry asked to stay valid until ledger ${latest + 500}; pera signs it until ledger ${latest + 120}`]);
    const signer = owner.signer();
    await far.step.execute(signer);
    expect(signer.requests[0]).toMatchObject({ kind: "auth_entry", validUntilLedger: latest + 120 });
  });

  it("shows an allowance the entry grants", async () => {
    const until = tc.chain.currentLedger().sequence + 100;
    const tree = call(DEMO, "subscribe", [addr(owner.wallet.address)], [call(USDC.sac, "approve", [addr(owner.wallet.address), addr(DEMO), i128(2_000_000n), u32(until)])]);
    const { facts, step } = await prepare({ kind: "auth_entry", xdr: addressEntry(owner.wallet.address, 0, tree).toXDR("base64") });
    expect(effectsOf(facts).allowances).toEqual([{ asset: USDC.sac, spender: DEMO, amount: "2000000", expirationLedger: until, source: "auth_tree", verifiedSac: true }]);
    expect(step.summary).toContainEqual({ label: "Approves", value: `0.2 USDC for ${DEMO} until ledger ${until}`, href: stellarContractUrl(DEMO) });
  });

  it("signs CAP-71 v2 address credentials", async () => {
    const entryXdr = addressEntry(owner.wallet.address, 0, call(DEMO, "ping", [str("v2")]), true).toXDR("base64");
    const { step } = await prepare({ kind: "auth_entry", xdr: entryXdr });
    const signer = owner.signer();
    const outcome = await step.execute(signer);
    const signed = xdr.SorobanAuthorizationEntry.fromXDR((outcome.result as { signed_entry_xdr: string }).signed_entry_xdr, "base64");
    if (signed.credentials.type !== "sorobanCredentialsAddressV2") throw new Error("expected v2 credentials");
    const [sig] = scValToNative(signed.credentials.addressV2.signature) as { public_key: Uint8Array; signature: Uint8Array }[];
    expect(verifySignature(owner.wallet.address, signer.requests[0]!.hashHex, sig!.signature)).toBe(true);
  });

  it("refuses entries the owner cannot sign", async () => {
    const latest = tc.chain.currentLedger().sequence;
    const tree = call(DEMO, "ping", [str("x")]);
    const other = funded();
    const resolve = (entry: xdr.SorobanAuthorizationEntry) => signTool.resolve(parse({ kind: "auth_entry", xdr: entry.toXDR("base64") }), tctx);
    await expect(resolve(addressEntry(other, 0, tree))).rejects.toMatchObject({ code: "auth_entry_not_owner", details: { address: other } });
    await expect(resolve(bySourceAccount(tree))).rejects.toMatchObject({ code: "auth_entry_source_account" });
    await expect(resolve(byDelegates(owner.wallet.address, 0, other, null, tree))).rejects.toMatchObject({ code: "auth_entry_unsupported" });
    await expect(resolve(addressEntry(owner.wallet.address, latest, tree))).rejects.toMatchObject({ code: "auth_entry_expired" });

    const facts = (entryXdr: string) => () => signTool.requestFacts(parse({ kind: "auth_entry", xdr: entryXdr }), tctx);
    expect(facts("not base64!")).toThrow(expect.objectContaining({ code: "invalid_xdr" }));
    expect(facts(sourceTx([pay(other)]).toXDR())).toThrow(expect.objectContaining({ code: "invalid_xdr" }));
  });

  it("refuses an entry whose own expiration passes while waiting for the owner", async () => {
    const latest = tc.chain.currentLedger().sequence;
    const { intent } = await signTool.resolve(parse({ kind: "auth_entry", xdr: addressEntry(owner.wallet.address, latest + 2, call(DEMO, "ping", [])).toXDR("base64") }), tctx);
    tc.clock.advance(15_000);
    await expect(signTool.build(intent, 0, [], tctx)).rejects.toMatchObject({ code: "auth_entry_expired" });
  });
});

describe("sign message", () => {
  it("signs a SEP-53 message and returns a signature anyone can verify", async () => {
    const message = "I, the owner, agree to the terms ✓ ğüşıöç";
    const { requestFacts, intent, facts, step } = await prepare({ kind: "message", message });
    expect(requestFacts).toEqual({ tool: "sign", kind: "message", message });
    expect(facts).toEqual(requestFacts);
    expect(intent).toEqual({ kind: "message", message });
    expect(signTool.steps(intent)).toEqual(["message"]);
    expect(signTool.cardTitle(intent)).toBe("Sign a message");
    expect(step).toMatchObject({ label: "message", staleAt: null, warnings: [], effects: { kind: "message", message, source: null, outflows: [] } });
    expect(step.summary).toEqual([
      { label: "Message", value: message },
      { label: "Signer", value: owner.wallet.address, href: stellarAccountUrl(owner.wallet.address) },
      { label: "Format", value: "SEP-53 signed message" },
    ]);

    const signer = owner.signer();
    const outcome = await step.execute(signer);
    const hashHex = sep53HashHex(message);
    expect(signer.requests).toEqual([{ kind: "message", message, hashHex }]);
    const result = outcome.result as { signature: string; public_key: string; hash: string };
    expect(result).toEqual({ signature: expect.any(String), public_key: owner.wallet.address, hash: hashHex });
    expect(Buffer.from(result.signature, "base64")).toHaveLength(64);
    expect(verifySep53(owner.wallet.address, message, result.signature)).toBe(true);
    expect(outcome).toMatchObject({ status: "succeeded", chainTxs: [], unsubmitted: { kind: "message", hash: null, validUntil: null } });
  });

  it("refuses a signature that is not the owner's", async () => {
    const stranger = await tc.createOwner({ fund: false });
    const { step } = await prepare({ kind: "message", message: "hello" });
    const wrong: StepSigner = { mode: "ask", sign: async (r) => normaliseSignature(stranger.sign(r.hashHex)) };
    await expect(step.execute(wrong)).rejects.toMatchObject({ code: "bad_signature" });
  });

  it("has one step only", async () => {
    const { intent } = await signTool.resolve(parse({ kind: "message", message: "hello" }), tctx);
    await expect(signTool.build(intent, 1, [], tctx)).rejects.toMatchObject({ code: "invalid_step" });
  });
});

describe("sign and the policy", () => {
  const request = (raw: Record<string, unknown>) => evaluate({ ...evalContext(owner), phase: "request", tool: "sign", facts: signTool.requestFacts(parse(raw), tctx) });

  it("denies what the fixed rules forbid from the request facts alone, in any mode", () => {
    const dest = funded();
    const stranger = funded();
    expect(request({ kind: "message", message: "pera: register 0xabc" })).toMatchObject({ verdict: "deny", rule: "pera_message" });
    expect(request({ kind: "message", message: "  PERA: login" })).toMatchObject({ verdict: "deny", rule: "pera_message" });
    expect(request({ kind: "message", message: "hello pera" })).toEqual({ verdict: "continue" });
    expect(request({ kind: "transaction", xdr: sourceTx([Operation.setOptions({ homeDomain: "evil.example" })]).toXDR() })).toMatchObject({
      verdict: "deny",
      rule: "forbidden_op",
    });
    expect(request({ kind: "transaction", xdr: sourceTx([Operation.accountMerge({ destination: dest })]).toXDR() })).toMatchObject({ verdict: "deny", rule: "forbidden_op" });
    expect(request({ kind: "transaction", xdr: sourceTx([Operation.manageData({ name: "pera.grant", value: "x" })]).toXDR() })).toMatchObject({
      verdict: "deny",
      rule: "pera_data_key",
    });
    expect(request({ kind: "transaction", xdr: sourceTx([pay(dest)], { source: stranger }).toXDR() })).toMatchObject({ verdict: "deny", rule: "source_not_owner" });
    const strangerFeeBump = TransactionBuilder.buildFeeBumpTransaction(owner.wallet.address, "200", sourceTx([pay(dest)], { source: stranger }), Networks.TESTNET);
    expect(request({ kind: "transaction", xdr: strangerFeeBump.toXDR() })).toMatchObject({ verdict: "deny", rule: "source_not_owner" });
    expect(request({ kind: "auth_entry", xdr: addressEntry(stranger, 0, call(DEMO, "ping", [])).toXDR("base64") })).toMatchObject({ verdict: "deny", rule: "source_not_owner" });
    // Signed by the owner over the public network's hash: only the signature names the network.
    const mainnet = TransactionBuilder.fromXDR(sourceTx([pay(dest)]).toXDR(), Networks.PUBLIC) as Transaction;
    mainnet.addSignature(owner.wallet.address, Buffer.from(owner.sign(hex(mainnet.hash())), "hex").toString("base64"));
    expect(request({ kind: "transaction", xdr: mainnet.toXDR() })).toMatchObject({ verdict: "deny", rule: "network_not_testnet", reason: expect.stringMatching(/stellar:pubnet/) });
    // 11 XLM leave the wallet; the default policy allows 10 per call.
    expect(request({ kind: "transaction", xdr: sourceTx([pay(dest, "11")]).toXDR() })).toMatchObject({ verdict: "deny", rule: "cap.per_call" });
    expect(request({ kind: "transaction", xdr: sourceTx([pay(dest)]).toXDR() })).toEqual({ verdict: "continue" });
  });

  it("asks without a grant, and pera's own key signs nothing", async () => {
    const { facts, step } = await prepare({ kind: "transaction", xdr: sourceTx([pay(funded())]).toXDR() });
    expect(evaluate({ ...evalContext(owner), phase: "effects", tool: "sign", facts, steps: [{ effects: step.effects }] })).toMatchObject({ verdict: "ask", rule: "no_grant" });
    expect(tc.privy.rawSignCount).toBe(0);
  });

  it("with sign on auto: allows a short-lived payment and a message, asks for a transaction without maxTime", async () => {
    const grantee = await tc.createOwner();
    const payee = funded();
    const { caller } = await tc.createAgent(grantee.userId);
    await activateTestGrant(tc, grantee, { autoTools: ["sign"], agentTokenHashes: [caller.tokenHash], policy: { ...deploymentDefaultPolicy(tc.ctx), payPayees: [payee] } });
    const gctx = toolContext(grantee, await loadPolicy(tc.ctx, grantee.userId));
    const decide = async (raw: Record<string, unknown>) => {
      const { facts, step } = await prepare(raw, gctx);
      return evaluate({
        owner: grantee.wallet.address,
        policy: gctx.policy,
        grant: await loadGrantState(tc.ctx, grantee.userId),
        chain: await readChainState(tc.ctx, grantee.wallet),
        caller: caller.tokenHash,
        usage: await loadUsage(tc.ctx, grantee.userId),
        now: tc.clock.now(),
        registry: tc.ctx.registry,
        phase: "effects",
        tool: "sign",
        facts,
        steps: [{ effects: step.effects }],
      });
    };
    const payment = (maxTime: number) => sourceTx([pay(payee)], { source: grantee.wallet.address, maxTime }).toXDR();
    expect(await decide({ kind: "transaction", xdr: payment(nowSec() + 120) })).toMatchObject({ verdict: "allow", rule: "grant_allow" });
    expect(await decide({ kind: "transaction", xdr: payment(0) })).toMatchObject({ verdict: "ask", rule: "max_time_missing" });
    expect(await decide({ kind: "message", message: "I agree" })).toMatchObject({ verdict: "allow", rule: "grant_allow" });
  });

  describe("fee bumps: the owner's exposure is the inner transaction's fee", () => {
    /** A fee bump around `inner` paid by `feeSource`, its outer fee then set by hand: an assistant can send any envelope. */
    function feeBump(inner: Transaction, feeSource: string, outerFee: bigint): string {
      const wire = TransactionBuilder.buildFeeBumpTransaction(feeSource, inner.fee, inner, Networks.TESTNET).toEnvelope().toXdrObject();
      if (wire.type !== 5) throw new Error("expected a fee bump envelope");
      wire.feeBump.tx.fee = outerFee;
      return xdr.TransactionEnvelope.fromXdrObject(wire).toXDR("base64");
    }

    /** An owner with sign on auto, allowed to pay `payee`; decide() runs the real tool and evaluate() as runTool does. */
    async function grantee() {
      const o = await tc.createOwner();
      const sponsor = await tc.createOwner();
      const payee = funded();
      const { caller } = await tc.createAgent(o.userId);
      await activateTestGrant(tc, o, { autoTools: ["sign"], agentTokenHashes: [caller.tokenHash], policy: { ...deploymentDefaultPolicy(tc.ctx), payPayees: [payee] } });
      const gctx = toolContext(o, await loadPolicy(tc.ctx, o.userId));
      const context = async (): Promise<EvaluateContext> => ({
        owner: o.wallet.address,
        policy: gctx.policy,
        grant: await loadGrantState(tc.ctx, o.userId),
        chain: await readChainState(tc.ctx, o.wallet),
        caller: caller.tokenHash,
        usage: await loadUsage(tc.ctx, o.userId),
        now: tc.clock.now(),
        registry: tc.ctx.registry,
      });
      /** Phase request without and with the grant, then phase effects under the grant (auto). */
      const decide = async (envelope: string) => {
        const raw = { kind: "transaction", xdr: envelope };
        const requestFacts = signTool.requestFacts(parse(raw), gctx);
        const request = [
          evaluate({ ...evalContext(o, gctx.policy), phase: "request", tool: "sign", facts: requestFacts }),
          evaluate({ ...(await context()), phase: "request", tool: "sign", facts: requestFacts }),
        ];
        const { facts, step } = await prepare(raw, gctx);
        const effects = evaluate({ ...(await context()), phase: "effects", tool: "sign", facts, steps: [{ effects: step.effects }] });
        return { request, effects, facts, step };
      };
      /** An unsigned 1-stroop payment to the payee declaring `fee`, valid 2 minutes. */
      const payment = (fee: string): Transaction =>
        new TransactionBuilder(new Account(o.wallet.address, tc.chain.sequenceOf(o.wallet.address)!.toString()), {
          fee,
          networkPassphrase: Networks.TESTNET,
          timebounds: { minTime: 0, maxTime: nowSec() + 120 },
        })
          .addOperation(pay(payee, "0.0000001"))
          .build();
      const outflowsOf = (facts: RequestFacts, effects: DecodedEffects) => callOutflows({ tool: "sign", owner: o.wallet.address, facts, steps: [{ effects }], registry: tc.ctx.registry });
      return { o, sponsor: sponsor.wallet.address, gctx, decide, payment, outflowsOf };
    }

    it("paid by another account: an inner fee above the cap is denied in both modes", async () => {
      const g = await grantee();
      // 400 XLM of inner fee behind a 200-stroop bump: the owner pays it if the inner transaction is sent alone.
      const { request, effects, facts, step } = await g.decide(feeBump(g.payment("4000000000"), g.sponsor, 200n));
      for (const d of [...request, effects]) expect(d).toMatchObject({ verdict: "deny", rule: "cap.per_call" });
      expect(g.outflowsOf(facts, step.effects)).toEqual({ [XLM_SAC]: 4_000_000_001n });
    });

    it("paid by another account: auto asks for an inner fee above the classic bound, and the card shows it", async () => {
      const g = await grantee();
      const { request, effects, step } = await g.decide(feeBump(g.payment("50000000"), g.sponsor, 200n));
      expect(request).toEqual([{ verdict: "continue" }, { verdict: "continue" }]);
      expect(effects).toMatchObject({ verdict: "ask", rule: "fee_too_high", reason: expect.stringContaining("inner transaction") });
      expect(step.summary).toContainEqual({ label: "Fee", value: `up to 5 XLM from you if the signed inner transaction is submitted on its own; with the fee bump, ${g.sponsor} pays up to 0.00002 XLM` });
      // An ordinary inner fee is still allowed.
      expect((await g.decide(feeBump(g.payment("100"), g.sponsor, 200n))).effects).toMatchObject({ verdict: "allow", rule: "grant_allow" });
    });

    it("paid by another account: an inflated Soroban resource fee is capped, and bounded by the simulation in auto", async () => {
      const g = await grantee();
      /** The owner's assembled DEMO ping with its resource fee raised by hand. */
      const inflated = async (resourceFee: bigint): Promise<Transaction> => {
        const built = await ownerSorobanCall(g.gctx, { contract: DEMO, fn: "ping", args: [] });
        const wire = xdr.TransactionEnvelope.fromXDR(built.xdr, "base64").toXdrObject();
        if (wire.type !== 2 || wire.v1.tx.ext.v !== 1) throw new Error("expected an assembled Soroban transaction");
        wire.v1.tx.ext.sorobanData.resourceFee = resourceFee;
        wire.v1.tx.fee = Number(resourceFee + 100n);
        return TransactionBuilder.fromXDR(xdr.TransactionEnvelope.fromXdrObject(wire).toXDR("base64"), Networks.TESTNET) as Transaction;
      };
      const capped = await g.decide(feeBump(await inflated(500_000_000n), g.sponsor, 200n));
      for (const d of [...capped.request, capped.effects]) expect(d).toMatchObject({ verdict: "deny", rule: "cap.per_call" });

      // Below the cap, above twice the simulated fee.
      const bounded = await g.decide(feeBump(await inflated(3n * DEFAULT_RESOURCE_FEE), g.sponsor, 200n));
      expect(effectsOf(bounded.facts)).toMatchObject({ simulatedFee: String(DEFAULT_RESOURCE_FEE + 100n), innerFee: String(3n * DEFAULT_RESOURCE_FEE + 100n) });
      expect(bounded.effects).toMatchObject({ verdict: "ask", rule: "fee_too_high" });
    });

    it("paid by the owner: the larger of both fees counts, never their sum, and the inner one is bounded too", async () => {
      const g = await grantee();
      const capped = await g.decide(feeBump(g.payment("4000000000"), g.o.wallet.address, 400n));
      for (const d of [...capped.request, capped.effects]) expect(d).toMatchObject({ verdict: "deny", rule: "cap.per_call" });

      const bounded = await g.decide(feeBump(g.payment("5000"), g.o.wallet.address, 400n));
      expect(g.outflowsOf(bounded.facts, bounded.step.effects)).toEqual({ [XLM_SAC]: 5001n });
      expect(bounded.effects).toMatchObject({ verdict: "ask", rule: "fee_too_high" });
      expect(bounded.step.summary).toContainEqual({ label: "Fee", value: "up to 0.0005 XLM" });
    });
  });

  it("the authorization's real expiration reaches the policy: past the grant's end it asks", async () => {
    const grantee = await tc.createOwner({ usdc: "10000000" });
    const { caller } = await tc.createAgent(grantee.userId);
    // The grant ends in 2 minutes (24 ledgers); a default signature lasts 60 ledgers.
    await activateTestGrant(tc, grantee, { autoTools: ["sign"], agentTokenHashes: [caller.tokenHash], expiresInMs: 120_000 });
    const gctx = toolContext(grantee, await loadPolicy(tc.ctx, grantee.userId));
    const decide = async (expiration: number) => {
      const entryXdr = addressEntry(grantee.wallet.address, expiration, tipTree(grantee.wallet.address, 1_000n)).toXDR("base64");
      const { facts, step } = await prepare({ kind: "auth_entry", xdr: entryXdr }, gctx);
      return evaluate({
        owner: grantee.wallet.address,
        policy: gctx.policy,
        grant: await loadGrantState(tc.ctx, grantee.userId),
        chain: await readChainState(tc.ctx, grantee.wallet),
        caller: caller.tokenHash,
        usage: await loadUsage(tc.ctx, grantee.userId),
        now: tc.clock.now(),
        registry: tc.ctx.registry,
        phase: "effects",
        tool: "sign",
        facts,
        steps: [{ effects: step.effects }],
      });
    };
    const latest = tc.chain.currentLedger().sequence;
    expect(await decide(0)).toMatchObject({ verdict: "ask", rule: "auth_expiration_too_far" });
    expect(await decide(latest + 20)).toMatchObject({ verdict: "allow", rule: "grant_allow" });
  });
});
