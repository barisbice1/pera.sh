import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB_TIMEOUT_MS, openTestDb, rejection, seedOperation, seedUser } from "../../testing";
import type { Db } from "../client";
import { sqlState } from "../rows";
import { listChainTxs, listChainTxsForOperations, recordChainTx, updateChainTxStatus } from "./chain-txs";

let db: Db;
beforeAll(async () => {
  db = await openTestDb();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => {
  await db.close();
});

const stellarHash = (c: string) => c.repeat(64);
const baseHash = (c: string) => `0x${c.repeat(64)}`;

describe("chain_txs", () => {
  it("records Stellar and Base Sepolia transactions of an operation in order", async () => {
    const { user } = await seedUser(db);
    const op = await seedOperation(db, { userId: user.id, tool: "bridge" });
    const T0 = new Date("2026-12-13T10:00:00.000Z");
    const burn = await recordChainTx(db, { userId: user.id, operationId: op.id, network: "stellar:testnet", hash: stellarHash("A"), kind: "burn", status: "submitted", now: T0 });
    expect(burn).toMatchObject({ hash: stellarHash("a"), network: "stellar:testnet", kind: "burn", status: "submitted", createdAt: T0.toISOString() });
    await recordChainTx(db, { userId: user.id, operationId: op.id, network: "eip155:84532", hash: baseHash("b"), kind: "mint", status: "succeeded", now: new Date(T0.getTime() + 1) });
    expect((await listChainTxs(db, user.id, op.id)).map((t) => t.kind)).toEqual(["burn", "mint"]);
  });

  it("updates the status when the same hash is recorded again for the same operation", async () => {
    const { user } = await seedUser(db);
    const op = await seedOperation(db, { userId: user.id });
    const first = await recordChainTx(db, { userId: user.id, operationId: op.id, network: "stellar:testnet", hash: stellarHash("c"), kind: "payment", status: "submitted" });
    const again = await recordChainTx(db, { userId: user.id, operationId: op.id, network: "stellar:testnet", hash: stellarHash("c"), kind: "payment", status: "succeeded" });
    expect(again).toMatchObject({ id: first.id, status: "succeeded" });
    expect(await listChainTxs(db, user.id, op.id)).toHaveLength(1);
  });

  it("refuses a hash already recorded for another operation", async () => {
    const { user } = await seedUser(db);
    const a = await seedOperation(db, { userId: user.id });
    const b = await seedOperation(db, { userId: user.id });
    await recordChainTx(db, { userId: user.id, operationId: a.id, network: "stellar:testnet", hash: stellarHash("d"), kind: "payment", status: "submitted" });
    await expect(
      recordChainTx(db, { userId: user.id, operationId: b.id, network: "stellar:testnet", hash: stellarHash("d"), kind: "payment", status: "failed" }),
    ).rejects.toMatchObject({ code: "chain_tx_conflict" });
  });

  it("scopes updates and lists by user", async () => {
    const { user } = await seedUser(db);
    const { user: other } = await seedUser(db);
    const op = await seedOperation(db, { userId: user.id });
    await recordChainTx(db, { userId: user.id, operationId: op.id, network: "stellar:testnet", hash: stellarHash("e"), kind: "payment", status: "submitted" });
    expect(await updateChainTxStatus(db, { userId: other.id, network: "stellar:testnet", hash: stellarHash("e"), status: "failed" })).toBeNull();
    expect(await listChainTxs(db, other.id, op.id)).toEqual([]);
    expect(await updateChainTxStatus(db, { userId: user.id, network: "stellar:testnet", hash: stellarHash("E"), status: "unknown" })).toMatchObject({ status: "unknown" });
    expect(sqlState(await rejection(recordChainTx(db, { userId: other.id, operationId: op.id, network: "stellar:testnet", hash: stellarHash("f"), kind: "x", status: "pending" })))).toBe(
      "23503",
    );
  });

  it("lists several operations' transactions in one query, grouped and scoped by user", async () => {
    const { user } = await seedUser(db);
    const { user: other } = await seedUser(db);
    const a = await seedOperation(db, { userId: user.id });
    const b = await seedOperation(db, { userId: user.id });
    const empty = await seedOperation(db, { userId: user.id });
    const foreign = await seedOperation(db, { userId: other.id });
    await recordChainTx(db, { userId: user.id, operationId: a.id, network: "stellar:testnet", hash: stellarHash("7"), kind: "approve", status: "succeeded", now: new Date("2026-12-14T10:00:00.000Z") });
    await recordChainTx(db, { userId: user.id, operationId: b.id, network: "stellar:testnet", hash: stellarHash("8"), kind: "payment", status: "failed", now: new Date("2026-12-14T10:00:01.000Z") });
    await recordChainTx(db, { userId: user.id, operationId: a.id, network: "stellar:testnet", hash: stellarHash("9"), kind: "burn", status: "submitted", now: new Date("2026-12-14T10:00:02.000Z") });
    await recordChainTx(db, { userId: other.id, operationId: foreign.id, network: "stellar:testnet", hash: stellarHash("0"), kind: "payment", status: "succeeded" });

    const byOp = await listChainTxsForOperations(db, user.id, [a.id, b.id, empty.id, foreign.id]);
    expect([...byOp.keys()]).toEqual([a.id, b.id, empty.id, foreign.id]);
    expect(byOp.get(a.id)!.map((t) => t.kind)).toEqual(["approve", "burn"]);
    expect(byOp.get(a.id)).toEqual(await listChainTxs(db, user.id, a.id));
    expect(byOp.get(b.id)!.map((t) => t.kind)).toEqual(["payment"]);
    expect(byOp.get(empty.id)).toEqual([]);
    expect(byOp.get(foreign.id)).toEqual([]);
    expect((await listChainTxsForOperations(db, user.id, [])).size).toBe(0);
  });

  it("checks the hash format per network and the enums", async () => {
    const { user } = await seedUser(db);
    const op = await seedOperation(db, { userId: user.id });
    const base = { userId: user.id, operationId: op.id, kind: "payment", status: "submitted" as const };
    expect(sqlState(await rejection(recordChainTx(db, { ...base, network: "stellar:testnet", hash: baseHash("1") })))).toBe("23514");
    expect(sqlState(await rejection(recordChainTx(db, { ...base, network: "eip155:84532", hash: stellarHash("1") })))).toBe("23514");
    await expect(recordChainTx(db, { ...base, network: "stellar:pubnet" as never, hash: stellarHash("2") })).rejects.toMatchObject({ code: "invalid_chain_network" });
    await expect(recordChainTx(db, { ...base, network: "stellar:testnet", hash: stellarHash("3"), status: "done" as never })).rejects.toMatchObject({
      code: "invalid_chain_tx_status",
    });
  });
});
