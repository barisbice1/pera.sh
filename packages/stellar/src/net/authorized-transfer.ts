// x402 settlement lookup (plan 5.4 pay). The facilitator submits an x402 payment, so pera holds no
// transaction hash for it: the settlement is found by the owner's SAC transfer event to the payee in
// the ledgers the signed authorization could land in, then confirmed by that authorization's nonce in
// the transaction, so another transfer of the same amount to the same payee never counts.
import { Address, FeeBumpTransaction, StrKey, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE } from "@pera/core/constants";
import { PeraError, errorMessage } from "@pera/core/errors";
import { readTransferEvent } from "../pure/effects/events";
import { scAddressToString } from "../pure/effects/scval";
import { assertAccountId, assertContractId, assertLedger } from "../pure/validate";
import { getRpc } from "./clients";
import { truncate } from "./internal";

export interface AuthorizedTransferQuery {
  /** The token contract the authorization calls (the offer's asset, a SAC). */
  asset: string;
  /** The account that signed the authorization (G…). */
  from: string;
  /** The payee (G… or C…). */
  to: string;
  /** Base-10 atomic amount. */
  amount: string;
  /** The authorization's nonce, a base-10 int64. */
  nonce: string;
  /** First and last ledger the settlement can be in (both included). */
  startLedger: number;
  endLedger: number;
}

/**
 * found: a matching transfer whose transaction carries the nonce (successful false: it only ever
 * failed, and the window has closed). absent: RPC holds the whole window, its latest ledger is past
 * endLedger and no settlement exists. not_yet: endLedger has not closed. unavailable: the window
 * starts before what RPC keeps, or RPC failed.
 */
export type AuthorizedTransferResult =
  | { status: "found"; txHash: string; ledger: number; successful: boolean; latestLedger: number }
  | { status: "absent"; latestLedger: number }
  | { status: "not_yet"; latestLedger: number }
  | { status: "unavailable"; reason: string };

/** Events per getEvents page: a window holds a handful of transfers from one owner to one payee. */
export const TRANSFER_PAGE_LIMIT = 100;
/** Pages read before the answer is unavailable: never a guess about what the rest holds. */
export const MAX_TRANSFER_PAGES = 10;

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const I128_MAX = (1n << 127n) - 1n;

/** The query's nonce; throws a PeraError for a malformed query (a caller bug, never an RPC answer). */
function checkQuery(q: AuthorizedTransferQuery): bigint {
  assertContractId(q.asset, "asset");
  assertAccountId(q.from, "from");
  if (typeof q.to !== "string" || !(StrKey.isValidEd25519PublicKey(q.to) || StrKey.isValidContract(q.to))) {
    throw new PeraError("invalid_address", "to must be a Stellar account id (G…) or contract id (C…)", { details: { field: "to" } });
  }
  if (typeof q.amount !== "string" || !/^[1-9][0-9]{0,38}$/.test(q.amount) || BigInt(q.amount) > I128_MAX) {
    throw new PeraError("invalid_amount", "amount must be a positive base-10 i128", { details: { field: "amount" } });
  }
  const nonce = typeof q.nonce === "string" && /^-?(0|[1-9][0-9]{0,18})$/.test(q.nonce) ? BigInt(q.nonce) : null;
  if (nonce === null || nonce < INT64_MIN || nonce > INT64_MAX) throw new PeraError("invalid_nonce", "nonce must be a base-10 int64", { details: { field: "nonce" } });
  assertLedger(q.startLedger, "startLedger");
  assertLedger(q.endLedger, "endLedger");
  if (q.startLedger > q.endLedger) throw new PeraError("invalid_ledger", "startLedger must not be after endLedger", { details: { field: "startLedger" } });
  return nonce;
}

/** RPC error text for a log line: no URL (it may carry an API key), capped. */
const reasonOf = (e: unknown): string => truncate(errorMessage(e).replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>"), 300);

const topic = (v: xdr.ScVal): string => v.toXdr("base64");

/**
 * Transactions with a transfer event of `asset` from → to of exactly `amount` in [startLedger,
 * scanEnd], in ledger order; a string when RPC cannot answer for the whole range.
 */
async function transferCandidates(server: rpc.Server, q: AuthorizedTransferQuery, scanEnd: number): Promise<{ txHash: string; ledger: number }[] | string> {
  // SAC transfer events carry four topics (CAP-67): transfer, from, to and the asset name.
  const filters: rpc.Api.EventFilter[] = [
    { type: "contract", contractIds: [q.asset], topics: [[topic(xdr.ScVal.scvSymbol("transfer")), topic(new Address(q.from).toScVal()), topic(new Address(q.to).toScVal()), "*"]] },
  ];
  const found = new Map<string, number>();
  // endLedger is exclusive in getEvents.
  let page = await server.getEvents({ filters, startLedger: q.startLedger, endLedger: scanEnd + 1, limit: TRANSFER_PAGE_LIMIT });
  if (page.oldestLedger > q.startLedger) return `ledger ${q.startLedger} is older than the oldest ledger RPC keeps (${page.oldestLedger})`;
  for (let pages = 1; ; pages++) {
    let past = false;
    for (const ev of page.events) {
      // A cursor page is not bounded by endLedger: what lies past the window ends the scan.
      if (ev.ledger > scanEnd) {
        past = true;
        break;
      }
      if (ev.ledger < q.startLedger || ev.contractId?.contractId() !== q.asset) continue;
      const transfer = readTransferEvent(ev.topic, ev.value);
      if (transfer?.from === q.from && transfer.to === q.to && transfer.amount === q.amount && !found.has(ev.txHash)) found.set(ev.txHash, ev.ledger);
    }
    // A page that is not full is the end of the scanned range.
    if (past || page.events.length < TRANSFER_PAGE_LIMIT) break;
    if (pages >= MAX_TRANSFER_PAGES) return `more than ${MAX_TRANSFER_PAGES * TRANSFER_PAGE_LIMIT} matching transfer events to check`;
    page = await server.getEvents({ filters, cursor: page.cursor, limit: TRANSFER_PAGE_LIMIT });
  }
  return [...found].map(([txHash, ledger]) => ({ txHash, ledger }));
}

// Top-level address credentials of every signable variant (legacy, CAP-71 v2, with delegates).
function addressCredentials(entry: xdr.SorobanAuthorizationEntry): xdr.SorobanAddressCredentials | null {
  const c = entry.credentials;
  switch (c.type) {
    case "sorobanCredentialsAddress":
      return c.address;
    case "sorobanCredentialsAddressV2":
      return c.addressV2;
    case "sorobanCredentialsAddressWithDelegates":
      return c.addressWithDelegates.addressCredentials;
    default:
      return null;
  }
}

/** Whether the transaction (the inner one of a fee bump) holds an invokeHostFunction auth entry of `from` with exactly `nonce`. */
function carriesNonce(envelope: xdr.TransactionEnvelope, from: string, nonce: bigint): boolean {
  const parsed = TransactionBuilder.fromXDR(envelope, NETWORK_PASSPHRASE);
  const tx = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
  return tx.operations.some(
    (op) =>
      op.type === "invokeHostFunction" &&
      (op.auth ?? []).some((entry) => {
        const creds = addressCredentials(entry);
        return creds !== null && creds.nonce === nonce && scAddressToString(creds.address) === from;
      }),
  );
}

/**
 * Looks for the settlement of a signed authorization of asset.transfer(from, to, amount) with
 * `nonce` in [startLedger, endLedger]: getEvents on the asset with the transfer, from and to topics
 * (following the cursor), the amount compared, then getTransaction for each candidate. A window that
 * starts before the ledgers RPC keeps is unavailable, never clamped. Throws only for a malformed query.
 */
export async function findAuthorizedTransfer(q: AuthorizedTransferQuery): Promise<AuthorizedTransferResult> {
  const nonce = checkQuery(q);
  const server = getRpc();
  try {
    const health = await server.getHealth();
    if (health.oldestLedger > q.startLedger) return { status: "unavailable", reason: `ledger ${q.startLedger} is older than the oldest ledger RPC keeps (${health.oldestLedger})` };
    const latestLedger = health.latestLedger;
    if (latestLedger < q.startLedger) return { status: "not_yet", latestLedger };
    const candidates = await transferCandidates(server, q, Math.min(q.endLedger, latestLedger));
    if (typeof candidates === "string") return { status: "unavailable", reason: candidates };
    let failed: { txHash: string; ledger: number } | null = null;
    for (const c of candidates) {
      const tx = await server.getTransaction(c.txHash);
      if (tx.status === rpc.Api.GetTransactionStatus.NOT_FOUND) return { status: "unavailable", reason: `RPC does not serve transaction ${c.txHash} of a matching transfer` };
      if (!carriesNonce(tx.envelopeXdr, q.from, nonce)) continue;
      if (tx.status === rpc.Api.GetTransactionStatus.SUCCESS) return { status: "found", txHash: c.txHash, ledger: c.ledger, successful: true, latestLedger };
      failed ??= c;
    }
    if (latestLedger <= q.endLedger) return { status: "not_yet", latestLedger };
    // A failed transaction changed nothing, its nonce included: only once the window closed is that final.
    return failed ? { status: "found", ...failed, successful: false, latestLedger } : { status: "absent", latestLedger };
  } catch (e) {
    return { status: "unavailable", reason: reasonOf(e) };
  }
}
