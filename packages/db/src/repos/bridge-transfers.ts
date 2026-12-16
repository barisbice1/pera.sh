import type { DbOrTx, Row } from "../client";
import { all, amountParam, first, iso, isoOrNull, num, numOrNull, pageSize, str, strOrNull, strs, timeParam } from "../rows";

export const BRIDGE_TRANSFER_STATUSES = ["approved_only", "burned", "minted", "failed"] as const;
export type BridgeTransferStatus = (typeof BRIDGE_TRANSFER_STATUSES)[number];

/**
 * A CCTP V2 transfer Stellar testnet → Base Sepolia (plan 5.4 bridge, 5.7). Opened as approved_only when
 * the USDC approve lands, burned after deposit_for_burn, then minted or failed by the relayer. The relayer
 * functions (listBurnedTransfers, recordTransferAttempt, recordMintSent, markTransferMinted,
 * markTransferFailed) touch only this table and only the columns sql/relayer-role.sql lets the relayer update.
 */
export interface BridgeTransfer {
  operationId: string;
  userId: string;
  /** USDC in stroops (7 decimals; a multiple of 10 since CCTP carries 6). */
  amount: string;
  /** 0x + 64 hex: the registered EVM address left-padded to 32 bytes, as decoded from the burn. */
  mintRecipient: string | null;
  destDomain: number | null;
  approveTx: string;
  burnTx: string | null;
  nonce: string | null;
  /** Iris message and attestation (hex), stored once fetched. */
  message: string | null;
  attestation: string | null;
  status: BridgeTransferStatus;
  /** Base Sepolia mint transaction hash. */
  mintTx: string | null;
  /**
   * The receiveMessage hashes the relayer sent for this transfer, oldest first, each written as soon as
   * it was broadcast: a restarted relayer still knows a mint that is pending. Kept after the outcome.
   */
  mintTxsSent: string[];
  attempts: number;
  lastError: string | null;
  /** When the API published bridge.minted / the failure and updated the operation. */
  notifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const toTransfer = (r: Row): BridgeTransfer => ({
  operationId: str(r.operation_id),
  userId: str(r.user_id),
  amount: str(r.amount),
  mintRecipient: strOrNull(r.mint_recipient),
  destDomain: numOrNull(r.dest_domain),
  approveTx: str(r.approve_tx),
  burnTx: strOrNull(r.burn_tx),
  nonce: strOrNull(r.nonce),
  message: strOrNull(r.message),
  attestation: strOrNull(r.attestation),
  status: str(r.status) as BridgeTransferStatus,
  mintTx: strOrNull(r.mint_tx),
  mintTxsSent: strs(r.mint_txs_sent),
  attempts: num(r.attempts),
  lastError: strOrNull(r.last_error),
  notifiedAt: isoOrNull(r.notified_at),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const MAX_ERROR_LENGTH = 2000;
const clip = (s: string | null | undefined): string | null => (s === null || s === undefined ? null : s.slice(0, MAX_ERROR_LENGTH));

/** API: the approve is on chain (plan 5.4: the row is opened right after it lands). */
export async function createApprovedOnlyTransfer(
  db: DbOrTx,
  p: { userId: string; operationId: string; amount: bigint | string; approveTx: string; now?: Date },
): Promise<BridgeTransfer> {
  const now = timeParam(p.now ?? new Date());
  const row = await first(
    db,
    `insert into bridge_transfers (operation_id, user_id, amount, approve_tx, status, created_at, updated_at)
     values ($1, $2, $3, $4, 'approved_only', $5, $5) returning *`,
    [p.operationId, p.userId, amountParam(p.amount), p.approveTx.toLowerCase(), now],
    toTransfer,
  );
  return row!;
}

/** API: approved_only → burned, with mint_recipient and dest_domain from the decoded burn. Null otherwise. */
export const markTransferBurned = async (
  db: DbOrTx,
  p: { userId: string; operationId: string; burnTx: string; mintRecipient: string; destDomain: number; now?: Date },
): Promise<BridgeTransfer | null> =>
  first(
    db,
    `update bridge_transfers set status = 'burned', burn_tx = $3, mint_recipient = $4, dest_domain = $5, updated_at = $6
     where operation_id = $1 and user_id = $2 and status = 'approved_only' returning *`,
    [p.operationId, p.userId, p.burnTx.toLowerCase(), p.mintRecipient.toLowerCase(), p.destDomain, timeParam(p.now ?? new Date())],
    toTransfer,
  );

export const getBridgeTransfer = async (db: DbOrTx, userId: string, operationId: string): Promise<BridgeTransfer | null> =>
  first(db, "select * from bridge_transfers where operation_id = $1 and user_id = $2", [operationId, userId], toTransfer);

/** Relayer: burned transfers awaiting attestation or mint, oldest first (all users). */
export const listBurnedTransfers = async (db: DbOrTx, opts: { limit?: number } = {}): Promise<BridgeTransfer[]> =>
  all(
    db,
    "select * from bridge_transfers where status = 'burned' order by created_at, operation_id limit $1",
    [pageSize(opts.limit, 50, 500)],
    toTransfer,
  );

export interface IrisFields {
  nonce?: string | null;
  message?: string | null;
  attestation?: string | null;
}

/**
 * Relayer: counts one polling or mint attempt of a burned transfer, storing the error (null clears it)
 * and any Iris fields fetched so far (omitted fields keep their value). countAttempt false stores the
 * same without counting: a check on a mint in flight or on a mint hash not reported yet, which never
 * uses up the relayer's attempts. Null unless the transfer is burned.
 */
export const recordTransferAttempt = async (
  db: DbOrTx,
  p: { userId: string; operationId: string; error?: string | null; countAttempt?: boolean; now?: Date } & IrisFields,
): Promise<BridgeTransfer | null> =>
  first(
    db,
    `update bridge_transfers set attempts = attempts + $8, last_error = $3,
       nonce = coalesce($4, nonce), message = coalesce($5, message), attestation = coalesce($6, attestation), updated_at = $7
     where operation_id = $1 and user_id = $2 and status = 'burned' returning *`,
    [
      p.operationId,
      p.userId,
      clip(p.error),
      p.nonce ?? null,
      p.message ?? null,
      p.attestation ?? null,
      timeParam(p.now ?? new Date()),
      p.countAttempt === false ? 0 : 1,
    ],
    toTransfer,
  );

/**
 * Relayer: adds a receiveMessage hash it broadcast to mint_txs_sent, once (a hash already there is left
 * as it is). attempts and updated_at stay as they are: a send is neither an attempt nor a reason to
 * move the backoff. Null unless the transfer is burned.
 */
export const recordMintSent = async (db: DbOrTx, p: { userId: string; operationId: string; txHash: string }): Promise<BridgeTransfer | null> =>
  first(
    db,
    `update bridge_transfers
       set mint_txs_sent = case when $3::text = any(mint_txs_sent) then mint_txs_sent else array_append(mint_txs_sent, $3::text) end
     where operation_id = $1 and user_id = $2 and status = 'burned' returning *`,
    [p.operationId, p.userId, p.txHash.toLowerCase()],
    toTransfer,
  );

/** Relayer: burned → minted with the Base Sepolia mint hash. Null unless the transfer is burned. */
export const markTransferMinted = async (
  db: DbOrTx,
  p: { userId: string; operationId: string; mintTx: string; now?: Date } & IrisFields,
): Promise<BridgeTransfer | null> =>
  first(
    db,
    `update bridge_transfers set status = 'minted', mint_tx = $3, last_error = null,
       nonce = coalesce($4, nonce), message = coalesce($5, message), attestation = coalesce($6, attestation), updated_at = $7
     where operation_id = $1 and user_id = $2 and status = 'burned' returning *`,
    [p.operationId, p.userId, p.mintTx.toLowerCase(), p.nonce ?? null, p.message ?? null, p.attestation ?? null, timeParam(p.now ?? new Date())],
    toTransfer,
  );

/** Relayer: burned → failed (message mismatch, nonce already used, gave up). Null unless the transfer is burned. */
export const markTransferFailed = async (db: DbOrTx, p: { userId: string; operationId: string; error: string; now?: Date }): Promise<BridgeTransfer | null> =>
  first(
    db,
    `update bridge_transfers set status = 'failed', last_error = $3, updated_at = $4
     where operation_id = $1 and user_id = $2 and status = 'burned' returning *`,
    [p.operationId, p.userId, clip(p.error), timeParam(p.now ?? new Date())],
    toTransfer,
  );

/** API poller (all users): minted or failed transfers it has not announced yet, oldest first. */
export const listTransfersToNotify = async (db: DbOrTx, opts: { limit?: number } = {}): Promise<BridgeTransfer[]> =>
  all(
    db,
    `select * from bridge_transfers where status in ('minted', 'failed') and notified_at is null
     order by updated_at, operation_id limit $1`,
    [pageSize(opts.limit, 50, 500)],
    toTransfer,
  );

/** API: marks the outcome as announced (bridge.minted sent, operation and chain_txs updated). */
export const markTransferNotified = async (db: DbOrTx, p: { userId: string; operationId: string; now?: Date }): Promise<BridgeTransfer | null> =>
  first(
    db,
    `update bridge_transfers set notified_at = $3
     where operation_id = $1 and user_id = $2 and status in ('minted', 'failed') and notified_at is null returning *`,
    [p.operationId, p.userId, timeParam(p.now ?? new Date())],
    toTransfer,
  );
