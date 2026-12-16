/**
 * Puts a failed bridge transfer back to burned so the relayer tries again (plan 5.7): attempts back to
 * 0 (the relayer gives up at its maximum), notified_at cleared (the API announces the new outcome),
 * the earlier error kept in last_error until the relayer's next attempt replaces it. Only a row the
 * relayer can act on: a burn with its mint recipient, to Base Sepolia.
 */
import { CCTP } from "@pera/core/constants";
import { getBridgeTransfer, type BridgeTransfer, type DbOrTx } from "@pera/db";

export type RequeueResult =
  | { status: "requeued"; before: BridgeTransfer; after: BridgeTransfer }
  | { status: "would_requeue"; before: BridgeTransfer }
  | { status: "refused"; reason: string; before: BridgeTransfer | null };

const MAX_ERROR_LENGTH = 2000;

/** Why the relayer could not act on this row, or null when it can. */
export function requeueRefusal(row: BridgeTransfer): string | null {
  if (row.status !== "failed") return `the transfer is ${row.status}; only a failed one is put back (a burned one is still with the relayer)`;
  if (row.burnTx === null) return "the transfer has no burn transaction";
  if (row.mintRecipient === null) return "the transfer has no mint recipient";
  if (row.destDomain !== CCTP.baseSepoliaDomain) return `the burn goes to domain ${row.destDomain ?? "missing"}; the relayer mints on Base Sepolia (${CCTP.baseSepoliaDomain}) only`;
  return null;
}

export async function requeueTransfer(db: DbOrTx, operationId: string, opts: { dryRun?: boolean; now?: Date } = {}): Promise<RequeueResult> {
  const [owner] = await db.query<{ user_id: string }>("select user_id from bridge_transfers where operation_id = $1", [operationId]);
  const before = owner ? await getBridgeTransfer(db, owner.user_id, operationId) : null;
  if (!before) return { status: "refused", reason: `no bridge transfer for operation ${operationId}`, before: null };
  const refusal = requeueRefusal(before);
  if (refusal) return { status: "refused", reason: refusal, before };
  if (opts.dryRun) return { status: "would_requeue", before };

  const now = (opts.now ?? new Date()).toISOString();
  const note = `requeued by bridge-resume at ${now}; it had failed with: ${before.lastError ?? "no error recorded"}`.slice(0, MAX_ERROR_LENGTH);
  // The same conditions again in the statement: the row may have changed since it was read.
  const updated = await db.query(
    `update bridge_transfers set status = 'burned', attempts = 0, notified_at = null, last_error = $2, updated_at = $3
     where operation_id = $1 and status = 'failed' and burn_tx is not null and mint_recipient is not null and dest_domain = $4
     returning operation_id`,
    [operationId, note, now, CCTP.baseSepoliaDomain],
  );
  const after = await getBridgeTransfer(db, before.userId, operationId);
  if (updated.length === 0 || !after) return { status: "refused", reason: "the transfer changed while it was being put back; run again to see its state", before: after ?? before };
  return { status: "requeued", before, after };
}
