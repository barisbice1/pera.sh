import { BASE_FEE_STROOPS, USDC, XLM_SAC } from "@pera/core";
import { assemble, buildContractCallTx, txHashHex } from "@pera/stellar";
import { GRANT_DATA_NAME } from "@pera/stellar/pure";
import { byAddress, call, invoke } from "@pera/stellar/testing";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  rpc,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { beforeEach, describe, expect, it } from "vitest";
import { ManualClock, TEST_NOW } from "./clock";
import {
  BASE_RESERVE_STROOPS,
  DEFAULT_RESOURCE_FEE,
  DEFAULT_START_LEDGER,
  FRIENDBOT_STROOPS,
  FakeChain,
  STROOPS_PER_XLM,
  TESTNET_USDC,
  buildSimulation,
  contractSpecOf,
  sacContractId,
  sacTransferEvent,
} from "./fake-chain";

const XLM = STROOPS_PER_XLM;
const BASE_FEE = BigInt(BASE_FEE_STROOPS);
const INT64_MAX = (1n << 63n) - 1n;
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 0xc1));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 0x7e));
const VOID = xdr.ScVal.scvVoid().toXDR("base64");

let clock: ManualClock;
let chain: FakeChain;

beforeEach(() => {
  clock = new ManualClock(TEST_NOW);
  chain = new FakeChain({ clock });
});

const nowSec = (): number => Math.floor(clock.now() / 1000);

/** A funded throwaway account (keys exist only in this test file). */
function funded(xlm: bigint = FRIENDBOT_STROOPS): Keypair {
  const k = Keypair.random();
  chain.fund(k.publicKey(), xlm);
  return k;
}

interface TxOpts {
  /** Per-operation base fee (the SDK multiplies it by the operation count). */
  fee?: string;
  minTime?: number;
  maxTime?: number;
  /** The account sequence to build on (default: the chain's current one). */
  sequence?: string;
  signers?: Keypair[];
}

function classicTx(source: Keypair, ops: xdr.Operation[], opts: TxOpts = {}): string {
  const sequence = opts.sequence ?? chain.sequenceOf(source.publicKey())?.toString() ?? "0";
  const builder = new TransactionBuilder(new Account(source.publicKey(), sequence), {
    fee: opts.fee ?? String(BASE_FEE),
    networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: opts.minTime ?? 0, maxTime: opts.maxTime ?? nowSec() + 300 },
  });
  for (const op of ops) builder.addOperation(op);
  const tx = builder.build();
  for (const k of opts.signers ?? [source]) tx.sign(k);
  return tx.toXDR();
}

const pay = (destination: string, amount: string, asset: Asset = Asset.native()): xdr.Operation => Operation.payment({ destination, asset, amount });

function contractCall(source: Keypair, fn: string, args: xdr.ScVal[] = [], contract = CONTRACT): Transaction {
  return buildContractCallTx({ source: source.publicKey(), sequence: chain.sequenceOf(source.publicKey())!.toString(), contract, fn, args, nowSec: nowSec() });
}

/** Simulated on the chain, assembled and signed by the source, as ownerSorobanCall + signTx do. */
async function sorobanTx(source: Keypair, fn: string, args: xdr.ScVal[] = [], contract = CONTRACT): Promise<Transaction> {
  const raw = contractCall(source, fn, args, contract);
  const tx = assemble(raw, await chain.simulate(raw));
  tx.sign(source);
  return tx;
}

/** A Soroban envelope with explicit auth entries (no simulation), signed by the source. */
function sorobanTxWithOp(source: Keypair, op: xdr.Operation): string {
  const tx = new TransactionBuilder(new Account(source.publicKey(), chain.sequenceOf(source.publicKey())!.toString()), {
    fee: String(BASE_FEE + DEFAULT_RESOURCE_FEE),
    networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: nowSec() + 300 },
  })
    .setSorobanData(new SorobanDataBuilder().setResourceFee(DEFAULT_RESOURCE_FEE).build())
    .addOperation(op)
    .build();
  tx.sign(source);
  return tx.toXDR();
}

describe("FakeChain ledger", () => {
  it("starts at the start ledger and closes one ledger every 5 s of clock time", async () => {
    expect(chain.currentLedger()).toEqual({ sequence: DEFAULT_START_LEDGER, closeTime: Math.floor(TEST_NOW / 1000) });
    clock.advance(4_999);
    expect(chain.currentLedger().sequence).toBe(DEFAULT_START_LEDGER);
    clock.advance(1);
    expect(chain.currentLedger().sequence).toBe(DEFAULT_START_LEDGER + 1);
    clock.advance(60_000);
    expect(await chain.latestLedger()).toEqual({ sequence: DEFAULT_START_LEDGER + 13, closeTime: nowSec() });
  });

  it("takes another start ledger and refuses one outside uint32", () => {
    expect(new FakeChain({ clock, startLedger: 42 }).currentLedger().sequence).toBe(42);
    expect(() => new FakeChain({ clock, startLedger: 0 })).toThrow(/uint32/);
    expect(() => new FakeChain({ clock, startLedger: 2 ** 32 })).toThrow(/uint32/);
  });
});

describe("FakeChain accounts", () => {
  it("funds an account with the starting sequence the network gives it", async () => {
    const a = Keypair.random().publicKey();
    clock.advance(10_000);
    chain.fund(a);
    expect(await chain.accountExists(a)).toBe(true);
    expect(await chain.accountSequence(a)).toBe((BigInt(DEFAULT_START_LEDGER + 2) << 32n).toString());
    expect(chain.xlmOf(a)).toBe(FRIENDBOT_STROOPS);
    expect(() => chain.fund(a)).toThrow(/already exists/);
  });

  it("reports a missing account and a malformed address with @pera/stellar's codes", async () => {
    const missing = Keypair.random().publicKey();
    expect(await chain.accountExists(missing)).toBe(false);
    await expect(chain.accountSequence(missing)).rejects.toMatchObject({ code: "account_not_found" });
    await expect(chain.accountSequence("GNOPE")).rejects.toMatchObject({ code: "invalid_address" });
    await expect(chain.accountExists("GNOPE")).rejects.toMatchObject({ code: "invalid_address" });
    expect(chain.xlmOf(missing)).toBeNull();
    expect(chain.sequenceOf(missing)).toBeNull();
  });

  it("friendbot funds a missing account and leaves an existing one alone", async () => {
    const a = Keypair.random().publicKey();
    await chain.friendbot(a);
    expect(chain.xlmOf(a)).toBe(FRIENDBOT_STROOPS);
    chain.setXlm(a, 5n * XLM);
    await chain.friendbot(a);
    expect(chain.xlmOf(a)).toBe(5n * XLM);
  });

  it("refuses setup on accounts that do not exist", () => {
    const missing = Keypair.random().publicKey();
    expect(() => chain.setXlm(missing, 1n)).toThrow(/fund\(\) it first/);
    expect(() => chain.setTrustline(missing, "USDC")).toThrow(/fund\(\) it first/);
    expect(() => chain.setTrustline(funded().publicKey(), "USDC", { balance: 10n, limit: 5n })).toThrow(/exceeds its limit/);
  });
});

describe("FakeChain balances", () => {
  it("names the SAC ids the registry uses", () => {
    expect(sacContractId("XLM")).toBe(XLM_SAC);
    expect(sacContractId("USDC")).toBe(USDC.sac);
    expect(sacContractId(TESTNET_USDC)).toBe(USDC.sac);
  });

  it("lists XLM first, then trustlines, then the requested tokens in request order", async () => {
    const a = funded().publicKey();
    chain.setTrustline(a, "USDC", { balance: 25_000_000n });
    chain.setTokenBalance(TOKEN, a, 42n);
    expect(await chain.balances(a, { tokens: [TOKEN, USDC.sac] })).toEqual({
      address: a,
      exists: true,
      xlm: FRIENDBOT_STROOPS.toString(),
      classic: [
        { asset: XLM_SAC, code: "XLM", issuer: null, amount: FRIENDBOT_STROOPS.toString() },
        { asset: USDC.sac, code: USDC.code, issuer: USDC.issuer, amount: "25000000", limit: INT64_MAX.toString() },
      ],
      tokens: [
        { contract: TOKEN, amount: "42", decimals: 7 },
        { contract: USDC.sac, amount: "25000000", decimals: 7, symbol: USDC.code },
      ],
    });
  });

  it("reports failed reads the way a balance() simulation fails", async () => {
    const a = funded().publicKey();
    const unknown = StrKey.encodeContract(Buffer.alloc(32, 0x55));
    const b = await chain.balances(a, { tokens: [USDC.sac, unknown] });
    expect(b.tokens[0]).toMatchObject({ contract: USDC.sac, amount: null });
    expect(b.tokens[0]?.error).toMatch(/#13/);
    expect(b.tokens[1]).toMatchObject({ contract: unknown, amount: null });
    expect(b.tokens[1]?.error).toMatch(/MissingValue/);
    const missing = await chain.balances(Keypair.random().publicKey(), { tokens: [USDC.sac] });
    expect(missing).toMatchObject({ exists: false, xlm: "0", classic: [] });
    expect(missing.tokens[0]?.error).toMatch(/MissingValue/);
    await expect(chain.balances(a, { tokens: ["CNOPE"] })).rejects.toMatchObject({ code: "invalid_contract" });
  });

  it("keeps a contract's SAC balance apart from classic balances", () => {
    const a = funded().publicKey();
    chain.setTokenBalance(USDC.sac, CONTRACT, 9n);
    expect(chain.tokenBalanceOf(USDC.sac, CONTRACT)).toBe(9n);
    expect(() => chain.setTokenBalance(USDC.sac, a, 1n)).toThrow(/classic balance/);
    expect(() => chain.registerToken(USDC.sac)).toThrow(/Stellar Asset Contract/);
  });
});

describe("FakeChain data entries", () => {
  it("reads pera.grant the way readGrantRecordHex does", async () => {
    const a = funded().publicKey();
    expect(await chain.grantRecordHex(a)).toBeNull();
    chain.setData(a, GRANT_DATA_NAME, Buffer.alloc(32, 0xab));
    expect(await chain.grantRecordHex(a)).toBe("ab".repeat(32));
    chain.setData(a, GRANT_DATA_NAME, Buffer.alloc(31, 1));
    expect(await chain.grantRecordHex(a)).toBeNull();
    chain.setData(a, GRANT_DATA_NAME, null);
    expect(chain.data(a, GRANT_DATA_NAME)).toBeNull();
    expect(await chain.grantRecordHex(Keypair.random().publicKey())).toBeNull();
  });

  it("hands out copies and enforces the 64-byte limits", () => {
    const a = funded().publicKey();
    chain.setData(a, "note", "hi");
    const value = chain.data(a, "note")!;
    value[0] = 0;
    expect(chain.data(a, "note")?.toString()).toBe("hi");
    expect(() => chain.setData(a, "x".repeat(65), "v")).toThrow(/1-64/);
    expect(() => chain.setData(a, "n", Buffer.alloc(65))).toThrow(/64 bytes/);
  });
});

describe("FakeChain simulate", () => {
  it("simulates a contract call by default with a footprint and fee that assemble() takes", async () => {
    const a = funded();
    const raw = contractCall(a, "ping");
    const sim = await chain.simulate(raw);
    if (!rpc.Api.isSimulationSuccess(sim)) throw new Error("expected a successful simulation");
    expect(sim.latestLedger).toBe(chain.currentLedger().sequence);
    expect(sim.minResourceFee).toBe(DEFAULT_RESOURCE_FEE.toString());
    expect(sim.result?.retval.toXDR("base64")).toBe(VOID);
    expect(sim.events).toHaveLength(0);
    expect(BigInt(assemble(raw, sim).fee) - BigInt(raw.fee)).toBe(DEFAULT_RESOURCE_FEE);
    expect(chain.simulations).toHaveLength(1);
    expect(chain.simulations[0]?.response).toBe(sim);
  });

  it("answers classic and multi-operation envelopes with the RPC's errors", async () => {
    const a = funded();
    const one = TransactionBuilder.fromXDR(classicTx(a, [pay(Keypair.random().publicKey(), "1")]), Networks.TESTNET) as Transaction;
    const oneSim = await chain.simulate(one);
    expect(rpc.Api.isSimulationError(oneSim)).toBe(true);
    expect((oneSim as rpc.Api.SimulateTransactionErrorResponse).error).toMatch(/unsupported operation type: OperationTypePayment/);
    const two = TransactionBuilder.fromXDR(classicTx(a, [pay(Keypair.random().publicKey(), "1"), pay(Keypair.random().publicKey(), "1")]), Networks.TESTNET) as Transaction;
    expect((await chain.simulate(two) as rpc.Api.SimulateTransactionErrorResponse).error).toMatch(/more than one operation/);
  });

  it("lets a test answer one contract function, newest handler first", async () => {
    const a = funded();
    const seen: string[] = [];
    const off = chain.simulateCall(CONTRACT, "tip", (args) => {
      seen.push(args.map((v) => v.toXDR("base64")).join(","));
      return { events: [sacTransferEvent("USDC", a.publicKey(), CONTRACT, 5n)] };
    });
    const tip = (): Transaction => contractCall(a, "tip", [xdr.ScVal.scvU32(5)]);

    const first = await chain.simulate(tip());
    expect(rpc.Api.isSimulationSuccess(first)).toBe(true);
    expect(first.events).toHaveLength(1);
    expect(seen).toEqual([xdr.ScVal.scvU32(5).toXDR("base64")]);

    // Another function, or another contract, falls through to the default.
    expect((await chain.simulate(contractCall(a, "ping"))).events).toHaveLength(0);
    expect((await chain.simulate(contractCall(a, "tip", [], TOKEN))).events).toHaveLength(0);
    expect(seen).toHaveLength(1);

    const newer = chain.onSimulate(() => ({ error: "HostError: Error(Contract, #3)" }));
    expect(rpc.Api.isSimulationError(await chain.simulate(tip()))).toBe(true);
    expect(seen).toHaveLength(1);
    newer();
    expect(rpc.Api.isSimulationSuccess(await chain.simulate(tip()))).toBe(true);
    expect(seen).toHaveLength(2);
    off();
    expect((await chain.simulate(tip())).events).toHaveLength(0);
    expect(seen).toHaveLength(2);
  });

  it("passes a handler that returns undefined and returns parsed responses unchanged", async () => {
    const a = funded();
    let consulted = 0;
    chain.onSimulate(() => {
      consulted += 1;
      return undefined;
    });
    expect(rpc.Api.isSimulationSuccess(await chain.simulate(contractCall(a, "ping")))).toBe(true);
    expect(consulted).toBe(1);
    const parsed = buildSimulation({ retval: xdr.ScVal.scvU32(9) }, 5);
    chain.onSimulate(() => parsed);
    expect(await chain.simulate(contractCall(a, "ping"))).toBe(parsed);
  });

  it("builds failed and restore simulations and carries auth and return values", () => {
    expect(rpc.Api.isSimulationError(buildSimulation({ error: "HostError: Error(Contract, #10)" }, 5))).toBe(true);
    expect(rpc.Api.isSimulationRestore(buildSimulation({ restore: true }, 5))).toBe(true);
    const entry = byAddress(Keypair.random().publicKey(), 10, call(CONTRACT, "ping", []));
    const sim = buildSimulation({ auth: [entry], retval: xdr.ScVal.scvU32(3), minResourceFee: 777n }, 5);
    if (!rpc.Api.isSimulationSuccess(sim)) throw new Error("expected a successful simulation");
    expect(sim.latestLedger).toBe(5);
    expect(sim.minResourceFee).toBe("777");
    expect(sim.result?.auth.map((e) => e.toXDR("base64"))).toEqual([entry.toXDR("base64")]);
    expect(sim.result?.retval.toXDR("base64")).toBe(xdr.ScVal.scvU32(3).toXDR("base64"));
  });

  it("simulates the inner transaction of a fee bump", async () => {
    const a = funded();
    const sponsor = funded();
    const fb = TransactionBuilder.buildFeeBumpTransaction(sponsor, "200", contractCall(a, "ping"), Networks.TESTNET);
    expect(rpc.Api.isSimulationSuccess(await chain.simulate(fb))).toBe(true);
    expect(chain.simulations[0]?.tx.source).toBe(a.publicKey());
  });
});

describe("FakeChain submit: classic transactions", () => {
  it("applies a payment, charges the fee and consumes the sequence", async () => {
    const a = funded();
    const b = funded().publicKey();
    const seq = chain.sequenceOf(a.publicKey())!;
    const envelope = classicTx(a, [pay(b, "1")]);
    const hash = txHashHex(envelope);
    const result = await chain.submit(envelope);
    expect(result).toEqual({ status: "success", hash, ledger: DEFAULT_START_LEDGER, via: "horizon" });
    expect(chain.xlmOf(a.publicKey())).toBe(FRIENDBOT_STROOPS - XLM - BASE_FEE);
    expect(chain.xlmOf(b)).toBe(FRIENDBOT_STROOPS + XLM);
    expect(chain.sequenceOf(a.publicKey())).toBe(seq + 1n);
    expect(await chain.lookup(hash.toUpperCase())).toEqual({ status: "success", hash, ledger: DEFAULT_START_LEDGER });
    expect(chain.submissions).toEqual([{ hash, xdr: envelope, result, at: TEST_NOW }]);
  });

  it("refuses an envelope stellar-core would refuse, without touching state", async () => {
    const a = funded();
    const b = funded().publicKey();
    const stranger = Keypair.random();
    const before = { xlm: chain.xlmOf(a.publicKey()), seq: chain.sequenceOf(a.publicKey()) };
    const cases: [string, () => string][] = [
      ["tx_bad_seq", () => classicTx(a, [pay(b, "1")], { sequence: (before.seq! + 1n).toString() })],
      ["tx_bad_auth", () => classicTx(a, [pay(b, "1")], { signers: [] })],
      ["tx_bad_auth", () => classicTx(a, [pay(b, "1")], { signers: [stranger] })],
      ["tx_bad_auth_extra", () => classicTx(a, [pay(b, "1")], { signers: [a, stranger] })],
      ["tx_too_early", () => classicTx(a, [pay(b, "1")], { minTime: nowSec() + 60 })],
      ["tx_insufficient_fee", () => classicTx(a, [pay(b, "1")], { fee: "99" })],
      ["tx_insufficient_fee", () => classicTx(a, [pay(b, "1"), pay(b, "1")], { fee: "99" })],
    ];
    for (const [code, build] of cases) {
      const envelope = build();
      const result = await chain.submit(envelope);
      expect(result, code).toEqual({ status: "failed", hash: txHashHex(envelope), resultCode: code, rejected: true, via: "horizon" });
      expect(await chain.lookup(txHashHex(envelope))).toEqual({ status: "unknown", hash: txHashHex(envelope) });
    }
    expect({ xlm: chain.xlmOf(a.publicKey()), seq: chain.sequenceOf(a.publicKey()) }).toEqual(before);
  });

  it("refuses a replayed envelope, an expired one, a missing source and an unpaid fee", async () => {
    const a = funded();
    const b = funded().publicKey();
    const envelope = classicTx(a, [pay(b, "1")]);
    expect((await chain.submit(envelope)).status).toBe("success");
    expect(await chain.submit(envelope)).toMatchObject({ status: "failed", resultCode: "tx_bad_seq", rejected: true });

    const late = classicTx(a, [pay(b, "1")], { maxTime: nowSec() + 10 });
    clock.advance(11_000);
    expect(await chain.submit(late)).toMatchObject({ status: "failed", resultCode: "tx_too_late" });

    const ghost = Keypair.random();
    expect(await chain.submit(classicTx(ghost, [pay(b, "1")], { sequence: "1" }))).toMatchObject({ resultCode: "tx_no_source_account" });

    const poor = funded(2n * BASE_RESERVE_STROOPS);
    expect(await chain.submit(classicTx(poor, [pay(b, "0.0000001")]))).toMatchObject({ resultCode: "tx_insufficient_balance", rejected: true });
  });

  it("charges a failed transaction but rolls back every operation", async () => {
    const a = funded();
    chain.setTrustline(a.publicKey(), "USDC", { balance: 100_000_000n });
    const b = funded().publicKey();
    const c = funded().publicKey();
    const seq = chain.sequenceOf(a.publicKey())!;
    const envelope = classicTx(a, [pay(b, "1"), pay(c, "1", TESTNET_USDC)]);
    const hash = txHashHex(envelope);
    expect(await chain.submit(envelope)).toEqual({
      status: "failed",
      hash,
      resultCode: "tx_failed",
      operationCodes: ["op_success", "op_no_trust"],
      rejected: false,
      via: "horizon",
    });
    expect(chain.xlmOf(a.publicKey())).toBe(FRIENDBOT_STROOPS - 2n * BASE_FEE);
    expect(chain.xlmOf(b)).toBe(FRIENDBOT_STROOPS);
    expect(chain.trustlineOf(a.publicKey(), "USDC")?.balance).toBe(100_000_000n);
    expect(chain.sequenceOf(a.publicKey())).toBe(seq + 1n);
    expect(await chain.lookup(hash)).toEqual({
      status: "failed",
      hash,
      ledger: DEFAULT_START_LEDGER,
      resultCode: "tx_failed",
      operationCodes: ["payment_success", "payment_no_trust"],
      rejected: false,
    });
  });

  it("reports payment failures with Horizon's operation codes", async () => {
    const a = funded();
    const withLine = funded().publicKey();
    chain.setTrustline(withLine, "USDC", { balance: 5n * XLM, limit: 10n * XLM });
    const noLine = funded().publicKey();
    const cases: [string, xdr.Operation, (() => void)?][] = [
      ["op_no_destination", pay(Keypair.random().publicKey(), "1")],
      ["op_underfunded", pay(noLine, "10000")],
      ["op_src_no_trust", pay(withLine, "1", TESTNET_USDC)],
      ["op_no_trust", pay(noLine, "1", TESTNET_USDC), () => chain.setTrustline(a.publicKey(), "USDC", { balance: 100n * XLM })],
      ["op_line_full", pay(withLine, "6", TESTNET_USDC)],
    ];
    for (const [code, op, prepare] of cases) {
      prepare?.();
      const result = await chain.submit(classicTx(a, [op]));
      expect(result, code).toMatchObject({ status: "failed", resultCode: "tx_failed", operationCodes: [code], rejected: false });
    }
  });

  it("lets an issuer pay and receive its own asset without a trustline", async () => {
    const issuer = funded();
    const holder = funded();
    const foo = new Asset("FOO", issuer.publicKey());
    chain.setTrustline(holder.publicKey(), foo);
    expect((await chain.submit(classicTx(issuer, [pay(holder.publicKey(), "10", foo)]))).status).toBe("success");
    expect((await chain.submit(classicTx(holder, [pay(issuer.publicKey(), "4", foo)]))).status).toBe("success");
    expect(chain.trustlineOf(holder.publicKey(), foo)?.balance).toBe(6n * XLM);
  });

  it("creates, updates and removes trustlines with the reserve rules", async () => {
    const a = funded();
    expect((await chain.submit(classicTx(a, [Operation.changeTrust({ asset: TESTNET_USDC })]))).status).toBe("success");
    expect(chain.trustlineOf(a.publicKey(), "USDC")).toEqual({ balance: 0n, limit: INT64_MAX });
    expect((await chain.submit(classicTx(a, [Operation.changeTrust({ asset: TESTNET_USDC, limit: "100" })]))).status).toBe("success");
    expect(chain.trustlineOf(a.publicKey(), "USDC")?.limit).toBe(100n * XLM);

    chain.setTrustline(a.publicKey(), "USDC", { balance: 1n });
    expect(await chain.submit(classicTx(a, [Operation.changeTrust({ asset: TESTNET_USDC, limit: "0" })]))).toMatchObject({ operationCodes: ["op_invalid_limit"] });
    chain.setTrustline(a.publicKey(), "USDC", { balance: 0n });
    expect((await chain.submit(classicTx(a, [Operation.changeTrust({ asset: TESTNET_USDC, limit: "0" })]))).status).toBe("success");
    expect(chain.trustlineOf(a.publicKey(), "USDC")).toBeNull();

    // Enough for the fee but not for the reserve of a new subentry.
    const poor = funded(2n * BASE_RESERVE_STROOPS + BASE_FEE);
    expect(await chain.submit(classicTx(poor, [Operation.changeTrust({ asset: TESTNET_USDC })]))).toMatchObject({ operationCodes: ["op_low_reserve"] });
  });

  it("writes and deletes data entries, including pera.grant", async () => {
    const a = funded();
    expect((await chain.submit(classicTx(a, [Operation.manageData({ name: GRANT_DATA_NAME, value: Buffer.alloc(32, 7) })]))).status).toBe("success");
    expect(await chain.grantRecordHex(a.publicKey())).toBe("07".repeat(32));
    expect((await chain.submit(classicTx(a, [Operation.manageData({ name: GRANT_DATA_NAME, value: null })]))).status).toBe("success");
    expect(await chain.grantRecordHex(a.publicKey())).toBeNull();
    expect(await chain.submit(classicTx(a, [Operation.manageData({ name: GRANT_DATA_NAME, value: null })]))).toMatchObject({
      operationCodes: ["op_data_name_not_found"],
    });
  });

  it("bumps the sequence so envelopes signed for the old one stop working", async () => {
    const a = funded();
    const b = funded().publicKey();
    const stale = classicTx(a, [pay(b, "1")], { sequence: (chain.sequenceOf(a.publicKey())! + 1n).toString() });
    const bumpTo = chain.sequenceOf(a.publicKey())! + 100n;
    expect((await chain.submit(classicTx(a, [Operation.bumpSequence({ bumpTo: bumpTo.toString() })]))).status).toBe("success");
    expect(chain.sequenceOf(a.publicKey())).toBe(bumpTo);
    expect(await chain.submit(stale)).toMatchObject({ resultCode: "tx_bad_seq" });
    expect((await chain.submit(classicTx(a, [pay(b, "1")]))).status).toBe("success");
  });

  it("creates accounts and refuses a low reserve or an existing account", async () => {
    const a = funded();
    const fresh = Keypair.random().publicKey();
    expect((await chain.submit(classicTx(a, [Operation.createAccount({ destination: fresh, startingBalance: "5" })]))).status).toBe("success");
    expect(chain.xlmOf(fresh)).toBe(5n * XLM);
    expect(chain.sequenceOf(fresh)).toBe(BigInt(DEFAULT_START_LEDGER) << 32n);
    expect(await chain.submit(classicTx(a, [Operation.createAccount({ destination: fresh, startingBalance: "5" })]))).toMatchObject({
      operationCodes: ["op_already_exists"],
    });
    expect(
      await chain.submit(classicTx(a, [Operation.createAccount({ destination: Keypair.random().publicKey(), startingBalance: "0.5" })])),
    ).toMatchObject({ operationCodes: ["op_low_reserve"] });
  });

  it("runs strict-send path payments: destMin by default, or what a handler decides", async () => {
    const a = funded();
    chain.setTrustline(a.publicKey(), "USDC");
    const swap = (destMin: string): xdr.Operation =>
      Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: "10", destination: a.publicKey(), destAsset: TESTNET_USDC, destMin, path: [] });

    expect((await chain.submit(classicTx(a, [swap("1.2")]))).status).toBe("success");
    expect(chain.trustlineOf(a.publicKey(), "USDC")?.balance).toBe(12_000_000n);
    expect(chain.xlmOf(a.publicKey())).toBe(FRIENDBOT_STROOPS - 10n * XLM - BASE_FEE);

    const requests: bigint[] = [];
    const off = chain.onPathPayment((req) => {
      requests.push(req.sendAmount, req.destMin);
      return { destAmount: 13_000_000n };
    });
    expect((await chain.submit(classicTx(a, [swap("1.2")]))).status).toBe("success");
    expect(requests).toEqual([100_000_000n, 12_000_000n]);
    expect(chain.trustlineOf(a.publicKey(), "USDC")?.balance).toBe(25_000_000n);
    off();

    chain.onPathPayment(() => ({ fail: "op_too_few_offers" }));
    const failing = classicTx(a, [swap("1.2")]);
    expect(await chain.submit(failing)).toMatchObject({ resultCode: "tx_failed", operationCodes: ["op_too_few_offers"] });
    expect(await chain.lookup(txHashHex(failing))).toMatchObject({ operationCodes: ["path_payment_strict_send_too_few_offers"] });

    chain.onPathPayment(() => ({ destAmount: 1n }));
    expect(await chain.submit(classicTx(a, [swap("1.2")]))).toMatchObject({ operationCodes: ["op_under_dest_min"] });
  });

  it("fails operations it does not model with op_not_supported", async () => {
    const a = funded();
    expect(await chain.submit(classicTx(a, [Operation.setOptions({ homeDomain: "pera.sh" })]))).toMatchObject({
      status: "failed",
      resultCode: "tx_failed",
      operationCodes: ["op_not_supported"],
      rejected: false,
    });
    expect(chain.xlmOf(a.publicKey())).toBe(FRIENDBOT_STROOPS - BASE_FEE);
  });
});

describe("FakeChain submit: fee bumps", () => {
  it("charges the fee source and applies the inner transaction", async () => {
    const a = funded();
    const sponsor = funded();
    const b = funded().publicKey();
    const inner = TransactionBuilder.fromXDR(classicTx(a, [pay(b, "1")]), Networks.TESTNET) as Transaction;
    const fb = TransactionBuilder.buildFeeBumpTransaction(sponsor, "200", inner, Networks.TESTNET);
    fb.sign(sponsor);
    const result = await chain.submit(fb.toXDR());
    expect(result).toMatchObject({ status: "success", hash: Buffer.from(fb.hash()).toString("hex") });
    expect(chain.xlmOf(a.publicKey())).toBe(FRIENDBOT_STROOPS - XLM);
    expect(chain.xlmOf(sponsor.publicKey())).toBe(FRIENDBOT_STROOPS - 2n * BASE_FEE);
  });

  it("needs the fee source's signature on the outer envelope and the source's on the inner one", async () => {
    const a = funded();
    const sponsor = funded();
    const b = funded().publicKey();
    const unsignedOuter = TransactionBuilder.buildFeeBumpTransaction(
      sponsor,
      "200",
      TransactionBuilder.fromXDR(classicTx(a, [pay(b, "1")]), Networks.TESTNET) as Transaction,
      Networks.TESTNET,
    );
    expect(await chain.submit(unsignedOuter.toXDR())).toMatchObject({ resultCode: "tx_bad_auth", rejected: true });
    const unsignedInner = TransactionBuilder.buildFeeBumpTransaction(
      sponsor,
      "200",
      TransactionBuilder.fromXDR(classicTx(a, [pay(b, "1")], { signers: [] }), Networks.TESTNET) as Transaction,
      Networks.TESTNET,
    );
    unsignedInner.sign(sponsor);
    expect(await chain.submit(unsignedInner.toXDR())).toMatchObject({ resultCode: "tx_bad_auth", rejected: true });
  });
});

describe("FakeChain submit: Soroban transactions", () => {
  it("accepts an assembled call: RPC-style result, resource fee charged", async () => {
    const a = funded();
    const tx = await sorobanTx(a, "ping");
    const result = await chain.submit(tx.toXDR());
    expect(result).toMatchObject({ status: "success", hash: txHashHex(tx.toXDR()), ledger: DEFAULT_START_LEDGER, via: "rpc" });
    expect(result.returnValue?.toXDR("base64")).toBe(VOID);
    const declaredInclusion = BigInt(tx.fee) - DEFAULT_RESOURCE_FEE;
    const expectedFee = (declaredInclusion < BASE_FEE ? declaredInclusion : BASE_FEE) + DEFAULT_RESOURCE_FEE;
    expect(chain.xlmOf(a.publicKey())).toBe(FRIENDBOT_STROOPS - expectedFee);
    expect((await chain.lookup(result.hash)).returnValue?.toXDR("base64")).toBe(VOID);
  });

  it("applies the balance changes and return value an invoke handler gives", async () => {
    const a = funded();
    chain.setTrustline(a.publicKey(), "USDC", { balance: 100n * XLM });
    chain.setTokenBalance(TOKEN, a.publicKey(), 10n);
    const seen: number[] = [];
    chain.onInvoke(CONTRACT, "tip", (args) => {
      seen.push(args.length);
      return {
        returnValue: xdr.ScVal.scvU32(7),
        transfers: [
          { token: USDC.sac, from: a.publicKey(), to: CONTRACT, amount: 40n * XLM },
          { token: TOKEN, from: a.publicKey(), to: CONTRACT, amount: 4n },
        ],
      };
    });
    const result = await chain.submit((await sorobanTx(a, "tip", [xdr.ScVal.scvU32(1)])).toXDR());
    expect(result.status).toBe("success");
    expect(result.returnValue?.toXDR("base64")).toBe(xdr.ScVal.scvU32(7).toXDR("base64"));
    expect(seen).toEqual([1]);
    expect(chain.trustlineOf(a.publicKey(), "USDC")?.balance).toBe(60n * XLM);
    expect(chain.tokenBalanceOf(USDC.sac, CONTRACT)).toBe(40n * XLM);
    expect(chain.tokenBalanceOf(TOKEN, a.publicKey())).toBe(6n);
    expect(chain.tokenBalanceOf(TOKEN, CONTRACT)).toBe(4n);
  });

  it("traps a call whose transfers cannot be applied and keeps the earlier ones undone", async () => {
    const a = funded();
    chain.setTrustline(a.publicKey(), "USDC", { balance: 10n * XLM });
    chain.onInvoke(CONTRACT, "tip", () => ({
      transfers: [
        { token: USDC.sac, from: a.publicKey(), to: CONTRACT, amount: 5n * XLM },
        { token: USDC.sac, from: a.publicKey(), to: CONTRACT, amount: 50n * XLM },
      ],
    }));
    const tx = await sorobanTx(a, "tip");
    const result = await chain.submit(tx.toXDR());
    expect(result).toMatchObject({
      status: "failed",
      resultCode: "tx_failed",
      operationCodes: ["invoke_host_function_trapped"],
      rejected: false,
      ledger: DEFAULT_START_LEDGER,
      via: "rpc",
    });
    expect(chain.trustlineOf(a.publicKey(), "USDC")?.balance).toBe(10n * XLM);
    expect(chain.tokenBalanceOf(USDC.sac, CONTRACT)).toBe(0n);
  });

  it("fails the operation with the code an invoke handler names", async () => {
    const a = funded();
    chain.onInvoke(CONTRACT, "ping", () => ({ fail: "invoke_host_function_resource_limit_exceeded" }));
    expect(await chain.submit((await sorobanTx(a, "ping")).toXDR())).toMatchObject({ operationCodes: ["invoke_host_function_resource_limit_exceeded"] });
  });

  it("checks address-credential signatures, their expiry and nonce reuse", async () => {
    const source = funded();
    const alice = funded();
    const { sequence } = chain.currentLedger();
    const signed = await authorizeEntry(byAddress(alice.publicKey(), 0, call(CONTRACT, "ping", [])), alice, sequence + 2, Networks.TESTNET);

    expect((await chain.submit(sorobanTxWithOp(source, invoke(CONTRACT, "ping", [], [signed])))).status).toBe("success");
    // The same nonce again.
    expect(await chain.submit(sorobanTxWithOp(source, invoke(CONTRACT, "ping", [], [signed])))).toMatchObject({
      operationCodes: ["invoke_host_function_trapped"],
    });

    // A signature over another invocation.
    const fresh = await authorizeEntry(byAddress(alice.publicKey(), 0, call(CONTRACT, "ping", [])), alice, sequence + 2, Networks.TESTNET);
    const swapped = new xdr.SorobanAuthorizationEntry({ credentials: fresh.credentials, rootInvocation: call(CONTRACT, "tip", []) });
    const chain2 = new FakeChain({ clock });
    chain2.fund(source.publicKey());
    chain2.fund(alice.publicKey());
    const viaChain2 = (op: xdr.Operation): string => {
      const tx = new TransactionBuilder(new Account(source.publicKey(), chain2.sequenceOf(source.publicKey())!.toString()), {
        fee: String(BASE_FEE + DEFAULT_RESOURCE_FEE),
        networkPassphrase: Networks.TESTNET,
        timebounds: { minTime: 0, maxTime: nowSec() + 300 },
      })
        .setSorobanData(new SorobanDataBuilder().setResourceFee(DEFAULT_RESOURCE_FEE).build())
        .addOperation(op)
        .build();
      tx.sign(source);
      return tx.toXDR();
    };
    expect(await chain2.submit(viaChain2(invoke(CONTRACT, "tip", [], [swapped])))).toMatchObject({ operationCodes: ["invoke_host_function_trapped"] });
    expect((await chain2.submit(viaChain2(invoke(CONTRACT, "ping", [], [fresh])))).status).toBe("success");

    // Expired: signatureExpirationLedger is behind the current ledger (a fresh chain, so the nonce is unused).
    const expiring = await authorizeEntry(byAddress(alice.publicKey(), 0, call(CONTRACT, "ping", [])), alice, sequence + 1, Networks.TESTNET);
    clock.advance(10_000);
    const chain3 = new FakeChain({ clock, startLedger: sequence + 2 });
    chain3.fund(source.publicKey());
    chain3.fund(alice.publicKey());
    const tx3 = new TransactionBuilder(new Account(source.publicKey(), chain3.sequenceOf(source.publicKey())!.toString()), {
      fee: String(BASE_FEE + DEFAULT_RESOURCE_FEE),
      networkPassphrase: Networks.TESTNET,
      timebounds: { minTime: 0, maxTime: nowSec() + 300 },
    })
      .setSorobanData(new SorobanDataBuilder().setResourceFee(DEFAULT_RESOURCE_FEE).build())
      .addOperation(invoke(CONTRACT, "ping", [], [expiring]))
      .build();
    tx3.sign(source);
    expect(await chain3.submit(tx3.toXDR())).toMatchObject({ operationCodes: ["invoke_host_function_trapped"] });
  });

  it("traps an address credential for an account that does not exist", async () => {
    const source = funded();
    const ghost = Keypair.random();
    const signed = await authorizeEntry(byAddress(ghost.publicKey(), 0, call(CONTRACT, "ping", [])), ghost, chain.currentLedger().sequence + 5, Networks.TESTNET);
    expect(await chain.submit(sorobanTxWithOp(source, invoke(CONTRACT, "ping", [], [signed])))).toMatchObject({
      operationCodes: ["invoke_host_function_trapped"],
    });
  });
});

describe("FakeChain scripted outcomes", () => {
  it("failNext: a rejected code leaves state alone, an applied one charges the fee", async () => {
    const a = funded();
    const b = funded().publicKey();
    chain.failNext({ resultCode: "tx_bad_seq" });
    const first = classicTx(a, [pay(b, "1")]);
    expect(await chain.submit(first)).toEqual({ status: "failed", hash: txHashHex(first), resultCode: "tx_bad_seq", rejected: true, via: "horizon" });
    expect(chain.xlmOf(a.publicKey())).toBe(FRIENDBOT_STROOPS);
    expect(await chain.lookup(txHashHex(first))).toMatchObject({ status: "unknown" });

    // Only the next submission was scripted: the same envelope now goes through.
    expect((await chain.submit(first)).status).toBe("success");

    chain.failNext({ resultCode: "tx_failed", operationCodes: ["op_underfunded"] });
    const second = classicTx(a, [pay(b, "1")]);
    expect(await chain.submit(second)).toEqual({
      status: "failed",
      hash: txHashHex(second),
      resultCode: "tx_failed",
      operationCodes: ["op_underfunded"],
      rejected: false,
      via: "horizon",
    });
    expect(chain.xlmOf(b)).toBe(FRIENDBOT_STROOPS + XLM);
    expect(chain.xlmOf(a.publicKey())).toBe(FRIENDBOT_STROOPS - XLM - 2n * BASE_FEE);
    expect(await chain.lookup(txHashHex(second))).toMatchObject({ status: "failed", ledger: DEFAULT_START_LEDGER, rejected: false });

    chain.failNext({ resultCode: "tx_failed", rejected: true });
    const third = classicTx(a, [pay(b, "1")]);
    expect(await chain.submit(third)).toMatchObject({ rejected: true });
    expect(chain.xlmOf(a.publicKey())).toBe(FRIENDBOT_STROOPS - XLM - 2n * BASE_FEE);
  });

  it("timeoutNext: unknown now; applied or not decides what lookup finds later", async () => {
    const a = funded();
    const b = funded().publicKey();
    chain.timeoutNext({ applied: false });
    const lost = classicTx(a, [pay(b, "1")]);
    expect(await chain.submit(lost)).toEqual({ status: "unknown", hash: txHashHex(lost), via: "horizon" });
    expect(chain.xlmOf(b)).toBe(FRIENDBOT_STROOPS);
    expect(await chain.lookup(txHashHex(lost))).toEqual({ status: "unknown", hash: txHashHex(lost) });

    chain.timeoutNext({ applied: true });
    expect((await chain.submit(lost)).status).toBe("unknown");
    expect(chain.xlmOf(b)).toBe(FRIENDBOT_STROOPS + XLM);
    expect(await chain.lookup(txHashHex(lost))).toEqual({ status: "success", hash: txHashHex(lost), ledger: DEFAULT_START_LEDGER });

    // An envelope the network would refuse never lands, even when "applied".
    chain.timeoutNext({ applied: true });
    expect((await chain.submit(lost)).status).toBe("unknown");
    expect(chain.xlmOf(b)).toBe(FRIENDBOT_STROOPS + XLM);
    expect(chain.submissions.map((s) => s.result.status)).toEqual(["unknown", "unknown", "unknown"]);
  });

  it("stallNext: submit never answers; forward decides whether the envelope reached the network", async () => {
    const a = funded();
    const b = funded().publicKey();
    const never = Symbol("pending");
    const settled = (p: Promise<unknown>) => Promise.race([p, new Promise((resolve) => setTimeout(() => resolve(never), 20))]);

    const lostHash = chain.stallNext({ forward: false });
    const lost = classicTx(a, [pay(b, "1")]);
    expect(await settled(chain.submit(lost))).toBe(never);
    expect(await lostHash).toBe(txHashHex(lost));
    expect(chain.xlmOf(b)).toBe(FRIENDBOT_STROOPS);
    expect(await chain.lookup(txHashHex(lost))).toEqual({ status: "unknown", hash: txHashHex(lost) });
    expect(chain.submissions).toHaveLength(0);

    const reachedHash = chain.stallNext({ forward: true });
    expect(await settled(chain.submit(lost))).toBe(never);
    expect(await reachedHash).toBe(txHashHex(lost));
    expect(chain.xlmOf(b)).toBe(FRIENDBOT_STROOPS + XLM);
    expect(await chain.lookup(txHashHex(lost))).toEqual({ status: "success", hash: txHashHex(lost), ledger: DEFAULT_START_LEDGER });
    expect(chain.submissions.map((x) => x.result.status)).toEqual(["success"]);
  });

  it("throws invalid_xdr for garbage without consuming a scripted outcome", async () => {
    const a = funded();
    chain.failNext({ resultCode: "tx_bad_seq" });
    await expect(chain.submit("not-xdr")).rejects.toMatchObject({ code: "invalid_xdr" });
    expect(await chain.submit(classicTx(a, [pay(funded().publicKey(), "1")]))).toMatchObject({ resultCode: "tx_bad_seq" });
    expect(chain.submissions).toHaveLength(1);
    await expect(chain.lookup("abc")).rejects.toMatchObject({ code: "invalid_hash" });
  });
});

describe("FakeChain contract specs and strict-send paths", () => {
  it("serves registered specs and refuses unknown contracts like fetchContractSpec", async () => {
    chain.registerContractSpec(CONTRACT, contractSpecOf([{ name: "ping", inputs: [{ name: "note", type: "string" }] }, { name: "tip", inputs: [{ name: "from", type: "address" }, { name: "amount", type: "i128" }], output: "u32" }]));
    const spec = await chain.contractSpec(CONTRACT);
    expect(spec.funcs().map((f) => f.name.toString())).toEqual(["ping", "tip"]);
    const from = Keypair.random().publicKey();
    expect(spec.funcArgsToScVals("tip", { from, amount: 5n })).toHaveLength(2);
    await expect(chain.contractSpec(TOKEN)).rejects.toMatchObject({ code: "contract_spec_unavailable" });
    await expect(chain.contractSpec("CNOPE")).rejects.toMatchObject({ code: "invalid_contract" });
  });

  it("answers strict-send queries from what the test set, as copies, and records them", async () => {
    const path = { sourceAsset: Asset.native(), sourceAmount: "100000000", destAsset: TESTNET_USDC, destinationAmount: "12000000", path: [] as Asset[] };
    const query = { sourceAsset: Asset.native(), sourceAmount: "100000000", destAsset: TESTNET_USDC };
    expect(await chain.strictSendPaths(query)).toEqual([]);
    chain.setStrictSendPaths([path]);
    const got = await chain.strictSendPaths(query);
    expect(got).toEqual([path]);
    got[0]!.path.push(Asset.native());
    expect((await chain.strictSendPaths(query))[0]?.path).toEqual([]);
    chain.setStrictSendPaths((q) => (q.sourceAmount === "1" ? [] : [path]));
    expect(await chain.strictSendPaths({ ...query, sourceAmount: "1" })).toEqual([]);
    expect(chain.pathQueries).toHaveLength(4);
  });

  it("refuses the inputs findStrictSendPaths refuses", async () => {
    const base = { sourceAsset: Asset.native(), destAsset: TESTNET_USDC };
    await expect(chain.strictSendPaths({ ...base, sourceAmount: "0" })).rejects.toMatchObject({ code: "swap_invalid_amount" });
    await expect(chain.strictSendPaths({ ...base, sourceAmount: "-1" })).rejects.toMatchObject({ code: "swap_invalid_amount" });
    await expect(chain.strictSendPaths({ ...base, sourceAmount: "1.5" })).rejects.toMatchObject({ code: "swap_invalid_amount" });
    await expect(chain.strictSendPaths({ sourceAsset: TESTNET_USDC, destAsset: TESTNET_USDC, sourceAmount: "1" })).rejects.toMatchObject({ code: "swap_same_asset" });
    expect(chain.pathQueries).toHaveLength(0);
  });
});

describe("FakeChain x402 settlements", () => {
  const owner = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 0x0a));
  const payee = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 0x0b));
  /** The payment's window: the 121 ledgers through `end`. */
  const window = (end: number, over: Partial<{ amount: string; nonce: string; to: string }> = {}) => ({
    asset: USDC.sac,
    from: owner,
    to: over.to ?? payee,
    amount: over.amount ?? "100000",
    nonce: over.nonce ?? "42",
    startLedger: end - 121,
    endLedger: end,
  });

  it("finds a settlement by asset, payer, payee, amount and nonce inside the window, and records every query", async () => {
    const end = chain.currentLedger().sequence + 10;
    const hash = chain.settleX402({ from: owner, to: payee, amount: 100_000n, nonce: 42n });
    expect(sacContractId("USDC")).toBe(USDC.sac);
    const latestLedger = chain.currentLedger().sequence;
    expect(await chain.findAuthorizedTransfer(window(end))).toEqual({ status: "found", txHash: hash, ledger: latestLedger, successful: true, latestLedger });
    // Anything else of the payment differs: not this one, and the window is still open.
    for (const over of [{ amount: "100001" }, { nonce: "43" }, { to: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 0x0c)) }]) {
      expect(await chain.findAuthorizedTransfer(window(end, over))).toEqual({ status: "not_yet", latestLedger });
    }
    expect(chain.transferQueries).toHaveLength(4);
    expect(chain.transferQueries[0]).toEqual(window(end));
  });

  it("is not_yet while the window is open, then absent; a settlement that only failed counts once it closed", async () => {
    const end = chain.currentLedger().sequence + 2;
    expect(await chain.findAuthorizedTransfer(window(end))).toMatchObject({ status: "not_yet" });
    chain.settleX402({ from: owner, to: payee, amount: "100000", nonce: "42", successful: false, hash: "f".repeat(64) });
    expect(await chain.findAuthorizedTransfer(window(end))).toMatchObject({ status: "not_yet" });
    clock.advance(15_000);
    expect(await chain.findAuthorizedTransfer(window(end))).toMatchObject({ status: "found", txHash: "f".repeat(64), successful: false, latestLedger: end + 1 });
    expect(await chain.findAuthorizedTransfer(window(end, { nonce: "7" }))).toEqual({ status: "absent", latestLedger: end + 1 });
    // One after the window does not count.
    chain.settleX402({ from: owner, to: payee, amount: "100000", nonce: "8" });
    expect(await chain.findAuthorizedTransfer(window(end, { nonce: "8" }))).toEqual({ status: "absent", latestLedger: end + 1 });
  });

  it("is unavailable below the retention floor or while lookups fail, and refuses a window that ends before it starts", async () => {
    const end = chain.currentLedger().sequence;
    chain.setOldestLedger(end - 100);
    expect(await chain.findAuthorizedTransfer(window(end))).toEqual({ status: "unavailable", reason: `ledger ${end - 121} is older than the oldest ledger RPC keeps (${end - 100})` });
    chain.setOldestLedger(1);
    chain.failTransferLookups("RPC is down");
    expect(await chain.findAuthorizedTransfer(window(end))).toEqual({ status: "unavailable", reason: "RPC is down" });
    chain.failTransferLookups(null);
    expect(await chain.findAuthorizedTransfer(window(end))).toMatchObject({ status: "not_yet" });
    await expect(chain.findAuthorizedTransfer({ ...window(end), startLedger: end + 1 })).rejects.toMatchObject({ code: "invalid_ledger" });
  });
});
