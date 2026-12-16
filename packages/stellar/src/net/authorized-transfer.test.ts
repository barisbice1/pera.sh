import { Address, Contract, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { NETWORK_PASSPHRASE, USDC } from "@pera/core/constants";
import { isPeraError } from "@pera/core/errors";
import { TOKEN, account, addr, buildTx, call, i128, invoke, str, sym } from "../pure/effects/test-helpers";
import { MAX_TRANSFER_PAGES, TRANSFER_PAGE_LIMIT, findAuthorizedTransfer, type AuthorizedTransferQuery } from "./authorized-transfer";
import { configureStellar, resetStellar } from "./clients";

const OWNER = account(1);
const PAYEE = account(2);
const FACILITATOR = account(4);
const SPONSOR = account(5);
const NONCE = 7001n;
const END = 2000;
const QUERY: AuthorizedTransferQuery = { asset: USDC.sac, from: OWNER, to: PAYEE, amount: "100000", nonce: NONCE.toString(), startLedger: END - 121, endLedger: END };
const hashOf = (n: number): string => n.toString(16).padStart(64, "0");

let ids = 0;

/** A getEvents entry: the USDC SAC's transfer event (CAP-67 topics), an i128 amount or the { amount, to_muxed_id } map. */
function transferEvent(o: { ledger: number; txHash: string; amount?: bigint; from?: string; to?: string; contract?: string; muxed?: boolean }): rpc.Api.EventResponse {
  const amount = i128(o.amount ?? 100_000n);
  const value = o.muxed
    ? xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: sym("amount"), val: amount }), new xdr.ScMapEntry({ key: sym("to_muxed_id"), val: xdr.ScVal.scvU64(5n) })])
    : amount;
  return {
    id: `${o.ledger}-${++ids}`,
    type: "contract",
    ledger: o.ledger,
    ledgerClosedAt: "2026-12-16T00:00:00Z",
    transactionIndex: 1,
    operationIndex: 0,
    txHash: o.txHash,
    contractId: new Contract(o.contract ?? USDC.sac),
    topic: [sym("transfer"), addr(o.from ?? OWNER), addr(o.to ?? PAYEE), str(`USDC:${USDC.issuer}`)],
    value,
  };
}

/** `address`'s authorization of the transfer, with `nonce` (legacy or CAP-71 v2 credentials). */
function authEntry(address: string, nonce: bigint, v2 = false): xdr.SorobanAuthorizationEntry {
  const creds = new xdr.SorobanAddressCredentials({ address: new Address(address).toScAddress(), nonce, signatureExpirationLedger: END, signature: xdr.ScVal.scvVoid() });
  return new xdr.SorobanAuthorizationEntry({
    credentials: v2 ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds) : xdr.SorobanCredentials.sorobanCredentialsAddress(creds),
    rootInvocation: call(USDC.sac, "transfer", [addr(OWNER), addr(PAYEE), i128(100_000n)]),
  });
}

/** The facilitator's transaction carrying `entries`, as RPC getTransaction returns it; feeBump wraps it. */
function settlement(status: "SUCCESS" | "FAILED", entries: xdr.SorobanAuthorizationEntry[], opts: { feeBump?: boolean; ledger?: number } = {}): rpc.Api.GetTransactionResponse {
  const tx = buildTx(FACILITATOR, [invoke(USDC.sac, "transfer", [addr(OWNER), addr(PAYEE), i128(100_000n)], entries)]);
  const envelope = opts.feeBump ? TransactionBuilder.buildFeeBumpTransaction(SPONSOR, "200", tx, NETWORK_PASSPHRASE).toEnvelope() : tx.toEnvelope();
  const s = status === "SUCCESS" ? rpc.Api.GetTransactionStatus.SUCCESS : rpc.Api.GetTransactionStatus.FAILED;
  return { status: s, envelopeXdr: envelope, ledger: opts.ledger ?? END - 50 } as unknown as rpc.Api.GetTransactionResponse;
}

interface Stub {
  latestLedger: number;
  oldestLedger: number;
  /** getEvents answers in order; a page's oldestLedger defaults to the server's. */
  pages: { events: rpc.Api.EventResponse[]; oldestLedger?: number }[];
  txs: Map<string, rpc.Api.GetTransactionResponse>;
  eventsError?: Error;
  requests: rpc.Api.GetEventsRequest[];
  txCalls: string[];
}

function stubRpc(o: Partial<Pick<Stub, "latestLedger" | "oldestLedger" | "pages" | "txs" | "eventsError">> = {}): Stub {
  const stub: Stub = { latestLedger: END + 10, oldestLedger: 1, pages: [], txs: new Map(), requests: [], txCalls: [], ...o };
  const server = {
    getHealth: async () => ({ status: "healthy", latestLedger: stub.latestLedger, oldestLedger: stub.oldestLedger, ledgerRetentionWindow: 120_960 }),
    getEvents: async (request: rpc.Api.GetEventsRequest): Promise<rpc.Api.GetEventsResponse> => {
      stub.requests.push(request);
      if (stub.eventsError) throw stub.eventsError;
      const n = stub.requests.length - 1;
      const page = stub.pages[n] ?? { events: [] };
      return { events: page.events, cursor: `cursor-${n + 1}`, latestLedger: stub.latestLedger, oldestLedger: page.oldestLedger ?? stub.oldestLedger, latestLedgerCloseTime: "0", oldestLedgerCloseTime: "0" };
    },
    getTransaction: async (hash: string) => {
      stub.txCalls.push(hash);
      return stub.txs.get(hash) ?? { status: rpc.Api.GetTransactionStatus.NOT_FOUND, txHash: hash, latestLedger: stub.latestLedger, latestLedgerCloseTime: 0, oldestLedger: stub.oldestLedger, oldestLedgerCloseTime: 0 };
    },
  };
  configureStellar({ rpc: server as unknown as rpc.Server });
  return stub;
}

/** A full page of transfers that do not match (another amount). */
const fillerPage = (fromLedger: number): rpc.Api.EventResponse[] =>
  Array.from({ length: TRANSFER_PAGE_LIMIT }, (_, i) => transferEvent({ ledger: fromLedger + Math.floor(i / 10), txHash: hashOf(10_000 + i), amount: 1n }));

afterEach(() => resetStellar());

describe("findAuthorizedTransfer", () => {
  it("finds the settlement by its transfer event, then the transaction's auth entry with the nonce", async () => {
    const stub = stubRpc({ pages: [{ events: [transferEvent({ ledger: 1950, txHash: hashOf(1) })] }], txs: new Map([[hashOf(1), settlement("SUCCESS", [authEntry(OWNER, NONCE)])]]) });
    expect(await findAuthorizedTransfer(QUERY)).toEqual({ status: "found", txHash: hashOf(1), ledger: 1950, successful: true, latestLedger: END + 10 });
    const topics = [sym("transfer").toXdr("base64"), addr(OWNER).toXdr("base64"), addr(PAYEE).toXdr("base64"), "*"];
    // endLedger is exclusive in getEvents: the window through END.
    expect(stub.requests).toEqual([{ filters: [{ type: "contract", contractIds: [USDC.sac], topics: [topics] }], startLedger: END - 121, endLedger: END + 1, limit: TRANSFER_PAGE_LIMIT }]);
    expect(stub.txCalls).toEqual([hashOf(1)]);
  });

  it("follows the cursor while pages are full, and looks up only transfers of the amount", async () => {
    const stub = stubRpc({
      pages: [{ events: fillerPage(1880) }, { events: [transferEvent({ ledger: 1990, txHash: hashOf(2) })] }],
      txs: new Map([[hashOf(2), settlement("SUCCESS", [authEntry(OWNER, NONCE)])]]),
    });
    expect(await findAuthorizedTransfer(QUERY)).toMatchObject({ status: "found", txHash: hashOf(2), ledger: 1990, successful: true });
    expect(stub.requests[1]).toEqual({ filters: stub.requests[0]!.filters, cursor: "cursor-1", limit: TRANSFER_PAGE_LIMIT });
    expect(stub.txCalls).toEqual([hashOf(2)]);
  });

  it("never counts another transfer of the same amount to the same payee: the nonce must be the owner's", async () => {
    // Another nonce of the owner, and the right nonce under another address.
    const stub = stubRpc({
      pages: [{ events: [transferEvent({ ledger: 1950, txHash: hashOf(3) })] }],
      txs: new Map([[hashOf(3), settlement("SUCCESS", [authEntry(OWNER, NONCE + 1n), authEntry(PAYEE, NONCE)])]]),
    });
    expect(await findAuthorizedTransfer(QUERY)).toEqual({ status: "absent", latestLedger: END + 10 });
    expect(stub.txCalls).toEqual([hashOf(3)]);
  });

  it("does not look at a transfer of another amount, or one another contract emitted", async () => {
    const stub = stubRpc({
      pages: [{ events: [transferEvent({ ledger: 1950, txHash: hashOf(4), amount: 100_001n }), transferEvent({ ledger: 1951, txHash: hashOf(5), contract: TOKEN })] }],
    });
    expect(await findAuthorizedTransfer(QUERY)).toEqual({ status: "absent", latestLedger: END + 10 });
    expect(stub.txCalls).toEqual([]);
  });

  it("reads a fee bump's inner transaction (CAP-71 credentials) and the CAP-67 { amount, to_muxed_id } data", async () => {
    stubRpc({
      pages: [{ events: [transferEvent({ ledger: 1960, txHash: hashOf(6), muxed: true })] }],
      txs: new Map([[hashOf(6), settlement("SUCCESS", [authEntry(OWNER, NONCE, true)], { feeBump: true })]]),
    });
    expect(await findAuthorizedTransfer(QUERY)).toMatchObject({ status: "found", txHash: hashOf(6), successful: true });
  });

  it("is unavailable when the window starts before the ledgers RPC keeps: never clamped", async () => {
    const pruned = stubRpc({ oldestLedger: END - 120 });
    expect(await findAuthorizedTransfer(QUERY)).toEqual({ status: "unavailable", reason: `ledger ${END - 121} is older than the oldest ledger RPC keeps (${END - 120})` });
    expect(pruned.requests).toEqual([]);

    // Pruned between the two calls: the events answer says so.
    stubRpc({ pages: [{ events: [], oldestLedger: END - 100 }] });
    expect(await findAuthorizedTransfer(QUERY)).toMatchObject({ status: "unavailable", reason: expect.stringContaining(`(${END - 100})`) });
  });

  it("is unavailable when RPC fails, without the URL in the reason", async () => {
    stubRpc({ eventsError: new Error("request to https://rpc.example/?apikey=s3cret failed: ECONNRESET") });
    const r = await findAuthorizedTransfer(QUERY);
    expect(r).toMatchObject({ status: "unavailable", reason: expect.stringContaining("ECONNRESET") });
    expect(JSON.stringify(r)).not.toContain("s3cret");
  });

  it("is unavailable when RPC does not serve the transaction of a matching transfer", async () => {
    stubRpc({ pages: [{ events: [transferEvent({ ledger: 1950, txHash: hashOf(7) })] }] });
    expect(await findAuthorizedTransfer(QUERY)).toMatchObject({ status: "unavailable", reason: expect.stringContaining(hashOf(7)) });
  });

  it("is not_yet until RPC is past endLedger, scanning only the ledgers that closed", async () => {
    const open = stubRpc({ latestLedger: END - 10 });
    expect(await findAuthorizedTransfer(QUERY)).toEqual({ status: "not_yet", latestLedger: END - 10 });
    expect(open.requests[0]).toMatchObject({ startLedger: END - 121, endLedger: END - 9 });

    stubRpc({ latestLedger: END });
    expect(await findAuthorizedTransfer(QUERY)).toEqual({ status: "not_yet", latestLedger: END });

    // Nothing to scan yet.
    const early = stubRpc({ latestLedger: END - 130 });
    expect(await findAuthorizedTransfer(QUERY)).toEqual({ status: "not_yet", latestLedger: END - 130 });
    expect(early.requests).toEqual([]);

    // A settlement before the window closed is found at once.
    stubRpc({ latestLedger: END - 10, pages: [{ events: [transferEvent({ ledger: END - 20, txHash: hashOf(8) })] }], txs: new Map([[hashOf(8), settlement("SUCCESS", [authEntry(OWNER, NONCE)])]]) });
    expect(await findAuthorizedTransfer(QUERY)).toMatchObject({ status: "found", txHash: hashOf(8), successful: true });
  });

  it("is absent once RPC is past endLedger without a settlement", async () => {
    stubRpc({ latestLedger: END + 1 });
    expect(await findAuthorizedTransfer(QUERY)).toEqual({ status: "absent", latestLedger: END + 1 });
  });

  it("counts a settlement that only failed once the window closed, as found but not successful", async () => {
    const failed = () => ({ pages: [{ events: [transferEvent({ ledger: 1950, txHash: hashOf(9) })] }], txs: new Map([[hashOf(9), settlement("FAILED", [authEntry(OWNER, NONCE)])]]) });
    stubRpc({ latestLedger: END - 5, ...failed() });
    expect(await findAuthorizedTransfer(QUERY)).toEqual({ status: "not_yet", latestLedger: END - 5 });
    stubRpc({ latestLedger: END + 5, ...failed() });
    expect(await findAuthorizedTransfer(QUERY)).toEqual({ status: "found", txHash: hashOf(9), ledger: 1950, successful: false, latestLedger: END + 5 });
  });

  it("stops at the first event past the window on a cursor page", async () => {
    const stub = stubRpc({
      pages: [{ events: fillerPage(1880) }, { events: [transferEvent({ ledger: END + 1, txHash: hashOf(11), amount: 1n }), transferEvent({ ledger: END + 2, txHash: hashOf(12) })] }],
      txs: new Map([[hashOf(12), settlement("SUCCESS", [authEntry(OWNER, NONCE)])]]),
    });
    expect(await findAuthorizedTransfer(QUERY)).toEqual({ status: "absent", latestLedger: END + 10 });
    expect(stub.requests).toHaveLength(2);
    expect(stub.txCalls).toEqual([]);
  });

  it("gives up as unavailable past MAX_TRANSFER_PAGES full pages", async () => {
    const stub = stubRpc({ pages: Array.from({ length: MAX_TRANSFER_PAGES + 1 }, () => ({ events: fillerPage(1880) })) });
    expect(await findAuthorizedTransfer(QUERY)).toMatchObject({ status: "unavailable", reason: expect.stringContaining("matching transfer events") });
    expect(stub.requests).toHaveLength(MAX_TRANSFER_PAGES);
  });

  it("throws for a malformed query, before any RPC call", async () => {
    const stub = stubRpc();
    for (const [change, code] of [
      [{ nonce: "7e3" }, "invalid_nonce"],
      [{ nonce: (1n << 63n).toString() }, "invalid_nonce"],
      [{ amount: "0" }, "invalid_amount"],
      [{ to: "not-an-address" }, "invalid_address"],
      [{ startLedger: END + 1 }, "invalid_ledger"],
    ] as const) {
      const e = await findAuthorizedTransfer({ ...QUERY, ...change }).then(
        () => null,
        (err: unknown) => err,
      );
      expect(isPeraError(e) && e.code).toBe(code);
    }
    expect(stub.requests).toEqual([]);
  });
});
