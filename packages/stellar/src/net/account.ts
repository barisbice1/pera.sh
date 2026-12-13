// Adapted from pera-wallet@09cf7f73:packages/core/src/stellar.ts
// Changed: accounts are read with getLedgerEntries, because rpc.Server#getAccount reports every
// failure, network errors included, as "Account not found"; the latest ledger comes from getHealth.
import { Keypair, xdr, type rpc } from "@stellar/stellar-sdk";
import { PeraError, errorMessage } from "@pera/core/errors";
import { assertAccountId } from "../pure/validate";
import { getRpc, stellarEndpoints, stellarFetch } from "./clients";
import { log, rpcError } from "./internal";

export interface LatestLedger {
  sequence: number;
  /** Close time of that ledger in Unix seconds: the network's clock, against which it checks time bounds. */
  closeTime: number;
}

// The RPC sends latestLedgerCloseTime with getHealth; the SDK's type does not declare it.
type HealthResponse = rpc.Api.GetHealthResponse & { latestLedgerCloseTime?: unknown };

function toLatest(sequence: unknown, closeTime: unknown): LatestLedger | null {
  const t = Number(closeTime);
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0) return null;
  return Number.isSafeInteger(t) && t > 0 ? { sequence, closeTime: t } : null;
}

/**
 * The latest ledger and its close time. Reads RPC getHealth (a few hundred bytes); getLatestLedger
 * also carries the whole LedgerCloseMeta (hundreds of KB, all parsed by the SDK), so it is only the
 * fallback for when getHealth fails, e.g. while the RPC reports itself unhealthy.
 */
export async function getLatestLedgerInfo(): Promise<LatestLedger> {
  const server = getRpc();
  try {
    const health = (await server.getHealth()) as HealthResponse;
    const latest = toLatest(health.latestLedger, health.latestLedgerCloseTime);
    if (latest) return latest;
  } catch (e) {
    log.warn({ err: errorMessage(e) }, "getHealth failed; reading getLatestLedger instead");
  }
  let res: rpc.Api.GetLatestLedgerResponse;
  try {
    res = await server.getLatestLedger();
  } catch (e) {
    throw rpcError("getLatestLedger", e);
  }
  const latest = toLatest(res.sequence, res.closeTime);
  if (!latest) throw new PeraError("rpc_error", "Stellar RPC returned no latest ledger sequence or close time");
  return latest;
}

/** Sequence number of the latest ledger. */
export async function getLatestLedger(): Promise<number> {
  return (await getLatestLedgerInfo()).sequence;
}

async function loadAccountEntry(address: string): Promise<xdr.AccountEntry | null> {
  assertAccountId(address, "address");
  const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrPublicKey() }));
  let res: rpc.Api.GetLedgerEntriesResponse;
  try {
    res = await getRpc().getLedgerEntries(key);
  } catch (e) {
    throw rpcError("getLedgerEntries", e);
  }
  const entry = res.entries[0];
  if (!entry) return null;
  if (entry.val.type !== "account") throw new PeraError("rpc_error", `unexpected ledger entry type ${entry.val.type} for ${address}`);
  return entry.val.account;
}

/** Current sequence number of the account (base-10 string); account_not_found when it does not exist. */
export async function getAccountSequence(address: string): Promise<string> {
  const entry = await loadAccountEntry(address);
  if (!entry) throw new PeraError("account_not_found", `account ${address} does not exist on testnet`, { details: { address } });
  return entry.seqNum.toString();
}

/** Whether the account exists; RPC failures throw rpc_error instead of reading as "missing". */
export async function accountExists(address: string): Promise<boolean> {
  return (await loadAccountEntry(address)) !== null;
}

const FRIENDBOT_TIMEOUT_MS = 60_000;

/** Funds a testnet account with Friendbot; an already funded account is not an error. */
export async function friendbot(address: string): Promise<void> {
  assertAccountId(address, "address");
  const url = `${stellarEndpoints().friendbotUrl}/?addr=${encodeURIComponent(address)}`;
  let res: Response;
  try {
    res = await stellarFetch()(url, { signal: AbortSignal.timeout(FRIENDBOT_TIMEOUT_MS) });
  } catch (e) {
    throw new PeraError("friendbot_failed", `friendbot request failed: ${errorMessage(e)}`, { cause: e });
  }
  if (res.ok) return;
  const body = (await res.text().catch(() => "")).slice(0, 300);
  if (res.status === 400 && /createAccountAlreadyExist|already funded/i.test(body)) return;
  throw new PeraError("friendbot_failed", `friendbot failed (${res.status})`, { details: { status: res.status, body } });
}
