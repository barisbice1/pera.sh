/**
 * Bridge follow-up (plan 5.7), every 5 s: bridge_transfers the relayer finished (minted or failed)
 * that the API has not announced yet. For each row, in this order:
 *  1. minted: the Base Sepolia mint goes into chain_txs (eip155:84532, kind "mint");
 *  2. the operation's stored ToolResult learns the outcome. Minted: an auto bridge moves
 *     submitted → succeeded (compare and set), an ask bridge that is already succeeded only gets the
 *     mint merged in. Failed: the operation keeps its status; the result gets mint "failed" and the
 *     relayer's error, because the USDC is burned for good and the attested message can still be
 *     received on Base Sepolia by anyone (destination_caller is zero): it is not a failed call;
 *  3. bridge.minted goes to the owner's streams, with status "minted" or "failed". One event type for
 *     both outcomes: the dashboard follows one transfer through one event, and EVENT_TYPES stays as is;
 *  4. the row is marked notified.
 * Steps 1-2 are idempotent, so a row whose emit or mark failed is simply done again on the next run.
 */
import { fromStroops } from "@pera/core/amount";
import { BASE_SEPOLIA_CAIP2 } from "@pera/core/constants";
import { errorMessage, PeraError } from "@pera/core/errors";
import { baseTxUrl } from "@pera/core/explorer";
import { bytes32ToEvmAddress } from "@pera/cctp";
import { getOperation, listTransfersToNotify, markTransferNotified, recordChainTx, updateOperation, type BridgeTransfer } from "@pera/db";
import type { JsonValue } from "@pera/policy";
import type { AppContext } from "../context";
import { notifyOperation } from "../services/pipeline";
import type { Services } from "../services/types";
import type { ToolResult } from "../tools/types";

/** Rows per run; the rest wait for the next run (oldest first). */
const BATCH = 50;

/** The ToolResult shapes that carry a result to extend (finish() wrote "submitted"). */
type SettledResult = Extract<ToolResult, { status: "submitted" | "succeeded" }>;

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

function settledResult(v: unknown): SettledResult | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  if ((r.status !== "submitted" && r.status !== "succeeded") || !isStringArray(r.tx_hashes) || !isStringArray(r.explorer)) return null;
  return v as SettledResult;
}

function asObject(v: JsonValue): { [key: string]: JsonValue } {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v : {};
}

/**
 * Minted: the bridge is done. The mint hash joins tx_hashes and explorer once, however often this runs.
 * A mint_error from an earlier give-up goes: after a requeue the mint landed, so it no longer applies.
 */
function withMint(stored: SettledResult, mintTx: string): SettledResult {
  const url = baseTxUrl(mintTx);
  const { mint_error: _earlier, ...result } = asObject(stored.result);
  return {
    ...stored,
    status: "succeeded",
    tx_hashes: stored.tx_hashes.includes(mintTx) ? stored.tx_hashes : [...stored.tx_hashes, mintTx],
    explorer: stored.explorer.includes(url) ? stored.explorer : [...stored.explorer, url],
    result: { ...result, mint: "minted", mint_tx: mintTx, mint_explorer: url },
  };
}

function withMintFailure(stored: SettledResult, error: string | null): SettledResult {
  return { ...stored, result: { ...asObject(stored.result), mint: "failed", mint_error: error ?? "the relayer gave up on this transfer" } };
}

/** Writes the outcome into the operation; throws when the operation moved meanwhile, so the row is retried. */
async function settleOperation(ctx: AppContext, row: BridgeTransfer, now: Date): Promise<void> {
  const op = await getOperation(ctx.db, row.userId, row.operationId);
  const stored = op ? settledResult(op.result) : null;
  if (!op || !stored) {
    // Nothing the assistant could read the mint from (no row, or no submitted/succeeded result).
    ctx.log.warn({ operationId: row.operationId, status: op?.status ?? null }, "bridge: the operation has no submitted or succeeded result; announcing the transfer without updating it");
    return;
  }
  const ids = { id: op.id, userId: op.userId, now };
  const moved =
    row.status === "minted"
      ? op.status === "submitted"
        ? await updateOperation(ctx.db, { ...ids, patch: { status: "succeeded", result: withMint(stored, row.mintTx!) }, from: ["submitted"] })
        : await updateOperation(ctx.db, { ...ids, patch: { result: withMint(stored, row.mintTx!) }, from: [op.status] })
      : await updateOperation(ctx.db, { ...ids, patch: { result: withMintFailure(stored, row.lastError) }, from: [op.status] });
  if (!moved) throw new PeraError("operation_moved", "the operation changed while its bridge outcome was being written; retrying on the next run");
  // A waiting approval_status returns now instead of at its timeout.
  notifyOperation(op.id);
}

async function announce(ctx: AppContext, services: Services, row: BridgeTransfer): Promise<void> {
  const now = new Date(ctx.clock.now());
  const ids = { userId: row.userId, operationId: row.operationId };
  const evmAddress = row.mintRecipient === null ? null : (bytes32ToEvmAddress(row.mintRecipient) ?? row.mintRecipient);
  const amount = fromStroops(row.amount);
  if (row.status === "minted") {
    // The schema requires mint_tx on a minted row.
    const mintTx = row.mintTx!;
    await recordChainTx(ctx.db, { ...ids, network: BASE_SEPOLIA_CAIP2, hash: mintTx, kind: "mint", status: "succeeded", now });
    await settleOperation(ctx, row, now);
    await services.events.emit(row.userId, "bridge.minted", { operationId: row.operationId, status: "minted", mintTx, evmAddress, amount });
  } else {
    await settleOperation(ctx, row, now);
    await services.events.emit(row.userId, "bridge.minted", { operationId: row.operationId, status: "failed", mintTx: null, evmAddress, amount, error: row.lastError });
  }
  await markTransferNotified(ctx.db, { ...ids, now });
}

/** One run of the job (jobs/index.ts schedules it every 5 s). Returns how many transfers were announced. */
export async function notifyBridgeTransfers(ctx: AppContext, services: Services): Promise<number> {
  const rows = await listTransfersToNotify(ctx.db, { limit: BATCH });
  let announced = 0;
  for (const row of rows) {
    try {
      await announce(ctx, services, row);
      announced++;
    } catch (err) {
      // The row stays unnotified and comes back on the next run; one bad row never blocks the others.
      ctx.log.error({ operationId: row.operationId, status: row.status, err: errorMessage(err) }, "bridge: could not announce the transfer outcome");
    }
  }
  return announced;
}
