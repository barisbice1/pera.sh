import { LEDGER_SECONDS, STELLAR_NETWORK, USDC } from "@pera/core/constants";
import { stellarContractUrl } from "@pera/core/explorer";
import { getApproval, getOperation, listSpendByOperation } from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { evaluate, type Policy, type RequestFacts } from "@pera/policy";
import { authEntryPayload, txHashHex } from "@pera/stellar";
import { addr, byDelegates, bySourceAccount, call, event, i128, simulation, str, sym } from "@pera/stellar/testing";
import { Address, Keypair, StrKey, rpc, xdr, type Operation, type Transaction } from "@stellar/stellar-sdk";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApprovalsService } from "../services/approvals";
import { deploymentDefaultPolicy, loadGrantState, loadPolicy, loadUsage, readChainState } from "../services/loaders";
import { createOperationsService } from "../services/operations";
import { UNKNOWN_MESSAGE } from "../services/pipeline";
import { createSigningService } from "../services/signing";
import {
  DEFAULT_RESOURCE_FEE,
  TEST_DEMO_CONTRACT_ID,
  activateTestGrant,
  buildTestContext,
  contractSpecOf,
  fakeServices,
  recordingEvents,
  sacApproveEvent,
  sacTransferEvent,
  type SimulationReply,
  type TestContext,
  type TestOwner,
} from "../testing";
import { shortId } from "./sign-card";
import { ownerSorobanCall } from "./steps";
import type { BuiltStep, ToolContext, ToolRegistry } from "./types";
import { callableFunctions, writeTool } from "./write";
import { ownerAuthStep } from "./write-auth";
import { withReturnValue } from "./write-call";

const DEMO = TEST_DEMO_CONTRACT_ID;
/** A contract nobody put on the write allowlist. */
const STRANGER_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 0x42));
/** A contract whose spec only has host functions. */
const HOST_ONLY_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 0x43));
const TIP = 5_000_000n;

/** The demo contract's interface: ping(note) -> string, tip(from, amount); the constructor is not callable. */
const DEMO_SPEC = contractSpecOf([
  { name: "ping", inputs: [{ name: "note", type: "string" }], output: "string" },
  { name: "tip", inputs: [{ name: "from", type: "address" }, { name: "amount", type: "i128" }] },
  { name: "__constructor", inputs: [{ name: "admin", type: "address" }] },
]);

let tc: TestContext;
let owner: TestOwner;
let tctx: ToolContext;
const cleanup: (() => void)[] = [];

beforeAll(async () => {
  tc = await buildTestContext();
  owner = await tc.createOwner({ usdc: "100000000" });
  tctx = toolContext(owner, deploymentDefaultPolicy(tc.ctx));
  tc.chain.registerContractSpec(DEMO, DEMO_SPEC);
  tc.chain.registerContractSpec(HOST_ONLY_CONTRACT, contractSpecOf([{ name: "__constructor" }]));
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => tc?.close());
afterEach(() => cleanup.splice(0).forEach((off) => off()));

function toolContext(o: TestOwner, policy: Policy): ToolContext {
  return { app: tc.ctx, owner: o.wallet, operationId: "op-write", policy, signal: new AbortController().signal };
}

const parse = (raw: Record<string, unknown>) => writeTool.input.parse({ reason: "test", ...raw });
const tipArgs = (from: string, amount: bigint = TIP) => ({ from, amount: amount.toString() });

async function prepare(raw: Record<string, unknown>, ctx: ToolContext = tctx): Promise<{ requestFacts: RequestFacts; facts: RequestFacts; step: BuiltStep }> {
  const input = parse(raw);
  const requestFacts = writeTool.requestFacts(input, ctx);
  const { intent, facts } = await writeTool.resolve(input, ctx);
  return { requestFacts, facts, step: await writeTool.build(intent, 0, [], ctx) };
}

const tipTree = (from: string, amount: bigint): xdr.SorobanAuthorizedInvocation =>
  call(DEMO, "tip", [addr(from), i128(amount)], [call(USDC.sac, "transfer", [addr(from), addr(DEMO), i128(amount)])]);

let nonce = 5_000n;
/** An unsigned address-credential entry with a fresh nonce (the chain accepts each nonce once). */
function addressEntry(address: string, root: xdr.SorobanAuthorizedInvocation): xdr.SorobanAuthorizationEntry {
  const creds = new xdr.SorobanAddressCredentials({ address: new Address(address).toScAddress(), nonce: nonce++, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() });
  return new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(creds), rootInvocation: root });
}

/** True for the call pera builds after signing the owner's entries (the first simulation carries none). */
const carriesAuth = (tx: Transaction): boolean => ((tx.operations[0] as Operation.InvokeHostFunction).auth ?? []).length > 0;

/** What write adds when it stops after the owner's entries were signed, signed until `ledger`. */
const signedNotSubmitted = (ledger: number) => `The authorizations were signed but not submitted; they stay valid until ledger ${ledger}. Do not retry.`;
/** When entries signed now, until the current ledger + `ledgers`, expire (ISO). */
const entryExpiry = (ledgers: number) => new Date(tc.clock.now() + ledgers * LEDGER_SECONDS * 1000).toISOString();

/** tip simulates as moving `amount` USDC from `from` to the demo contract and runs that way on the chain. */
function scriptTip(from: string, opts: { auth?: xdr.SorobanAuthorizationEntry[]; reply?: (tx: Transaction) => SimulationReply } = {}): void {
  const auth = opts.auth ?? [bySourceAccount(tipTree(from, TIP))];
  cleanup.push(
    tc.chain.simulateCall(DEMO, "tip", (_args, tx) => opts.reply?.(tx) ?? { events: [sacTransferEvent("USDC", from, DEMO, TIP)], auth }),
    tc.chain.onInvoke(DEMO, "tip", () => ({ transfers: [{ token: USDC.sac, from, to: DEMO, amount: TIP }] })),
  );
}

function scriptPing(): void {
  cleanup.push(tc.chain.simulateCall(DEMO, "ping", { retval: str("pong: hi") }), tc.chain.onInvoke(DEMO, "ping", () => ({ returnValue: str("pong: hi") })));
}

describe("write input", () => {
  const issues = (raw: Record<string, unknown>) => {
    const r = writeTool.input.safeParse({ reason: "test", ...raw });
    return r.success ? [] : [...new Set(r.error.issues.map((i) => i.path.join(".")))];
  };

  it("takes a contract id, a function name and named JSON arguments (default none)", () => {
    expect(parse({ contract_id: ` ${DEMO} `, function: " ping " })).toEqual({ reason: "test", contract_id: DEMO, function: "ping", args: {} });
    expect(parse({ contract_id: DEMO, function: "tip", args: { from: owner.wallet.address, amount: "5", nested: { a: [1, null] } } }).args).toEqual({
      from: owner.wallet.address,
      amount: "5",
      nested: { a: [1, null] },
    });
    expect(issues({ contract_id: owner.wallet.address, function: "ping" })).toEqual(["contract_id"]);
    expect(issues({ contract_id: "Cnot-a-contract", function: "ping" })).toEqual(["contract_id"]);
    expect(issues({ contract_id: DEMO, function: "do-it" })).toEqual(["function"]);
    expect(issues({ contract_id: DEMO, function: "f".repeat(33) })).toEqual(["function"]);
    expect(issues({ contract_id: DEMO, function: "" })).toEqual(["function"]);
    expect(issues({ contract_id: DEMO, function: "tip", args: ["G…", "5"] })).toEqual(["args"]);
    expect(writeTool.input.safeParse({ contract_id: DEMO, function: "ping" }).success).toBe(false);
  });

  it("has a flat JSON Schema", () => {
    const schema = z.toJSONSchema(writeTool.input, { io: "input" }) as { type: string; properties: Record<string, unknown>; required: string[] };
    expect(schema.type).toBe("object");
    expect(Object.keys(schema.properties).sort()).toEqual(["args", "client_request_id", "contract_id", "function", "reason"]);
    expect(schema.required.sort()).toEqual(["contract_id", "function", "reason"]);
  });
});

describe("write resolve", () => {
  it("reads the facts from the input alone and checks the call against the contract's spec", async () => {
    const input = parse({ contract_id: DEMO, function: "tip", args: tipArgs(owner.wallet.address) });
    const simulations = tc.chain.simulations.length;
    expect(writeTool.requestFacts(input, tctx)).toEqual({ tool: "write", contract: DEMO, fn: "tip" });
    const { intent, facts } = await writeTool.resolve(input, tctx);
    expect(intent).toEqual({ contract: DEMO, fn: "tip", args: { from: owner.wallet.address, amount: "5000000" } });
    expect(facts).toEqual({ tool: "write", contract: DEMO, fn: "tip" });
    // Nothing is built or simulated before the policy has seen the facts.
    expect(tc.chain.simulations).toHaveLength(simulations);
    expect(writeTool.steps(intent)).toEqual(["tip"]);
    expect(writeTool.cardTitle(intent)).toBe(`Call tip on ${shortId(DEMO)}`);
    expect(shortId(DEMO)).toMatch(/^C[A-Z2-7]{3}…[A-Z2-7]{4}$/);
  });

  it("lists the callable functions, never the host's own", () => {
    expect(callableFunctions(DEMO_SPEC)).toEqual(["ping", "tip"]);
  });

  it("refuses a function the contract does not have and names the ones it has", async () => {
    for (const fn of ["tap", "__constructor"]) {
      await expect(writeTool.resolve(parse({ contract_id: DEMO, function: fn }), tctx)).rejects.toMatchObject({
        code: "unknown_function",
        message: `${DEMO} has no function "${fn}". Its functions: ping, tip.`,
        details: { contract: DEMO, fn, functions: ["ping", "tip"] },
      });
    }
    await expect(writeTool.resolve(parse({ contract_id: HOST_ONLY_CONTRACT, function: "init" }), tctx)).rejects.toMatchObject({
      code: "unknown_function",
      message: `${HOST_ONLY_CONTRACT} has no function "init". It exposes no callable function.`,
      details: { functions: [] },
    });
  });

  it("refuses arguments that do not fit the spec and says which", async () => {
    const resolve = (args: Record<string, unknown>) => writeTool.resolve(parse({ contract_id: DEMO, function: "tip", args }), tctx);
    await expect(resolve({})).rejects.toMatchObject({
      code: "invalid_args",
      message: "missing argument(s) for tip: from, amount",
      details: { contract: DEMO, fn: "tip", problem: "contract_args_missing", missing: ["from", "amount"] },
    });
    await expect(resolve({ ...tipArgs(owner.wallet.address), memo: "hi" })).rejects.toMatchObject({
      code: "invalid_args",
      details: { problem: "contract_args_unexpected", unexpected: ["memo"] },
    });
    await expect(resolve({ from: "not an address", amount: "5" })).rejects.toMatchObject({ code: "invalid_args", details: { problem: "contract_args_invalid", arg: "from" } });
    await expect(resolve({ from: owner.wallet.address, amount: "five" })).rejects.toMatchObject({ code: "invalid_args", details: { problem: "contract_args_invalid", arg: "amount" } });
    await expect(resolve({ from: owner.wallet.address, amount: 2 ** 60 })).rejects.toMatchObject({ code: "invalid_args", details: { problem: "contract_args_invalid", arg: "amount" } });
    await expect(writeTool.resolve(parse({ contract_id: DEMO, function: "ping", args: { note: 5 } }), tctx)).rejects.toMatchObject({ code: "invalid_args", details: { arg: "note" } });
  });

  it("passes on a contract whose spec cannot be read", async () => {
    await expect(writeTool.resolve(parse({ contract_id: STRANGER_CONTRACT, function: "ping" }), tctx)).rejects.toMatchObject({ code: "contract_spec_unavailable" });
  });
});

describe("write build and execute", () => {
  it("calls ping and returns the hash, the ledger and the return value", async () => {
    scriptPing();
    const { step } = await prepare({ contract_id: DEMO, function: "ping", args: { note: "hi" } });
    const maxTime = Math.floor(tc.clock.now() / 1000) + 300;
    expect(step).toMatchObject({ label: "ping", staleAt: maxTime * 1000, warnings: [] });
    expect(step.effects).toMatchObject({ kind: "transaction", source: owner.wallet.address, soroban: true, simulated: true, fullyDecoded: true, outflows: [] });
    expect(step.effects.calls).toContainEqual(expect.objectContaining({ contract: DEMO, fn: "ping", args: ["hi"], root: true }));
    expect(step.summary).toEqual([
      { label: "Contract", value: DEMO, href: stellarContractUrl(DEMO) },
      { label: "Function", value: "ping" },
      { label: "Arguments", value: '{"note":"hi"}' },
      { label: "Fee", value: "up to 0.00501 XLM" },
      { label: "Valid until", value: new Date(maxTime * 1000).toISOString() },
      { label: "Returns (simulated)", value: '"pong: hi"' },
    ]);

    const signer = owner.signer();
    const outcome = await step.execute(signer);
    expect(signer.requests).toHaveLength(1);
    const request = signer.requests[0]!;
    if (request.kind !== "tx") throw new Error("expected a transaction signing request");
    expect(request.hashHex).toBe(txHashHex(request.xdr));
    expect(outcome).toEqual({
      status: "succeeded",
      chainTxs: [{ network: STELLAR_NETWORK, hash: request.hashHex, kind: "write", status: "succeeded" }],
      result: { hash: request.hashHex, ledger: tc.chain.currentLedger().sequence, return_value: "pong: hi" },
    });
    const intent = (await writeTool.resolve(parse({ contract_id: DEMO, function: "ping", args: { note: "hi" } }), tctx)).intent;
    expect(writeTool.finish(intent, [outcome], tctx)).toEqual({ status: "succeeded", result: outcome.result });
  });

  it("calls tip: the card shows what leaves the wallet and the chain moves it", async () => {
    scriptTip(owner.wallet.address);
    const { step } = await prepare({ contract_id: DEMO, function: "tip", args: tipArgs(owner.wallet.address) });
    expect(step.effects.outflows).toEqual([{ asset: USDC.sac, amount: "5000000", counterparty: DEMO, source: "sac_event", verifiedSac: true }]);
    expect(step.summary).toContainEqual({ label: "Sends", value: `0.5 USDC to ${DEMO}`, href: stellarContractUrl(DEMO) });
    expect(step.summary).toContainEqual({ label: "Arguments", value: JSON.stringify(tipArgs(owner.wallet.address)) });
    expect(step.summary.map((i) => i.label)).not.toContain("Returns (simulated)");

    const usdc = tc.chain.trustlineOf(owner.wallet.address, "USDC")!.balance;
    const signer = owner.signer();
    const outcome = await step.execute(signer);
    // Source-account authorization rides on the transaction's signature: one request.
    expect(signer.requests.map((r) => r.kind)).toEqual(["tx"]);
    expect(outcome).toMatchObject({ status: "succeeded", result: { return_value: null } });
    expect(tc.chain.trustlineOf(owner.wallet.address, "USDC")!.balance).toBe(usdc - TIP);
  });

  it("refuses a call whose simulation fails, with the contract error code", async () => {
    const cases: [SimulationReply, object][] = [
      [
        { error: "HostError: Error(Contract, #4)\n\nEvent log (newest first):\n   0: ..." },
        {
          code: "simulation_failed",
          message: `tip on ${DEMO} would fail with contract error #4: HostError: Error(Contract, #4)`,
          details: { contract: DEMO, fn: "tip", contractErrorCode: 4, error: "HostError: Error(Contract, #4)" },
        },
      ],
      [
        { error: "HostError: Error(Budget, ExceededLimit)" },
        { code: "simulation_failed", message: `tip on ${DEMO} would fail: HostError: Error(Budget, ExceededLimit)`, details: { contractErrorCode: null } },
      ],
      [{ restore: true }, { code: "simulation_restore_required", message: `tip on ${DEMO} needs archived ledger entries restored before it can run.` }],
    ];
    const input = parse({ contract_id: DEMO, function: "tip", args: tipArgs(owner.wallet.address) });
    const { intent } = await writeTool.resolve(input, tctx);
    const submissions = tc.chain.submissions.length;
    for (const [reply, error] of cases) {
      const off = tc.chain.simulateCall(DEMO, "tip", reply);
      try {
        await expect(writeTool.build(intent, 0, [], tctx)).rejects.toMatchObject(error);
      } finally {
        off();
      }
    }
    expect(tc.chain.submissions).toHaveLength(submissions);
  });

  it("signs the owner's address authorization first, then the call, and the chain accepts both", async () => {
    const entry = addressEntry(owner.wallet.address, tipTree(owner.wallet.address, TIP));
    scriptTip(owner.wallet.address, { auth: [entry] });
    const latest = tc.chain.currentLedger().sequence;
    const { step } = await prepare({ contract_id: DEMO, function: "tip", args: tipArgs(owner.wallet.address) });
    expect(step.effects.authExpirations).toEqual([latest + 60]);
    // Room for the cost of verifying the signed entry: the resource fee is counted twice.
    expect(step.effects.declaredFee).toBe(String(100n + 2n * DEFAULT_RESOURCE_FEE));
    expect(step.summary).toContainEqual({ label: "Authorizations", value: `1 signed by the owner before the transaction, valid until ledger ${latest + 60}` });
    expect(step.summary).toContainEqual({ label: "Fee", value: "up to 0.01001 XLM" });
    expect(step.summary).toContainEqual({ label: "Sends", value: `0.5 USDC to ${DEMO}`, href: stellarContractUrl(DEMO) });

    const usdc = tc.chain.trustlineOf(owner.wallet.address, "USDC")!.balance;
    const signer = owner.signer();
    const outcome = await step.execute(signer);
    expect(signer.requests.map((r) => r.kind)).toEqual(["auth_entry", "tx"]);
    const entryXdr = entry.toXDR("base64");
    expect(signer.requests[0]).toEqual({ kind: "auth_entry", ...authEntryPayload(entryXdr, latest + 60), validUntilLedger: latest + 60, entryXdr });
    const txRequest = signer.requests[1]!;
    if (txRequest.kind !== "tx") throw new Error("expected a transaction signing request");
    expect(outcome).toMatchObject({
      status: "succeeded",
      chainTxs: [{ hash: txRequest.hashHex, kind: "write", status: "succeeded" }],
      result: { hash: txRequest.hashHex, return_value: null },
    });
    expect(tc.chain.submissions.at(-1)?.result).toMatchObject({ status: "success" });
    expect(tc.chain.trustlineOf(owner.wallet.address, "USDC")!.balance).toBe(usdc - TIP);
  });

  it("does not submit when the call with the signed authorizations would do more than the card showed: unknown, not failed", async () => {
    const from = owner.wallet.address;
    const other = StrKey.encodeContract(Buffer.alloc(32, 0x44));
    const usdc = (to: string, amount: bigint) => sacTransferEvent("USDC", from, to, amount);
    // A tree that authorizes only the tip call, not the USDC transfer inside it: no flow is expected from it.
    const tipOnly = call(DEMO, "tip", [addr(from), i128(TIP)]);
    const until = tc.chain.currentLedger().sequence + 100;
    const approve = (ledger: number) => sacApproveEvent("USDC", from, DEMO, TIP, ledger);
    const cases: { tree: xdr.SorobanAuthorizedInvocation; shown?: string[]; events: string[]; minResourceFee?: bigint; growth: string }[] = [
      { tree: tipTree(from, TIP), events: [usdc(DEMO, TIP), usdc(DEMO, TIP)], growth: "it would move 1 USDC instead of 0.5 USDC" },
      // The authorized 0.5 USDC the events no longer show still counts, on top of what they show.
      { tree: tipTree(from, TIP), events: [usdc(DEMO, 7_000_000n)], growth: "it would move 1.2 USDC instead of 0.5 USDC" },
      { tree: tipOnly, events: [usdc(DEMO, TIP - 1n), usdc(other, 1n)], growth: `it would pay or approve ${other}` },
      { tree: tipOnly, shown: [approve(until)], events: [approve(until + 50)], growth: `it would approve ${DEMO} until ledger ${until + 50}` },
      { tree: tipTree(from, TIP), events: [usdc(DEMO, TIP)], minResourceFee: 3n * DEFAULT_RESOURCE_FEE, growth: "its fee would be 150100 stroops, above the 100100 shown" },
      { tree: tipTree(from, TIP), events: [usdc(DEMO, TIP), event(DEMO, [sym("transfer"), addr(from)], i128(1n))], growth: "its effects could no longer be fully decoded" },
    ];
    for (const c of cases) {
      const auth = [addressEntry(from, c.tree)];
      const changed: SimulationReply = { events: c.events, auth, ...(c.minResourceFee === undefined ? {} : { minResourceFee: c.minResourceFee }) };
      scriptTip(from, { auth, reply: (tx) => (carriesAuth(tx) ? changed : { events: c.shown ?? [usdc(DEMO, TIP)], auth }) });
      const latest = tc.chain.currentLedger().sequence;
      const { step } = await prepare({ contract_id: DEMO, function: "tip", args: tipArgs(owner.wallet.address) });
      const submissions = tc.chain.submissions.length;
      const signer = owner.signer();
      expect(step.effects.fullyDecoded).toBe(true);
      // The signed entry reached the RPC with the second simulation: it may still be used, so the spend stays counted.
      expect(await step.execute(signer)).toEqual({
        status: "unknown",
        chainTxs: [],
        result: null,
        error: { code: "effects_changed", message: `With the authorizations signed, ${c.growth}. ${signedNotSubmitted(latest + 60)}` },
        unsubmitted: { kind: "auth_entry", hash: null, validUntil: entryExpiry(60) },
      });
      expect(signer.requests.map((r) => r.kind)).toEqual(["auth_entry"]);
      expect(tc.chain.submissions).toHaveLength(submissions);
      cleanup.splice(0).forEach((off) => off());
    }
  });

  it("does not submit when the call with the signed authorizations no longer simulates: unknown, not failed", async () => {
    const cases: [SimulationReply, { code: string; reason: string }][] = [
      // A reason without a closing full stop gets one before the next sentence.
      [{ error: "HostError: Error(Contract, #7)" }, { code: "simulation_failed", reason: `tip on ${DEMO} would fail with contract error #7: HostError: Error(Contract, #7).` }],
      [{ restore: true }, { code: "simulation_restore_required", reason: `tip on ${DEMO} needs archived ledger entries restored before it can run.` }],
    ];
    for (const [again, { code, reason }] of cases) {
      const auth = [addressEntry(owner.wallet.address, tipTree(owner.wallet.address, TIP))];
      scriptTip(owner.wallet.address, { auth, reply: (tx) => (carriesAuth(tx) ? again : { events: [sacTransferEvent("USDC", owner.wallet.address, DEMO, TIP)], auth }) });
      const latest = tc.chain.currentLedger().sequence;
      const { step } = await prepare({ contract_id: DEMO, function: "tip", args: tipArgs(owner.wallet.address) });
      const submissions = tc.chain.submissions.length;
      const signer = owner.signer();
      expect(await step.execute(signer)).toEqual({
        status: "unknown",
        chainTxs: [],
        result: null,
        error: { code, message: `${reason} ${signedNotSubmitted(latest + 60)}` },
        unsubmitted: { kind: "auth_entry", hash: null, validUntil: entryExpiry(60) },
      });
      expect(signer.requests.map((r) => r.kind)).toEqual(["auth_entry"]);
      expect(tc.chain.submissions).toHaveLength(submissions);
      cleanup.splice(0).forEach((off) => off());
    }
  });

  it("an owner authorization step needs an entry for the owner to sign", async () => {
    scriptTip(owner.wallet.address);
    const built = await ownerSorobanCall(tctx, { contract: DEMO, fn: "tip", args: [addr(owner.wallet.address), i128(TIP)] });
    const sim = built.simulation;
    if (!rpc.Api.isSimulationSuccess(sim)) throw new Error("expected a successful simulation");
    const intent = { contract: DEMO, fn: "tip", args: tipArgs(owner.wallet.address) };
    // Source-account authorization only: there is nothing to sign before the transaction.
    expect(() => ownerAuthStep({ tctx, intent, call: built.tx, simulation: sim })).toThrow(expect.objectContaining({ code: "invalid_step" }));
  });

  it("refuses a simulation whose resource fee is not an amount", async () => {
    // A parsed response passes through the FakeChain unchanged, so the odd value reaches the tool.
    cleanup.push(tc.chain.simulateCall(DEMO, "tip", simulation({ auth: [addressEntry(owner.wallet.address, tipTree(owner.wallet.address, TIP))], minResourceFee: "1e5" })));
    const { intent } = await writeTool.resolve(parse({ contract_id: DEMO, function: "tip", args: tipArgs(owner.wallet.address) }), tctx);
    await expect(writeTool.build(intent, 0, [], tctx)).rejects.toMatchObject({ code: "simulation_invalid" });
  });

  it("refuses a call that needs an authorization pera cannot sign", async () => {
    const stranger = Keypair.random().publicKey();
    const input = parse({ contract_id: DEMO, function: "tip", args: tipArgs(stranger) });
    const { intent } = await writeTool.resolve(input, tctx);

    scriptTip(stranger, { auth: [addressEntry(stranger, tipTree(stranger, TIP))] });
    await expect(writeTool.build(intent, 0, [], tctx)).rejects.toMatchObject({
      code: "foreign_auth_required",
      message: `tip on ${DEMO} also needs an authorization from ${stranger}, which pera cannot sign.`,
      details: { contract: DEMO, fn: "tip", address: stranger },
    });
    cleanup.splice(0).forEach((off) => off());

    scriptTip(owner.wallet.address, { auth: [byDelegates(owner.wallet.address, 0, stranger, null, tipTree(owner.wallet.address, TIP))] });
    await expect(writeTool.build(intent, 0, [], tctx)).rejects.toMatchObject({ code: "auth_entry_unsupported", details: { address: owner.wallet.address } });
  });

  it("has one step only and always answers with a return value", async () => {
    const { intent } = await writeTool.resolve(parse({ contract_id: DEMO, function: "ping", args: { note: "x" } }), tctx);
    await expect(writeTool.build(intent, 1, [], tctx)).rejects.toMatchObject({ code: "invalid_step" });

    const plain = { status: "succeeded" as const, chainTxs: [], result: { hash: "ab".repeat(32), ledger: 7 } };
    expect(withReturnValue(plain).result).toEqual({ hash: "ab".repeat(32), ledger: 7, return_value: null });
    const withValue = { ...plain, result: { ...plain.result, return_value: 3 } };
    expect(withReturnValue(withValue)).toBe(withValue);
    const failed = { status: "failed" as const, chainTxs: [], result: null, error: { code: "x", message: "y" } };
    expect(withReturnValue(failed)).toBe(failed);
  });
});

describe("write and the policy", () => {
  async function grantee(autoTools: Policy["autoTools"]) {
    const o = await tc.createOwner({ usdc: "100000000" });
    const { caller } = await tc.createAgent(o.userId);
    await activateTestGrant(tc, o, { autoTools, agentTokenHashes: [caller.tokenHash] });
    const ctx = toolContext(o, await loadPolicy(tc.ctx, o.userId));
    const context = async () => ({
      owner: o.wallet.address,
      policy: ctx.policy,
      grant: await loadGrantState(tc.ctx, o.userId),
      chain: await readChainState(tc.ctx, o.wallet),
      caller: caller.tokenHash,
      usage: await loadUsage(tc.ctx, o.userId),
      now: tc.clock.now(),
      registry: tc.ctx.registry,
    });
    return { o, ctx, context };
  }

  const noGrant = (o: TestOwner, policy: Policy) => ({ owner: o.wallet.address, policy, grant: null, chain: null, caller: "00".repeat(32), usage: {}, now: tc.clock.now(), registry: tc.ctx.registry });

  it("plan 7 case 3: a contract outside writeContracts is denied from the request alone, without and with a grant", async () => {
    const input = parse({ contract_id: STRANGER_CONTRACT, function: "drain", args: { to: owner.wallet.address } });
    const simulations = tc.chain.simulations.length;

    const facts = writeTool.requestFacts(input, tctx);
    expect(evaluate({ ...noGrant(owner, tctx.policy), phase: "request", tool: "write", facts })).toEqual({
      verdict: "deny",
      rule: "write_allowlist",
      reason: expect.stringContaining(STRANGER_CONTRACT),
    });

    const auto = await grantee(["write"]);
    const autoFacts = writeTool.requestFacts(input, auto.ctx);
    expect(evaluate({ ...(await auto.context()), phase: "request", tool: "write", facts: autoFacts })).toMatchObject({ verdict: "deny", rule: "write_allowlist" });
    // Decided before any lookup: no simulation ran.
    expect(tc.chain.simulations).toHaveLength(simulations);
  });

  it("asks for the demo contract without a grant", async () => {
    scriptTip(owner.wallet.address);
    const { requestFacts, facts, step } = await prepare({ contract_id: DEMO, function: "tip", args: tipArgs(owner.wallet.address) });
    expect(evaluate({ ...noGrant(owner, tctx.policy), phase: "request", tool: "write", facts: requestFacts })).toEqual({ verdict: "continue" });
    expect(evaluate({ ...noGrant(owner, tctx.policy), phase: "effects", tool: "write", facts, steps: [{ effects: step.effects }] })).toMatchObject({ verdict: "ask", rule: "no_grant" });
  });

  it("allows a tip under a grant with write on auto, with or without an owner authorization to sign", async () => {
    const auto = await grantee(["write"]);
    const from = auto.o.wallet.address;
    for (const auth of [[bySourceAccount(tipTree(from, TIP))], [addressEntry(from, tipTree(from, TIP))]]) {
      scriptTip(from, { auth });
      const { facts, step } = await prepare({ contract_id: DEMO, function: "tip", args: tipArgs(from) }, auto.ctx);
      expect(evaluate({ ...(await auto.context()), phase: "effects", tool: "write", facts, steps: [{ effects: step.effects }] })).toMatchObject({ verdict: "allow", rule: "grant_allow" });
      cleanup.splice(0).forEach((off) => off());
    }

    const sign = await grantee(["sign"]);
    scriptTip(sign.o.wallet.address);
    const { facts, step } = await prepare({ contract_id: DEMO, function: "tip", args: tipArgs(sign.o.wallet.address) }, sign.ctx);
    expect(evaluate({ ...(await sign.context()), phase: "effects", tool: "write", facts, steps: [{ effects: step.effects }] })).toMatchObject({ verdict: "ask", rule: "tool_not_auto" });
  });
});

describe("write through the pipeline: owner authorizations signed, nothing submitted", () => {
  /** The operations and approvals services over the real write tool and signing service. */
  function services() {
    const events = recordingEvents({ clock: tc.clock });
    const stubs = fakeServices();
    const tools = { write: writeTool } as ToolRegistry;
    const signing = createSigningService(tc.ctx, { grants: stubs.grants, events });
    const approvals = createApprovalsService(tc.ctx, { events, tools });
    const operations = createOperationsService(tc.ctx, { events, grants: stubs.grants, signing, approvals, tools });
    return { operations, approvals };
  }
  const spendOf = async (userId: string, operationId: string) => (await listSpendByOperation(tc.db, userId, operationId)).map((e) => ({ state: e.state, validUntil: e.validUntil }));
  /** tip with one address entry for `from`, whose second simulation (with the signed entry) fails. */
  const failingTip = (from: string) => {
    const auth = [addressEntry(from, tipTree(from, TIP))];
    scriptTip(from, { auth, reply: (tx) => (carriesAuth(tx) ? { error: "HostError: Error(Contract, #7)" } : { events: [sacTransferEvent("USDC", from, DEMO, TIP)], auth }) });
  };
  const tipInput = (from: string) => ({ reason: "tip the demo", contract_id: DEMO, function: "tip", args: tipArgs(from) });

  it("auto: the operation is unknown and its spend stays counted, settled once the entries expired", async () => {
    const s = services();
    const o = await tc.createOwner({ usdc: "100000000" });
    const { caller } = await tc.createAgent(o.userId);
    await activateTestGrant(tc, o, { autoTools: ["write"], agentTokenHashes: [caller.tokenHash] });
    failingTip(o.wallet.address);
    const latest = tc.chain.currentLedger().sequence;
    const rawSigns = tc.privy.rawSignCount;
    const submissions = tc.chain.submissions.length;
    const start = tc.clock.now();
    try {
      const r = await s.operations.runTool(caller, "write", tipInput(o.wallet.address));
      // The step's own account reaches the assistant: what was signed, until when, not to retry.
      expect(r).toMatchObject({ status: "unknown", tx_hashes: [] });
      if (r.status !== "unknown") throw new Error("expected an unknown result");
      expect(r.message).toMatch(/\. The authorizations were signed but not submitted; they stay valid until ledger \d+\. Do not retry\. Check approval_status with this operation_id later\.$/);
      expect(r.message).not.toBe(UNKNOWN_MESSAGE);
      // The entry was signed by pera's signer; nothing went to the network.
      expect(tc.privy.rawSignCount).toBe(rawSigns + 1);
      expect(tc.chain.submissions).toHaveLength(submissions);
      const op = (await getOperation(tc.db, o.userId, r.operation_id))!;
      expect(op).toMatchObject({ status: "unknown", effects: { outcomes: [{ status: "unknown", error: { code: "simulation_failed", message: expect.stringContaining(signedNotSubmitted(latest + 60)) } }] } });
      const until = entryExpiry(60);
      const spend = await spendOf(o.userId, r.operation_id);
      expect(spend.length).toBeGreaterThan(0);
      expect(spend).toEqual(spend.map(() => ({ state: "unknown", validUntil: until })));

      // Still inside the entries' validity: counted as unknown.
      await s.approvals.resolveUnknown();
      expect((await spendOf(o.userId, r.operation_id)).map((e) => e.state)).toEqual(spend.map(() => "unknown"));
      // Past it: an authorization entry stays spent (plan 5.2), never released.
      tc.clock.set(Date.parse(until));
      await s.approvals.resolveUnknown();
      expect((await spendOf(o.userId, r.operation_id)).map((e) => e.state)).toEqual(spend.map(() => "settled"));
    } finally {
      tc.clock.set(start);
    }
  });

  it("ask: the approval is unknown, not failed, and the spend stays counted", async () => {
    const s = services();
    const o = await tc.createOwner({ usdc: "100000000" });
    const { caller } = await tc.createAgent(o.userId);
    failingTip(o.wallet.address);
    const latest = tc.chain.currentLedger().sequence;
    const submissions = tc.chain.submissions.length;
    const r = await s.operations.runTool(caller, "write", tipInput(o.wallet.address));
    if (r.status !== "pending_approval") throw new Error(`expected pending_approval, got ${JSON.stringify(r)}`);
    const prepared = await s.approvals.prepare(o.userId, r.approval_id);
    const auth = prepared.approval.signingRequests[0]!;
    expect(auth.kind).toBe("auth_entry");

    const done = await s.approvals.submitSignatures(o.userId, r.approval_id, [o.sign(auth.hashHex)]);
    expect(done).toMatchObject({ status: "unknown", next: false, result: { status: "unknown", tx_hashes: [] } });
    expect(await getApproval(tc.db, o.userId, r.approval_id)).toMatchObject({ status: "unknown" });
    expect(tc.chain.submissions).toHaveLength(submissions);
    const op = (await getOperation(tc.db, o.userId, r.operation_id))!;
    expect(op).toMatchObject({ status: "unknown", effects: { outcomes: [{ status: "unknown", error: { message: expect.stringContaining(signedNotSubmitted(latest + 60)) } }] } });
    const spend = await spendOf(o.userId, r.operation_id);
    expect(spend.length).toBeGreaterThan(0);
    expect(spend).toEqual(spend.map(() => ({ state: "unknown", validUntil: entryExpiry(60) })));
  });
});
