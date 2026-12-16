import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB_TIMEOUT_MS, openTestDb, rejection, seedOperation, seedUser } from "../../testing";
import type { Db } from "../client";
import { sqlState } from "../rows";
import {
  createApprovedOnlyTransfer,
  getBridgeTransfer,
  listBurnedTransfers,
  listTransfersToNotify,
  markTransferBurned,
  markTransferFailed,
  markTransferMinted,
  markTransferNotified,
  recordMintSent,
  recordTransferAttempt,
} from "./bridge-transfers";

let db: Db;
beforeAll(async () => {
  db = await openTestDb();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => {
  await db.close();
});

const T0 = new Date("2026-12-13T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const RECIPIENT = `0x${"0".repeat(24)}${"ab".repeat(20)}`;

async function approved(userId: string, now = T0) {
  const op = await seedOperation(db, { userId, tool: "bridge", request: { amount: "1" } });
  const transfer = await createApprovedOnlyTransfer(db, { userId, operationId: op.id, amount: 10_000_000n, approveTx: "A".repeat(64), now });
  return { op, transfer };
}

describe("bridge transfers", () => {
  it("approved_only → burned → minted → notified", async () => {
    const { user } = await seedUser(db);
    const { op, transfer } = await approved(user.id);
    expect(transfer).toMatchObject({ status: "approved_only", amount: "10000000", approveTx: "a".repeat(64), burnTx: null, mintTxsSent: [], attempts: 0, notifiedAt: null });

    const burned = await markTransferBurned(db, { userId: user.id, operationId: op.id, burnTx: "B".repeat(64), mintRecipient: RECIPIENT.toUpperCase().replace("0X", "0x"), destDomain: 6, now: at(1) });
    expect(burned).toMatchObject({ status: "burned", burnTx: "b".repeat(64), mintRecipient: RECIPIENT, destDomain: 6 });
    expect((await listBurnedTransfers(db)).map((t) => t.operationId)).toContain(op.id);

    const pending = await recordTransferAttempt(db, { userId: user.id, operationId: op.id, error: "attestation pending_confirmations", now: at(2) });
    expect(pending).toMatchObject({ attempts: 1, lastError: "attestation pending_confirmations", message: null });
    const fetched = await recordTransferAttempt(db, { userId: user.id, operationId: op.id, error: null, nonce: "0xnonce", message: "0xmsg", attestation: "0xatt" });
    expect(fetched).toMatchObject({ attempts: 2, lastError: null, nonce: "0xnonce", message: "0xmsg", attestation: "0xatt" });

    const minted = await markTransferMinted(db, { userId: user.id, operationId: op.id, mintTx: `0x${"C".repeat(64)}`, now: at(3) });
    expect(minted).toMatchObject({ status: "minted", mintTx: `0x${"c".repeat(64)}`, nonce: "0xnonce", updatedAt: at(3).toISOString() });
    expect((await listBurnedTransfers(db)).map((t) => t.operationId)).not.toContain(op.id);

    expect((await listTransfersToNotify(db)).map((t) => t.operationId)).toContain(op.id);
    expect(await markTransferNotified(db, { userId: user.id, operationId: op.id, now: at(4) })).toMatchObject({ notifiedAt: at(4).toISOString() });
    expect(await markTransferNotified(db, { userId: user.id, operationId: op.id })).toBeNull();
    expect((await listTransfersToNotify(db)).map((t) => t.operationId)).not.toContain(op.id);
  });

  it("records a progress check without counting an attempt", async () => {
    const { user } = await seedUser(db);
    const { op } = await approved(user.id);
    await markTransferBurned(db, { userId: user.id, operationId: op.id, burnTx: "c".repeat(64), mintRecipient: RECIPIENT, destDomain: 6, now: at(1) });
    expect(await recordTransferAttempt(db, { userId: user.id, operationId: op.id, error: "Iris: pending_confirmations", now: at(2) })).toMatchObject({ attempts: 1 });

    const noted = await recordTransferAttempt(db, {
      userId: user.id,
      operationId: op.id,
      error: "mint sent; no receipt yet",
      countAttempt: false,
      nonce: "0xnonce",
      message: "0xmsg",
      attestation: "0xatt",
      now: at(3),
    });
    expect(noted).toMatchObject({ attempts: 1, lastError: "mint sent; no receipt yet", nonce: "0xnonce", message: "0xmsg", attestation: "0xatt", updatedAt: at(3).toISOString() });
    expect(await recordTransferAttempt(db, { userId: user.id, operationId: op.id, error: "Iris: pending_confirmations", countAttempt: true, now: at(4) })).toMatchObject({
      attempts: 2,
      nonce: "0xnonce",
    });

    await markTransferFailed(db, { userId: user.id, operationId: op.id, error: "gave up" });
    expect(await recordTransferAttempt(db, { userId: user.id, operationId: op.id, error: "late", countAttempt: false })).toBeNull();
  });

  it("records each sent mint once, only while burned, without touching attempts or updated_at", async () => {
    const { user } = await seedUser(db);
    const { op } = await approved(user.id);
    const tx1 = `0x${"ab".repeat(32)}`;
    const tx2 = `0x${"cd".repeat(32)}`;
    // Not burned yet: nothing can have been sent.
    expect(await recordMintSent(db, { userId: user.id, operationId: op.id, txHash: tx1 })).toBeNull();

    await markTransferBurned(db, { userId: user.id, operationId: op.id, burnTx: "9".repeat(64), mintRecipient: RECIPIENT, destDomain: 6, now: at(1) });
    await recordTransferAttempt(db, { userId: user.id, operationId: op.id, error: "Iris: pending_confirmations", now: at(2) });
    const unchanged = { attempts: 1, lastError: "Iris: pending_confirmations", updatedAt: at(2).toISOString() };
    expect(await recordMintSent(db, { userId: user.id, operationId: op.id, txHash: tx1.toUpperCase().replace("0X", "0x") })).toMatchObject({
      status: "burned",
      mintTxsSent: [tx1],
      ...unchanged,
    });
    expect(await recordMintSent(db, { userId: user.id, operationId: op.id, txHash: tx1 })).toMatchObject({ mintTxsSent: [tx1], ...unchanged });
    expect(await recordMintSent(db, { userId: user.id, operationId: op.id, txHash: tx2 })).toMatchObject({ mintTxsSent: [tx1, tx2], ...unchanged });
    expect(await recordMintSent(db, { userId: user.id, operationId: op.id, txHash: tx1 })).toMatchObject({ mintTxsSent: [tx1, tx2], ...unchanged });

    // The hashes stay with the outcome; a settled transfer takes no more.
    await markTransferMinted(db, { userId: user.id, operationId: op.id, mintTx: tx2, now: at(3) });
    expect(await recordMintSent(db, { userId: user.id, operationId: op.id, txHash: `0x${"ef".repeat(32)}` })).toBeNull();
    expect(await getBridgeTransfer(db, user.id, op.id)).toMatchObject({ status: "minted", mintTx: tx2, mintTxsSent: [tx1, tx2] });
    expect((await listTransfersToNotify(db)).find((t) => t.operationId === op.id)?.mintTxsSent).toEqual([tx1, tx2]);
  });

  it("burned → failed is announced too", async () => {
    const { user } = await seedUser(db);
    const { op } = await approved(user.id);
    await markTransferBurned(db, { userId: user.id, operationId: op.id, burnTx: "d".repeat(64), mintRecipient: RECIPIENT, destDomain: 6 });
    const failed = await markTransferFailed(db, { userId: user.id, operationId: op.id, error: "x".repeat(5000) });
    expect(failed?.status).toBe("failed");
    expect(failed?.lastError).toHaveLength(2000);
    expect((await listTransfersToNotify(db)).map((t) => t.operationId)).toContain(op.id);
  });

  it("rejects out-of-order transitions", async () => {
    const { user } = await seedUser(db);
    const { op } = await approved(user.id);
    expect(await markTransferMinted(db, { userId: user.id, operationId: op.id, mintTx: `0x${"1".repeat(64)}` })).toBeNull();
    expect(await markTransferFailed(db, { userId: user.id, operationId: op.id, error: "e" })).toBeNull();
    expect(await recordTransferAttempt(db, { userId: user.id, operationId: op.id, error: "e" })).toBeNull();
    await markTransferBurned(db, { userId: user.id, operationId: op.id, burnTx: "e".repeat(64), mintRecipient: RECIPIENT, destDomain: 6 });
    expect(await markTransferBurned(db, { userId: user.id, operationId: op.id, burnTx: "f".repeat(64), mintRecipient: RECIPIENT, destDomain: 6 })).toBeNull();
    await markTransferMinted(db, { userId: user.id, operationId: op.id, mintTx: `0x${"2".repeat(64)}` });
    expect(await markTransferFailed(db, { userId: user.id, operationId: op.id, error: "late" })).toBeNull();
    expect((await getBridgeTransfer(db, user.id, op.id))?.status).toBe("minted");
  });

  it("scopes by user", async () => {
    const { user } = await seedUser(db);
    const { user: other } = await seedUser(db);
    const { op } = await approved(user.id);
    expect(await getBridgeTransfer(db, other.id, op.id)).toBeNull();
    expect(await markTransferBurned(db, { userId: other.id, operationId: op.id, burnTx: "a".repeat(64), mintRecipient: RECIPIENT, destDomain: 6 })).toBeNull();
    expect(await recordTransferAttempt(db, { userId: other.id, operationId: op.id, error: "e" })).toBeNull();
    expect(await markTransferNotified(db, { userId: other.id, operationId: op.id })).toBeNull();
    // Burned, the transfer takes a sent mint from its own user only.
    const sentTx = `0x${"5".repeat(64)}`;
    await markTransferBurned(db, { userId: user.id, operationId: op.id, burnTx: "c".repeat(64), mintRecipient: RECIPIENT, destDomain: 6 });
    expect(await recordMintSent(db, { userId: other.id, operationId: op.id, txHash: sentTx })).toBeNull();
    expect((await getBridgeTransfer(db, user.id, op.id))?.mintTxsSent).toEqual([]);
    expect(await recordMintSent(db, { userId: user.id, operationId: op.id, txHash: sentTx })).toMatchObject({ mintTxsSent: [sentTx] });
    // A transfer can only be opened for the user's own operation (composite foreign key).
    const fresh = await seedOperation(db, { userId: user.id, tool: "bridge" });
    expect(sqlState(await rejection(createApprovedOnlyTransfer(db, { userId: other.id, operationId: fresh.id, amount: 1n, approveTx: "b".repeat(64) })))).toBe(
      "23503",
    );
    // And only once per operation.
    expect(sqlState(await rejection(createApprovedOnlyTransfer(db, { userId: user.id, operationId: op.id, amount: 1n, approveTx: "b".repeat(64) })))).toBe(
      "23505",
    );
  });

  it("checks formats: 32-byte mint recipient, hashes, positive amount", async () => {
    const { user } = await seedUser(db);
    const { op } = await approved(user.id);
    const twentyBytes = `0x${"ab".repeat(20)}`;
    expect(sqlState(await rejection(markTransferBurned(db, { userId: user.id, operationId: op.id, burnTx: "a".repeat(64), mintRecipient: twentyBytes, destDomain: 6 })))).toBe(
      "23514",
    );
    const op2 = await seedOperation(db, { userId: user.id, tool: "bridge" });
    expect(sqlState(await rejection(createApprovedOnlyTransfer(db, { userId: user.id, operationId: op2.id, amount: 0n, approveTx: "a".repeat(64) })))).toBe("23514");
    expect(sqlState(await rejection(createApprovedOnlyTransfer(db, { userId: user.id, operationId: op2.id, amount: 1n, approveTx: "0x1234" })))).toBe("23514");
    expect(sqlState(await rejection(db.query("update bridge_transfers set status = 'minted' where operation_id = $1", [op.id])))).toBe("23514");
    // Sent mint hashes: 0x + 64 hex each, and no NULL element.
    const { op: burned } = await approved(user.id);
    await markTransferBurned(db, { userId: user.id, operationId: burned.id, burnTx: "b".repeat(64), mintRecipient: RECIPIENT, destDomain: 6 });
    expect(sqlState(await rejection(recordMintSent(db, { userId: user.id, operationId: burned.id, txHash: "0x1234" })))).toBe("23514");
    expect(sqlState(await rejection(recordMintSent(db, { userId: user.id, operationId: burned.id, txHash: "ab".repeat(32) })))).toBe("23514");
    expect(sqlState(await rejection(db.query("update bridge_transfers set mint_txs_sent = array_append(mint_txs_sent, null) where operation_id = $1", [burned.id])))).toBe(
      "23514",
    );
  });
});
