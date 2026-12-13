// Adapted from pera-wallet@09cf7f73:packages/core/src/stellar.ts
// Taken: waitForTx and the result description. Changed: submits already signed envelopes only;
// outcomes are a status to branch on instead of exceptions, and a timeout is "unknown", never
// "failed" (plan 5.2/5.3).
import { BadResponseError, FeeBumpTransaction, TransactionFailedError, rpc, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { PeraError, errorMessage } from "@pera/core/errors";
import { toHex } from "../pure/encoding";
import { parseTxEnvelope } from "../pure/sign";
import { getHorizon, getRpc } from "./clients";
import { log, sleep } from "./internal";

export type SubmitStatus = "success" | "failed" | "unknown";

/**
 * Outcome of a submission. Callers branch on `status` and `resultCode`; nothing here throws for an
 * answer the network gave:
 * - success: applied in `ledger`.
 * - failed + rejected: refused before it reached a ledger (no fee, sequence not consumed). Notable
 *   resultCode values: "tx_bad_seq" (sequence moved: rebuild, or send the card back to pending),
 *   "tx_too_late" / "tx_too_early" (outside its timebounds), "tx_insufficient_fee", "try_again_later"
 *   (RPC queue full: retry), or a Horizon problem type such as "rate_limit_exceeded".
 * - failed without rejected: applied and failed ("tx_failed", see operationCodes); fee and sequence spent.
 * - unknown: no answer before the timeout. It may still land: never resubmit blindly, poll waitForTx.
 * Transaction codes are Horizon's on both paths (the RPC path converts the XDR names: txBadSeq →
 * tx_bad_seq). Operation codes are informational and path-specific: Horizon's op_* names there,
 * snake_case XDR names (payment_underfunded) on the RPC path.
 */
export interface SubmitResult {
  status: SubmitStatus;
  hash: string;
  ledger?: number;
  resultCode?: string;
  operationCodes?: string[];
  /** TransactionResult, base64 XDR, when the network returned one. */
  resultXdr?: string;
  rejected?: boolean;
  /** Soroban return value of a successful invocation. */
  returnValue?: xdr.ScVal;
  /** Which service took the envelope. */
  via?: "rpc" | "horizon";
}

export interface WaitOptions {
  /** Default 90 000 ms. */
  timeoutMs?: number;
  /** Default 2 000 ms. */
  pollMs?: number;
}

const snake = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** Horizon names that differ from the snake-cased XDR name (stellar-horizon internal/codes). */
const HORIZON_TX_CODES: Record<string, string> = {
  txNoAccount: "tx_no_source_account",
  txBadMinSeqAgeOrGap: "tx_bad_minseq_age_or_gap",
};

const resultCodeName = (xdrName: string) => HORIZON_TX_CODES[xdrName] ?? snake(xdrName);

function operationCode(op: xdr.OperationResult): string {
  if (op.type !== "opInner") return snake(op.type);
  const inner = op.tr.value as { type?: unknown };
  return typeof inner.type === "string" ? snake(inner.type) : snake(op.tr.type);
}

/** Transaction and operation result codes; a fee bump reports its inner transaction's codes. */
export function describeTransactionResult(result: xdr.TransactionResult): { resultCode: string; operationCodes?: string[] } {
  const outer = result.result;
  const r = outer.type === "txFeeBumpInnerSuccess" || outer.type === "txFeeBumpInnerFailed" ? outer.innerResultPair.result.result : outer;
  const operationCodes = r.type === "txSuccess" || r.type === "txFailed" ? r.results.map(operationCode) : undefined;
  return operationCodes ? { resultCode: resultCodeName(r.type), operationCodes } : { resultCode: resultCodeName(r.type) };
}

// Codes for which the transaction was applied (fee charged, sequence consumed) rather than refused.
const APPLIED_CODES = new Set(["tx_success", "tx_failed", "tx_fee_bump_inner_success", "tx_fee_bump_inner_failed"]);

function failedFromResult(hash: string, result: xdr.TransactionResult | undefined, extra: Partial<SubmitResult>): SubmitResult {
  if (!result) return { status: "failed", hash, resultCode: "tx_rejected", rejected: true, ...extra };
  const codes = describeTransactionResult(result);
  return {
    status: "failed",
    hash,
    ...codes,
    resultXdr: result.toXdr("base64"),
    rejected: !APPLIED_CODES.has(codes.resultCode),
    ...extra,
  };
}

/** Polls RPC getTransaction until the transaction is found or the timeout passes ("unknown"). */
export async function waitForTx(hashHex: string, opts: WaitOptions = {}): Promise<SubmitResult> {
  if (typeof hashHex !== "string" || !/^[0-9a-fA-F]{64}$/.test(hashHex)) {
    throw new PeraError("invalid_hash", "expected a transaction hash: 64 hex characters");
  }
  const hash = hashHex.toLowerCase();
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const pollMs = opts.pollMs ?? 2_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let res: rpc.Api.GetTransactionResponse | undefined;
    try {
      res = await getRpc().getTransaction(hash);
    } catch (e) {
      // A flaky poll is not an outcome; keep polling until the deadline.
      log.warn({ hash, err: errorMessage(e) }, "getTransaction failed while waiting");
    }
    if (res?.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return {
        status: "success",
        hash,
        ledger: res.ledger,
        resultXdr: res.resultXdr.toXdr("base64"),
        ...(res.returnValue ? { returnValue: res.returnValue } : {}),
      };
    }
    if (res?.status === rpc.Api.GetTransactionStatus.FAILED) {
      return { ...failedFromResult(hash, res.resultXdr, { ledger: res.ledger }), rejected: false };
    }
    if (Date.now() + pollMs > deadline) return { status: "unknown", hash };
    await sleep(pollMs);
  }
}

function isSorobanTx(tx: Transaction): boolean {
  const op = tx.operations[0];
  return (
    tx.operations.length === 1 &&
    op !== undefined &&
    (op.type === "invokeHostFunction" || op.type === "extendFootprintTtl" || op.type === "restoreFootprint")
  );
}

async function submitViaRpc(tx: Transaction | FeeBumpTransaction, hash: string, opts: WaitOptions): Promise<SubmitResult> {
  let sent: rpc.Api.SendTransactionResponse;
  try {
    sent = await getRpc().sendTransaction(tx);
  } catch (e) {
    // The envelope may have reached the network before the connection broke: find out by polling.
    log.warn({ hash, err: errorMessage(e) }, "sendTransaction failed; polling for the outcome");
    return { ...(await waitForTx(hash, opts)), via: "rpc" };
  }
  switch (sent.status) {
    case "PENDING":
    case "DUPLICATE":
      return { ...(await waitForTx(hash, opts)), via: "rpc" };
    case "TRY_AGAIN_LATER":
      return { status: "failed", hash, resultCode: "try_again_later", rejected: true, via: "rpc" };
    case "ERROR":
      return { ...failedFromResult(hash, sent.errorResult, { via: "rpc" }), rejected: true };
    default:
      return { ...(await waitForTx(hash, opts)), via: "rpc" };
  }
}

function problemType(data: unknown): string | null {
  const type = (data as { type?: unknown } | undefined)?.type;
  if (typeof type !== "string") return null;
  const slug = type.split("/").pop() ?? "";
  return /^[a-z0-9_]+$/.test(slug) ? slug : null;
}

async function submitViaHorizon(tx: Transaction | FeeBumpTransaction, hash: string, opts: WaitOptions): Promise<SubmitResult> {
  try {
    const res = await getHorizon().submitTransaction(tx, { skipMemoRequiredCheck: true });
    if (res.successful === false) {
      return { status: "failed", hash, ledger: res.ledger, resultCode: "tx_failed", resultXdr: res.result_xdr, rejected: false, via: "horizon" };
    }
    return { status: "success", hash, ledger: res.ledger, resultXdr: res.result_xdr, via: "horizon" };
  } catch (e) {
    if (e instanceof TransactionFailedError) {
      const { transaction, operations } = e.getResultCodes();
      const extras = (e.getResponse() as { data?: { extras?: { result_xdr?: unknown } } } | undefined)?.data?.extras;
      const resultXdr = typeof extras?.result_xdr === "string" ? extras.result_xdr : undefined;
      return {
        status: "failed",
        hash,
        resultCode: transaction,
        ...(operations.length > 0 ? { operationCodes: operations } : {}),
        ...(resultXdr ? { resultXdr } : {}),
        rejected: !APPLIED_CODES.has(transaction),
        via: "horizon",
      };
    }
    const status = e instanceof BadResponseError ? (e.getResponse() as { status?: number } | undefined)?.status : undefined;
    // A 4xx other than a timeout means Horizon refused the request: nothing was sent to the network.
    if (status !== undefined && status >= 400 && status < 500 && status !== 408) {
      const data = (e as BadResponseError).getResponse()?.data;
      return { status: "failed", hash, resultCode: problemType(data) ?? `http_${status}`, rejected: true, via: "horizon" };
    }
    // 504 (Horizon gave up waiting), other 5xx or a broken connection: it may still be applied.
    log.warn({ hash, status, err: errorMessage(e) }, "Horizon submission without an answer; polling for the outcome");
    return { ...(await waitForTx(hash, opts)), via: "horizon" };
  }
}

/**
 * Submits a signed envelope: Soroban transactions (one invokeHostFunction, extendFootprintTtl or
 * restoreFootprint) through RPC sendTransaction + waitForTx, classic ones through Horizon. See
 * SubmitResult for how to branch; assertSubmitted turns anything but success into a PeraError.
 * Callers serialise sequence read, signing and submission per account (withAccountLock from @pera/core).
 */
export async function submitTransaction(signedXdr: string, opts: WaitOptions = {}): Promise<SubmitResult> {
  const tx = parseTxEnvelope(signedXdr);
  const hash = toHex(tx.hash());
  const inner = tx instanceof FeeBumpTransaction ? tx.innerTransaction : tx;
  return isSorobanTx(inner) ? submitViaRpc(tx, hash, opts) : submitViaHorizon(tx, hash, opts);
}

/** Returns a successful result; throws PeraError(resultCode | "tx_failed") for failed, PeraError("tx_unknown") for unknown. */
export function assertSubmitted(result: SubmitResult): SubmitResult & { status: "success" } {
  if (result.status === "success") return result as SubmitResult & { status: "success" };
  if (result.status === "unknown") {
    throw new PeraError("tx_unknown", `no outcome yet for transaction ${result.hash}; it may still be applied`, {
      details: { hash: result.hash },
    });
  }
  const code = result.resultCode ?? "tx_failed";
  throw new PeraError(code, `transaction ${result.hash} failed: ${[code, ...(result.operationCodes ?? [])].join(", ")}`, {
    details: { ...result, returnValue: undefined },
  });
}
