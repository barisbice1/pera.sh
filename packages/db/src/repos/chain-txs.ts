import { randomUUID } from "node:crypto";
import { BASE_SEPOLIA_CAIP2, PeraError, STELLAR_NETWORK } from "@pera/core";
import type { DbOrTx, Row } from "../client";
import { all, checkStatuses, first, iso, str, timeParam } from "../rows";

/** Stellar testnet for everything pera submits; Base Sepolia only for CCTP mints (plan 5.7). */
export const CHAIN_NETWORKS = [STELLAR_NETWORK, BASE_SEPOLIA_CAIP2] as const;
export type ChainNetwork = (typeof CHAIN_NETWORKS)[number];

export const CHAIN_TX_STATUSES = ["pending", "submitted", "succeeded", "failed", "unknown"] as const;
export type ChainTxStatus = (typeof CHAIN_TX_STATUSES)[number];

export interface ChainTx {
  id: string;
  userId: string;
  operationId: string;
  network: ChainNetwork;
  /** Stellar: 64 lower-case hex; Base Sepolia: 0x + 64 lower-case hex. */
  hash: string;
  /** What the transaction does, e.g. "payment", "invoke", "approve", "burn", "mint", "trustline". */
  kind: string;
  status: ChainTxStatus;
  createdAt: string;
  updatedAt: string;
}

const toChainTx = (r: Row): ChainTx => ({
  id: str(r.id),
  userId: str(r.user_id),
  operationId: str(r.operation_id),
  network: str(r.network) as ChainNetwork,
  hash: str(r.hash),
  kind: str(r.kind),
  status: str(r.status) as ChainTxStatus,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

/**
 * Records a transaction of an operation, or updates its status when the same (network, hash) was recorded
 * for that operation before. Throws chain_tx_conflict if the hash belongs to another operation.
 */
export async function recordChainTx(
  db: DbOrTx,
  p: { userId: string; operationId: string; network: ChainNetwork; hash: string; kind: string; status: ChainTxStatus; now?: Date },
): Promise<ChainTx> {
  checkStatuses("chain_network", [p.network], CHAIN_NETWORKS);
  checkStatuses("chain_tx_status", [p.status], CHAIN_TX_STATUSES);
  const now = timeParam(p.now ?? new Date());
  const row = await first(
    db,
    `insert into chain_txs (id, user_id, operation_id, network, hash, kind, status, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $8)
     on conflict (network, hash) do update set status = excluded.status, updated_at = excluded.updated_at
       where chain_txs.user_id = excluded.user_id and chain_txs.operation_id = excluded.operation_id
     returning *`,
    [randomUUID(), p.userId, p.operationId, p.network, p.hash.toLowerCase(), p.kind, p.status, now],
    toChainTx,
  );
  if (!row) throw new PeraError("chain_tx_conflict", "this transaction hash is recorded for another operation", { details: { hash: p.hash } });
  return row;
}

export const updateChainTxStatus = async (
  db: DbOrTx,
  p: { userId: string; network: ChainNetwork; hash: string; status: ChainTxStatus; now?: Date },
): Promise<ChainTx | null> =>
  first(
    db,
    "update chain_txs set status = $4, updated_at = $5 where network = $1 and hash = $2 and user_id = $3 returning *",
    [p.network, p.hash.toLowerCase(), p.userId, checkStatuses("chain_tx_status", [p.status], CHAIN_TX_STATUSES)[0], timeParam(p.now ?? new Date())],
    toChainTx,
  );

/** The operation's transactions in the order they were recorded. */
export const listChainTxs = async (db: DbOrTx, userId: string, operationId: string): Promise<ChainTx[]> =>
  all(db, "select * from chain_txs where operation_id = $1 and user_id = $2 order by created_at, id", [operationId, userId], toChainTx);

/**
 * The transactions of several operations of one user in one query (a page of GET /v1/operations),
 * grouped by operation id, each in the order it was recorded. Every requested id is a key; another
 * user's operation ids come back empty.
 */
export async function listChainTxsForOperations(db: DbOrTx, userId: string, operationIds: readonly string[]): Promise<Map<string, ChainTx[]>> {
  const out = new Map<string, ChainTx[]>(operationIds.map((id) => [id, []]));
  if (operationIds.length === 0) return out;
  const rows = await all(
    db,
    "select * from chain_txs where user_id = $1 and operation_id = any($2::text[]) order by operation_id, created_at, id",
    [userId, [...new Set(operationIds)]],
    toChainTx,
  );
  for (const tx of rows) out.get(tx.operationId)?.push(tx);
  return out;
}
