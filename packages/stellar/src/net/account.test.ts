import { Address, Horizon, Keypair, NotFoundError, rpc, xdr } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FRIENDBOT_URL, HORIZON_URL, RPC_URL, USDC, XLM_SAC } from "@pera/core/constants";
import { accountExists, friendbot, getAccountSequence, getLatestLedger, getLatestLedgerInfo } from "./account";
import { getBalances } from "./balances";
import { configureStellar, getHorizon, getRpc, resetStellar, stellarEndpoints, stellarFetch } from "./clients";
import { readDataEntry, readGrantRecordHex } from "./data";
import { fetchContractSpec } from "./spec";

const owner = Keypair.random().publicKey();
const RULES = "ab".repeat(32);

function fakeRpc(over: Record<string, unknown>) {
  configureStellar({ rpc: over as unknown as rpc.Server });
  return over;
}

function fakeFetch(handler: (url: string) => Response | Promise<Response>) {
  const fn = vi.fn(async (input: RequestInfo | URL) => handler(String(input)));
  configureStellar({ fetch: fn as unknown as typeof fetch });
  return fn;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The contract a simulated read targets. */
function calledContract(tx: { operations: { func: xdr.HostFunction }[] }): { contract: string; fn: string } {
  const func = tx.operations[0]!.func;
  if (func.type !== "hostFunctionTypeInvokeContract") throw new Error("expected invokeContract");
  return { contract: Address.fromScAddress(func.invokeContract.contractAddress).toString(), fn: func.invokeContract.functionName.toString() };
}

afterEach(() => resetStellar());

describe("clients", () => {
  it("default to testnet and are singletons", () => {
    expect(stellarEndpoints()).toEqual({ rpcUrl: RPC_URL, horizonUrl: HORIZON_URL, friendbotUrl: FRIENDBOT_URL });
    expect(getRpc()).toBe(getRpc());
    expect(getHorizon()).toBe(getHorizon());
    expect(getRpc().serverURL.toString()).toBe(`${RPC_URL}/`);
    expect(stellarFetch()).toBe(globalThis.fetch);
  });

  it("can be reconfigured and reset", () => {
    const before = getRpc();
    configureStellar({ rpcUrl: "http://localhost:8000/rpc" });
    expect(getRpc()).not.toBe(before);
    expect(getRpc().serverURL.toString()).toBe("http://localhost:8000/rpc");
    const fake = {} as rpc.Server;
    configureStellar({ rpc: fake });
    expect(getRpc()).toBe(fake);
    resetStellar();
    expect(stellarEndpoints().rpcUrl).toBe(RPC_URL);
    expect(getRpc()).not.toBe(fake);
  });
});

describe("latest ledger", () => {
  it("reads sequence and close time from getHealth", async () => {
    const server = fakeRpc({
      getHealth: vi.fn(async () => ({ status: "healthy", latestLedger: 321, latestLedgerCloseTime: "1797192157", oldestLedger: 1, ledgerRetentionWindow: 10 })),
      getLatestLedger: vi.fn(),
    });
    expect(await getLatestLedgerInfo()).toEqual({ sequence: 321, closeTime: 1_797_192_157 });
    expect(await getLatestLedger()).toBe(321);
    expect(server.getLatestLedger).not.toHaveBeenCalled();
  });

  it("falls back to getLatestLedger when getHealth fails or lacks the close time", async () => {
    const getLatestLedgerFn = vi.fn(async () => ({ id: "x", sequence: 400, protocolVersion: "30", closeTime: "1797192200" }));
    fakeRpc({ getHealth: vi.fn(async () => Promise.reject(new Error("latency too high"))), getLatestLedger: getLatestLedgerFn });
    expect(await getLatestLedgerInfo()).toEqual({ sequence: 400, closeTime: 1_797_192_200 });

    fakeRpc({ getHealth: vi.fn(async () => ({ status: "healthy", latestLedger: 401 })), getLatestLedger: getLatestLedgerFn });
    expect(await getLatestLedger()).toBe(400);
    expect(getLatestLedgerFn).toHaveBeenCalledTimes(2);
  });

  it("is rpc_error when neither call answers usefully", async () => {
    fakeRpc({ getHealth: vi.fn(async () => Promise.reject(new Error("503"))), getLatestLedger: vi.fn(async () => Promise.reject(new Error("503"))) });
    await expect(getLatestLedger()).rejects.toMatchObject({ code: "rpc_error" });
    fakeRpc({ getHealth: vi.fn(async () => Promise.reject(new Error("503"))), getLatestLedger: vi.fn(async () => ({ sequence: 5 })) });
    await expect(getLatestLedgerInfo()).rejects.toMatchObject({ code: "rpc_error" });
  });
});

describe("account reads", () => {
  it("reads the sequence from the ledger entry", async () => {
    const getLedgerEntries = vi.fn(async (key: xdr.LedgerKey) => {
      expect(key.type).toBe("account");
      return { entries: [{ val: { type: "account", account: { seqNum: 98765432109876n } } }], latestLedger: 5 };
    });
    fakeRpc({ getLedgerEntries });
    expect(await getAccountSequence(owner)).toBe("98765432109876");
    expect(await accountExists(owner)).toBe(true);
  });

  it("tells a missing account apart from an RPC failure", async () => {
    fakeRpc({ getLedgerEntries: vi.fn(async () => ({ entries: [], latestLedger: 5 })) });
    expect(await accountExists(owner)).toBe(false);
    await expect(getAccountSequence(owner)).rejects.toMatchObject({ code: "account_not_found" });

    fakeRpc({ getLedgerEntries: vi.fn(async () => Promise.reject(new Error("503"))) });
    await expect(accountExists(owner)).rejects.toMatchObject({ code: "rpc_error" });
    await expect(getAccountSequence(owner)).rejects.toMatchObject({ code: "rpc_error" });
  });

  it("validates the address", async () => {
    await expect(accountExists(XLM_SAC)).rejects.toMatchObject({ code: "invalid_address" });
  });
});

describe("friendbot", () => {
  it("funds, tolerates an already funded account and reports other failures", async () => {
    const fetchFn = fakeFetch(() => json({ hash: "x" }));
    await friendbot(owner);
    expect(fetchFn.mock.calls[0]![0]).toBe(`${FRIENDBOT_URL}/?addr=${owner}`);

    fakeFetch(() => new Response("op_already_exists: createAccountAlreadyExist", { status: 400 }));
    await expect(friendbot(owner)).resolves.toBeUndefined();

    fakeFetch(() => new Response("boom", { status: 500 }));
    await expect(friendbot(owner)).rejects.toMatchObject({ code: "friendbot_failed", details: { status: 500 } });

    fakeFetch(() => Promise.reject(new Error("ENOTFOUND")));
    await expect(friendbot(owner)).rejects.toMatchObject({ code: "friendbot_failed" });
  });
});

describe("data entries and the grant record", () => {
  it("reads a data entry straight from Horizon", async () => {
    const value = Buffer.from(RULES, "hex").toString("base64");
    const fetchFn = fakeFetch(() => json({ value }));
    expect(await readDataEntry(owner, "pera.grant")).toBe(value);
    expect(fetchFn.mock.calls[0]![0]).toBe(`${HORIZON_URL}/accounts/${owner}/data/pera.grant`);
    expect(await readGrantRecordHex(owner)).toBe(RULES);
    // Every call reads Horizon again: nothing is cached.
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("encodes the name and honours a configured Horizon URL", async () => {
    configureStellar({ horizonUrl: "http://localhost:8000/" });
    const fetchFn = fakeFetch(() => json({ value: "AA==" }));
    await readDataEntry(owner, "a b/c");
    expect(fetchFn.mock.calls[0]![0]).toBe(`http://localhost:8000/accounts/${owner}/data/a%20b%2Fc`);
  });

  it("reads absent entries (or accounts) as null and other failures as horizon_error", async () => {
    fakeFetch(() => json({ status: 404 }, 404));
    expect(await readDataEntry(owner, "pera.grant")).toBeNull();
    expect(await readGrantRecordHex(owner)).toBeNull();

    fakeFetch(() => json({ status: 500 }, 500));
    await expect(readGrantRecordHex(owner)).rejects.toMatchObject({ code: "horizon_error" });

    fakeFetch(() => json({ nope: true }));
    await expect(readDataEntry(owner, "pera.grant")).rejects.toMatchObject({ code: "horizon_error" });

    fakeFetch(() => Promise.reject(new Error("ECONNRESET")));
    await expect(readGrantRecordHex(owner)).rejects.toMatchObject({ code: "horizon_error" });

    await expect(readDataEntry(owner, "x".repeat(65))).rejects.toMatchObject({ code: "invalid_data_name" });
    await expect(readDataEntry(owner, "")).rejects.toMatchObject({ code: "invalid_data_name" });
  });

  it("reads a value that is not a 32-byte hash as no grant", async () => {
    fakeFetch(() => json({ value: Buffer.from("hello").toString("base64") }));
    expect(await readGrantRecordHex(owner)).toBeNull();
  });
});

describe("getBalances", () => {
  const horizonAccount = {
    balances: [
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC.issuer, balance: "12.5000000", limit: "922337203685.4775807" },
      { asset_type: "native", balance: "9999.9999900" },
      { asset_type: "liquidity_pool_shares", liquidity_pool_id: "ab", balance: "1.0000000", limit: "1" },
    ],
  };

  it("lists XLM first and every trustline in stroops", async () => {
    configureStellar({ horizon: { loadAccount: vi.fn(async () => horizonAccount) } as unknown as Horizon.Server });
    const res = await getBalances(owner);
    expect(res).toEqual({
      address: owner,
      exists: true,
      xlm: "99999999900",
      classic: [
        { asset: XLM_SAC, code: "XLM", issuer: null, amount: "99999999900" },
        { asset: USDC.sac, code: "USDC", issuer: USDC.issuer, amount: "125000000", limit: "9223372036854775807" },
      ],
      tokens: [],
    });
  });

  it("reads SEP-41 balances by simulation and reports a failing token without throwing", async () => {
    const good = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
    const bad = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
    const simulateTransaction = vi.fn(async (tx: { operations: { func: xdr.HostFunction }[] }) => {
      const { contract, fn } = calledContract(tx);
      if (contract === bad) return { id: "1", _parsed: true, latestLedger: 1, events: [], error: "HostError: Error(Contract, #13)" };
      const retval =
        fn === "balance" ? xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 4200n })) : fn === "decimals" ? xdr.ScVal.scvU32(6) : xdr.ScVal.scvString("TOK");
      return { id: "1", _parsed: true, latestLedger: 1, events: [], minResourceFee: "0", result: { auth: [], retval } };
    });
    configureStellar({
      horizon: { loadAccount: vi.fn(async () => Promise.reject(new NotFoundError("not found", { status: 404 }))) } as unknown as Horizon.Server,
      rpc: { simulateTransaction } as unknown as rpc.Server,
    });
    const res = await getBalances(owner, { tokens: [good, bad] });
    expect(res.exists).toBe(false);
    expect(res.xlm).toBe("0");
    expect(res.classic).toEqual([]);
    expect(res.tokens[0]).toEqual({ contract: good, amount: "4200", decimals: 6, symbol: "TOK" });
    expect(res.tokens[1]).toMatchObject({ contract: bad, amount: null });
    expect(res.tokens[1]!.error).toMatch(/contract error #13/);
    // balance(id) is asked for the holder.
    const balanceCall = simulateTransaction.mock.calls.find(([tx]) => calledContract(tx).fn === "balance")!;
    const func = balanceCall[0].operations[0]!.func;
    if (func.type !== "hostFunctionTypeInvokeContract") throw new Error("expected invokeContract");
    expect(Address.fromScVal(func.invokeContract.args[0]!).toString()).toBe(owner);
  });

  it("throws horizon_error for failures other than a missing account", async () => {
    configureStellar({ horizon: { loadAccount: vi.fn(async () => Promise.reject(new Error("502"))) } as unknown as Horizon.Server });
    await expect(getBalances(owner)).rejects.toMatchObject({ code: "horizon_error" });
    await expect(getBalances(owner, { tokens: [owner] })).rejects.toMatchObject({ code: "invalid_contract" });
  });
});

describe("fetchContractSpec", () => {
  it("returns the embedded spec for a Stellar Asset Contract", async () => {
    const getContractInstance = vi.fn(async () => ({ executable: { type: "contractExecutableStellarAsset" } }));
    fakeRpc({ getContractInstance });
    const spec = await fetchContractSpec(XLM_SAC);
    expect(getContractInstance).toHaveBeenCalledWith(XLM_SAC);
    expect(spec.getFunc("transfer").inputs.map((i) => i.name.toString())).toEqual(["from", "to", "amount"]);
  });

  it("reads the contractspecv0 section of a Wasm contract", async () => {
    const leb128 = (n: number): number[] => {
      const out: number[] = [];
      do {
        const low = n & 0x7f;
        n >>>= 7;
        out.push(n ? low | 0x80 : low);
      } while (n);
      return out;
    };
    const ping = xdr.ScSpecEntry.scSpecEntryFunctionV0(
      new xdr.ScSpecFunctionV0({
        doc: "",
        name: "ping",
        inputs: [new xdr.ScSpecFunctionInputV0({ doc: "", name: "note", type: xdr.ScSpecTypeDef.scSpecTypeString() })],
        outputs: [],
      }),
    );
    // A minimal module: magic, version, one custom section holding the spec entries.
    const name = new TextEncoder().encode("contractspecv0");
    const body = [...leb128(name.length), ...name, ...ping.toXdr()];
    const wasm = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x00, ...leb128(body.length), ...body]);
    const wasmHash = new Uint8Array(32).fill(9);
    const getContractWasmByHash = vi.fn(async () => wasm);
    const executable = xdr.ContractExecutable.contractExecutableWasm(wasmHash);
    fakeRpc({ getContractInstance: vi.fn(async () => ({ executable })), getContractWasmByHash });
    const spec = await fetchContractSpec(XLM_SAC);
    expect(spec.funcs().map((f) => f.name.toString())).toEqual(["ping"]);
    expect(getContractWasmByHash.mock.calls[0]).toEqual([wasmHash]);
  });

  it("wraps failures", async () => {
    fakeRpc({ getContractInstance: vi.fn(async () => Promise.reject(new Error("contract not found"))) });
    await expect(fetchContractSpec(XLM_SAC)).rejects.toMatchObject({ code: "contract_spec_unavailable" });
    await expect(fetchContractSpec(owner)).rejects.toMatchObject({ code: "invalid_contract" });
  });
});
