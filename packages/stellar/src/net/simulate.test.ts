import { Address, Keypair, SorobanDataBuilder, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { XLM_SAC } from "@pera/core/constants";
import { buildContractCallTx } from "../pure/contract-call";
import { txHashHex } from "../pure/sign";
import { configureStellar, resetStellar } from "./clients";
import {
  SIMULATION_SOURCE,
  assemble,
  decodeContractErrorCode,
  prepareContractCall,
  readContract,
  simulate,
  simulateRaw,
  trySimulate,
} from "./simulate";

const owner = Keypair.random().publicKey();

const success = (retval: xdr.ScVal = xdr.ScVal.scvVoid(), auth: xdr.SorobanAuthorizationEntry[] = []): rpc.Api.SimulateTransactionSuccessResponse => ({
  id: "1",
  _parsed: true,
  latestLedger: 4242,
  events: [],
  minResourceFee: "5000",
  transactionData: new SorobanDataBuilder().setResourceFee(5000),
  result: { auth, retval },
});

const failure = (error: string): rpc.Api.SimulateTransactionErrorResponse => ({ id: "1", _parsed: true, latestLedger: 4242, events: [], error });

function fakeRpc(over: Record<string, unknown>) {
  const server = { ...over };
  configureStellar({ rpc: server as unknown as rpc.Server });
  return server;
}

const callTx = () =>
  buildContractCallTx({ source: owner, sequence: "9", contract: XLM_SAC, fn: "transfer", args: [new Address(owner).toScVal()] });

afterEach(() => resetStellar());

describe("decodeContractErrorCode", () => {
  it("extracts the contract error number", () => {
    expect(decodeContractErrorCode("HostError: Error(Contract, #3)\n\nEvent log (newest first): ...")).toBe(3);
    expect(decodeContractErrorCode("Error(Contract,#3221)")).toBe(3221);
    expect(decodeContractErrorCode("HostError: Error(Storage, MissingValue)")).toBeNull();
  });
});

describe("simulate", () => {
  it("returns a successful simulation", async () => {
    const sim = success(xdr.ScVal.scvU32(1));
    fakeRpc({ simulateTransaction: vi.fn(async () => sim) });
    expect(await simulate(callTx())).toBe(sim);
  });

  it("throws simulation_failed with the decoded contract error code", async () => {
    const error = `HostError: Error(Contract, #10)\n\nEvent log (newest first):\n${"x".repeat(5000)}`;
    fakeRpc({ simulateTransaction: vi.fn(async () => failure(error)) });
    await expect(simulate(callTx())).rejects.toMatchObject({
      code: "simulation_failed",
      details: { contractErrorCode: 10, latestLedger: 4242 },
    });
    try {
      await simulate(callTx());
    } catch (e) {
      const details = (e as { details: { error: string } }).details;
      expect(details.error.length).toBeLessThanOrEqual(2001);
      expect((e as Error).message).toBe("simulation failed with contract error #10: HostError: Error(Contract, #10)");
    }
  });

  it("asks for a restore when archived entries are needed", async () => {
    const restore = { ...success(), restorePreamble: { minResourceFee: "77", transactionData: new SorobanDataBuilder() } };
    fakeRpc({ simulateTransaction: vi.fn(async () => restore) });
    await expect(simulate(callTx())).rejects.toMatchObject({ code: "simulation_restore_required" });
  });

  it("trySimulate returns failures instead of throwing; transport errors are rpc_error", async () => {
    fakeRpc({ simulateTransaction: vi.fn(async () => failure("HostError: Error(Contract, #2)")) });
    const sim = await trySimulate(callTx());
    expect(rpc.Api.isSimulationError(sim)).toBe(true);

    fakeRpc({ simulateTransaction: vi.fn(async () => Promise.reject(new Error("ECONNRESET"))) });
    await expect(trySimulate(callTx())).rejects.toMatchObject({ code: "rpc_error" });

    const raw = { id: "1", latestLedger: 1, error: "x" };
    fakeRpc({ _simulateTransaction: vi.fn(async () => raw) });
    expect(await simulateRaw(callTx())).toBe(raw);
  });
});

describe("assemble and prepareContractCall", () => {
  it("assemble applies resource data, fee and auth from the simulation", () => {
    const tx = callTx();
    const assembled = assemble(tx, success());
    expect(assembled.fee).toBe("5100"); // 100 inclusion + 5000 resource fee
    expect(assembled.sequence).toBe(tx.sequence);
    expect(assembled.timeBounds).toEqual(tx.timeBounds);
    const env = assembled.toEnvelope();
    if (env.type !== "envelopeTypeTx") throw new Error("expected a v1 envelope");
    expect(env.v1.tx.ext.type).toBe("sorobanData");
  });

  it("assemble refuses a failed simulation", () => {
    expect(() => assemble(callTx(), failure("boom"))).toThrow(expect.objectContaining({ code: "assemble_failed" }));
  });

  it("prepareContractCall builds on the RPC sequence, simulates and assembles", async () => {
    const server = fakeRpc({
      getLedgerEntries: vi.fn(async () => ({ entries: [{ val: { type: "account", account: { seqNum: 1234n } } }], latestLedger: 1 })),
      simulateTransaction: vi.fn(async () => success()),
    });
    const prepared = await prepareContractCall({ source: owner, contract: XLM_SAC, fn: "transfer", args: [], timeoutSec: 60 });
    expect(prepared.sequence).toBe("1234");
    expect(prepared.transaction.sequence).toBe("1235");
    expect(prepared.latestLedger).toBe(4242);
    expect(prepared.hashHex).toBe(txHashHex(prepared.xdr));
    expect(prepared.transaction.fee).toBe("5100");
    expect(server.getLedgerEntries).toHaveBeenCalledTimes(1);

    // A sequence held by the caller skips the lookup.
    const again = await prepareContractCall({ source: owner, contract: XLM_SAC, fn: "transfer", args: [], sequence: "50" });
    expect(again.transaction.sequence).toBe("51");
    expect(server.getLedgerEntries).toHaveBeenCalledTimes(1);
  });

  it("prepareContractCall surfaces simulation failures", async () => {
    fakeRpc({ simulateTransaction: vi.fn(async () => failure("HostError: Error(Contract, #6)")) });
    await expect(prepareContractCall({ source: owner, contract: XLM_SAC, fn: "transfer", args: [], sequence: "1" })).rejects.toMatchObject({
      code: "simulation_failed",
      details: { contractErrorCode: 6 },
    });
  });
});

describe("readContract", () => {
  it("simulates from the zero account by default and returns the result ScVal", async () => {
    const simulateTransaction = vi.fn(async () => success(xdr.ScVal.scvU32(7)));
    fakeRpc({ simulateTransaction });
    const val = await readContract(XLM_SAC, "decimals");
    expect(scValToNative(val)).toBe(7);
    const tx = (simulateTransaction.mock.calls[0] as unknown as [{ source: string }])[0];
    expect(tx.source).toBe(SIMULATION_SOURCE);

    await readContract(XLM_SAC, "decimals", [], { source: owner });
    expect((simulateTransaction.mock.calls[1] as unknown as [{ source: string }])[0].source).toBe(owner);
  });

  it("throws when the simulation has no result", async () => {
    fakeRpc({ simulateTransaction: vi.fn(async () => ({ ...success(), result: undefined })) });
    await expect(readContract(XLM_SAC, "decimals")).rejects.toMatchObject({ code: "simulation_failed" });
  });
});
