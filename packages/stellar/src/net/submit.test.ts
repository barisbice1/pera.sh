import {
  Address,
  BadResponseError,
  Keypair,
  TransactionFailedError,
  rpc,
  xdr,
  type Horizon,
} from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { XLM_SAC } from "@pera/core/constants";
import { isPeraError } from "@pera/core/errors";
import { buildContractCallTx } from "../pure/contract-call";
import { buildGrantClearTx } from "../pure/owner-tx";
import { attachSignature, txHashHex } from "../pure/sign";
import { configureStellar, resetStellar } from "./clients";
import { assertSubmitted, describeTransactionResult, submitTransaction, waitForTx } from "./submit";

// Keypair.random stands in for the owner's Privy wallet (tests only).
const owner = Keypair.random();
const FAST = { timeoutMs: 30, pollMs: 1 };

function signed(envelope: string, hashHex: string): string {
  return attachSignature(envelope, owner.publicKey(), owner.sign(Buffer.from(hashHex, "hex")));
}

function classicTx(): { xdr: string; hash: string } {
  const built = buildGrantClearTx({ owner: owner.publicKey(), sequence: "100" });
  return { xdr: signed(built.xdr, built.hashHex), hash: built.hashHex };
}

function sorobanTx(): { xdr: string; hash: string } {
  const tx = buildContractCallTx({
    source: owner.publicKey(),
    sequence: "100",
    contract: XLM_SAC,
    fn: "balance",
    args: [new Address(owner.publicKey()).toScVal()],
  });
  const hash = txHashHex(tx.toXdr());
  return { xdr: signed(tx.toXdr(), hash), hash };
}

const txResult = (result: xdr.TransactionResultResult, fee = 100n) =>
  new xdr.TransactionResult({ feeCharged: fee, result, ext: xdr.TransactionResultExt.v0() });

const trapped = () =>
  txResult(
    xdr.TransactionResultResult.txFailed([
      xdr.OperationResult.opInner(xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped())),
    ]),
  );

const base = { latestLedger: 10, latestLedgerCloseTime: 0, oldestLedger: 1, oldestLedgerCloseTime: 0, txHash: "" };
const notFound = { ...base, status: rpc.Api.GetTransactionStatus.NOT_FOUND };
const found = (status: rpc.Api.GetTransactionStatus, result: xdr.TransactionResult, extra: object = {}) => ({
  ...base,
  status,
  ledger: 77,
  resultXdr: result,
  ...extra,
});

function fakeRpc(over: Record<string, unknown>) {
  const server = {
    sendTransaction: vi.fn(),
    getTransaction: vi.fn(async () => notFound),
    ...over,
  };
  configureStellar({ rpc: server as unknown as rpc.Server });
  return server;
}

function fakeHorizon(submitTransaction: (...args: unknown[]) => Promise<unknown>) {
  const server = { submitTransaction: vi.fn(submitTransaction) };
  configureStellar({ horizon: server as unknown as Horizon.Server });
  return server;
}

afterEach(() => resetStellar());

describe("submitTransaction: Soroban through RPC", () => {
  it("waits for a pending transaction and returns success with the return value", async () => {
    const { xdr: env, hash } = sorobanTx();
    const retval = xdr.ScVal.scvU32(9);
    const server = fakeRpc({
      sendTransaction: vi.fn(async () => ({ status: "PENDING", hash, latestLedger: 1, latestLedgerCloseTime: 0 })),
      getTransaction: vi
        .fn()
        .mockResolvedValueOnce(notFound)
        .mockResolvedValueOnce(found(rpc.Api.GetTransactionStatus.SUCCESS, txResult(xdr.TransactionResultResult.txSuccess([])), { returnValue: retval })),
    });
    const res = await submitTransaction(env, FAST);
    expect(res).toMatchObject({ status: "success", hash, ledger: 77, via: "rpc" });
    expect(res.returnValue?.toXdr("base64")).toBe(retval.toXdr("base64"));
    expect(server.sendTransaction).toHaveBeenCalledTimes(1);
    expect(server.getTransaction).toHaveBeenCalledWith(hash);
  });

  it("maps a rejected tx_bad_seq to a failed status the caller can branch on", async () => {
    const { xdr: env, hash } = sorobanTx();
    fakeRpc({
      sendTransaction: vi.fn(async () => ({
        status: "ERROR",
        hash,
        latestLedger: 1,
        latestLedgerCloseTime: 0,
        errorResult: txResult(xdr.TransactionResultResult.txBadSeq()),
      })),
    });
    const res = await submitTransaction(env, FAST);
    expect(res).toMatchObject({ status: "failed", resultCode: "tx_bad_seq", rejected: true, via: "rpc" });
    expect(res.resultXdr).toBeTypeOf("string");
    try {
      assertSubmitted(res);
      throw new Error("expected a throw");
    } catch (e) {
      expect(isPeraError(e) && e.code).toBe("tx_bad_seq");
    }
  });

  it("maps tx_too_late, insufficient fee and a full queue", async () => {
    for (const [result, code] of [
      [xdr.TransactionResultResult.txTooLate(), "tx_too_late"],
      [xdr.TransactionResultResult.txInsufficientFee(), "tx_insufficient_fee"],
      [xdr.TransactionResultResult.txNoAccount(), "tx_no_source_account"],
    ] as const) {
      const { xdr: env, hash } = sorobanTx();
      fakeRpc({ sendTransaction: vi.fn(async () => ({ status: "ERROR", hash, latestLedger: 1, latestLedgerCloseTime: 0, errorResult: txResult(result) })) });
      expect(await submitTransaction(env, FAST)).toMatchObject({ status: "failed", resultCode: code, rejected: true });
    }
    const { xdr: env, hash } = sorobanTx();
    fakeRpc({ sendTransaction: vi.fn(async () => ({ status: "TRY_AGAIN_LATER", hash, latestLedger: 1, latestLedgerCloseTime: 0 })) });
    expect(await submitTransaction(env, FAST)).toMatchObject({ status: "failed", resultCode: "try_again_later", rejected: true });
  });

  it("reports an on-chain failure with operation codes, not as rejected", async () => {
    const { xdr: env, hash } = sorobanTx();
    fakeRpc({
      sendTransaction: vi.fn(async () => ({ status: "PENDING", hash, latestLedger: 1, latestLedgerCloseTime: 0 })),
      getTransaction: vi.fn(async () => found(rpc.Api.GetTransactionStatus.FAILED, trapped())),
    });
    expect(await submitTransaction(env, FAST)).toMatchObject({
      status: "failed",
      ledger: 77,
      resultCode: "tx_failed",
      operationCodes: ["invoke_host_function_trapped"],
      rejected: false,
    });
  });

  it("returns unknown, never failed, when no outcome arrives in time", async () => {
    const { xdr: env, hash } = sorobanTx();
    fakeRpc({ sendTransaction: vi.fn(async () => ({ status: "DUPLICATE", hash, latestLedger: 1, latestLedgerCloseTime: 0 })) });
    const res = await submitTransaction(env, FAST);
    expect(res).toEqual({ status: "unknown", hash, via: "rpc" });
    try {
      assertSubmitted(res);
      throw new Error("expected a throw");
    } catch (e) {
      expect(isPeraError(e) && e.code).toBe("tx_unknown");
    }
  });

  it("polls when sendTransaction itself fails, since the envelope may have arrived", async () => {
    const { xdr: env, hash } = sorobanTx();
    fakeRpc({
      sendTransaction: vi.fn(async () => {
        throw new Error("socket hang up");
      }),
      getTransaction: vi.fn(async () => found(rpc.Api.GetTransactionStatus.SUCCESS, txResult(xdr.TransactionResultResult.txSuccess([])))),
    });
    expect(await submitTransaction(env, FAST)).toMatchObject({ status: "success", hash, ledger: 77 });

    fakeRpc({
      sendTransaction: vi.fn(async () => {
        throw new Error("timeout of 30000ms exceeded");
      }),
    });
    expect((await submitTransaction(env, FAST)).status).toBe("unknown");
  });
});

describe("submitTransaction: classic through Horizon", () => {
  it("returns success with the ledger", async () => {
    const { xdr: env, hash } = classicTx();
    const horizon = fakeHorizon(async () => ({ hash, ledger: 55, successful: true, result_xdr: "AAAA" }));
    expect(await submitTransaction(env, FAST)).toEqual({ status: "success", hash, ledger: 55, resultXdr: "AAAA", via: "horizon" });
    expect(horizon.submitTransaction).toHaveBeenCalledWith(expect.anything(), { skipMemoRequiredCheck: true });
  });

  it("maps Horizon result codes; tx_bad_seq is rejected, tx_failed is applied", async () => {
    const { xdr: env } = classicTx();
    const badSeq = txResult(xdr.TransactionResultResult.txBadSeq()).toXdr("base64");
    fakeHorizon(async () => {
      throw new TransactionFailedError("Transaction submission failed", {
        status: 400,
        statusText: "Bad Request",
        data: { extras: { result_codes: { transaction: "tx_bad_seq" }, result_xdr: badSeq } },
      });
    });
    expect(await submitTransaction(env, FAST)).toMatchObject({ status: "failed", resultCode: "tx_bad_seq", resultXdr: badSeq, rejected: true });

    fakeHorizon(async () => {
      throw new TransactionFailedError("Transaction submission failed", {
        status: 400,
        statusText: "Bad Request",
        data: { extras: { result_codes: { transaction: "tx_failed", operations: ["op_not_found"] } } },
      });
    });
    expect(await submitTransaction(env, FAST)).toMatchObject({
      status: "failed",
      resultCode: "tx_failed",
      operationCodes: ["op_not_found"],
      rejected: false,
    });
  });

  it("treats a 4xx refusal as rejected and a 504 or a broken connection as unknown until found", async () => {
    const { xdr: env, hash } = classicTx();
    fakeHorizon(async () => {
      throw new BadResponseError("rate limited", { status: 429, data: { type: "https://stellar.org/horizon-errors/rate_limit_exceeded" } });
    });
    expect(await submitTransaction(env, FAST)).toMatchObject({ status: "failed", resultCode: "rate_limit_exceeded", rejected: true });

    fakeRpc({});
    fakeHorizon(async () => {
      throw new BadResponseError("timeout", { status: 504, data: { type: "https://stellar.org/horizon-errors/timeout" } });
    });
    expect(await submitTransaction(env, FAST)).toEqual({ status: "unknown", hash, via: "horizon" });

    fakeRpc({ getTransaction: vi.fn(async () => found(rpc.Api.GetTransactionStatus.SUCCESS, txResult(xdr.TransactionResultResult.txSuccess([])))) });
    fakeHorizon(async () => {
      throw new Error("socket hang up");
    });
    expect(await submitTransaction(env, FAST)).toMatchObject({ status: "success", ledger: 77, via: "horizon" });
  });

  it("refuses an envelope that does not parse", async () => {
    await expect(submitTransaction("nope")).rejects.toMatchObject({ code: "invalid_xdr" });
  });
});

describe("waitForTx and result descriptions", () => {
  it("keeps polling through transient RPC errors", async () => {
    fakeRpc({
      getTransaction: vi
        .fn()
        .mockRejectedValueOnce(new Error("502"))
        .mockResolvedValueOnce(found(rpc.Api.GetTransactionStatus.SUCCESS, txResult(xdr.TransactionResultResult.txSuccess([])))),
    });
    expect(await waitForTx("AB".repeat(32), { timeoutMs: 1000, pollMs: 1 })).toMatchObject({ status: "success", hash: "ab".repeat(32), ledger: 77 });
  });

  it("refuses a malformed hash instead of polling for it", async () => {
    const server = fakeRpc({});
    for (const bad of ["", "ab".repeat(31), `0x${"ab".repeat(32)}`, "zz".repeat(32)]) {
      await expect(waitForTx(bad, FAST)).rejects.toMatchObject({ code: "invalid_hash" });
    }
    expect(server.getTransaction).not.toHaveBeenCalled();
  });

  it("describes fee-bump results by their inner result", () => {
    const inner = new xdr.InnerTransactionResultPair({
      transactionHash: new xdr.Hash(new Uint8Array(32)),
      result: new xdr.InnerTransactionResult({
        feeCharged: 100n,
        result: xdr.InnerTransactionResultResult.txFailed([
          xdr.OperationResult.opInner(xdr.OperationResultTr.manageData(xdr.ManageDataResult.manageDataNameNotFound())),
        ]),
        ext: xdr.InnerTransactionResultExt.v0(),
      }),
    });
    expect(describeTransactionResult(txResult(xdr.TransactionResultResult.txFeeBumpInnerFailed(inner)))).toEqual({
      resultCode: "tx_failed",
      operationCodes: ["manage_data_name_not_found"],
    });
    // Horizon's spelling, so both submission paths report the same transaction codes.
    expect(describeTransactionResult(txResult(xdr.TransactionResultResult.txBadMinSeqAgeOrGap()))).toEqual({
      resultCode: "tx_bad_minseq_age_or_gap",
    });
    expect(
      describeTransactionResult(txResult(xdr.TransactionResultResult.txFailed([xdr.OperationResult.opBadAuth()]))).operationCodes,
    ).toEqual(["op_bad_auth"]);
  });
});
