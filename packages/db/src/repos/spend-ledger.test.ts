import { USDC, XLM_SAC } from "@pera/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB_TIMEOUT_MS, openTestDb, rejection, seedOperation, seedUser } from "../../testing";
import type { Db, Tx } from "../client";
import { sqlState } from "../rows";
import {
  listExpiredUnknownSpend,
  listSpendByOperation,
  lockSpend,
  markSpendUnknown,
  releaseExpiredUnknown,
  releaseSpend,
  reserveSpend,
  rollingUsage,
  settlePartAndRelease,
  settleSpend,
  SPEND_WINDOW_MS,
  usageSince,
  withSpendLock,
} from "./spend-ledger";

let db: Db;
beforeAll(async () => {
  db = await openTestDb();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => {
  await db.close();
});

const T0 = new Date("2026-12-13T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

async function reserved(userId: string, rows: { asset: string; amount: bigint | string }[], now = T0) {
  const op = await seedOperation(db, { userId });
  const entries = await db.transaction((tx) => reserveSpend(tx, { userId, operationId: op.id, rows, now }));
  return { op, entries };
}

describe("spend ledger", () => {
  it("reserves every outflow and counts reserved + settled + unknown per asset, not released", async () => {
    const { user } = await seedUser(db);
    const a = await reserved(user.id, [{ asset: USDC.sac, amount: 10_000_000n }, { asset: XLM_SAC, amount: "100" }]);
    expect(a.entries).toHaveLength(2);
    expect(a.entries[0]).toMatchObject({ asset: USDC.sac, amount: "10000000", state: "reserved", createdAt: T0.toISOString(), validUntil: null });
    const b = await reserved(user.id, [{ asset: USDC.sac, amount: 2_000_000n }]);
    const c = await reserved(user.id, [{ asset: USDC.sac, amount: 3_000_000n }]);
    const d = await reserved(user.id, [{ asset: USDC.sac, amount: 4_000_000n }]);
    await settleSpend(db, { userId: user.id, operationId: b.op.id });
    await markSpendUnknown(db, { userId: user.id, operationId: c.op.id, validUntil: at(300_000) });
    await releaseSpend(db, { userId: user.id, operationId: d.op.id });
    expect(await usageSince(db, user.id, T0)).toEqual({ [USDC.sac]: "15000000", [XLM_SAC]: "100" });
  });

  it("uses a rolling 24-hour window", async () => {
    const { user } = await seedUser(db);
    await reserved(user.id, [{ asset: USDC.sac, amount: 1n }], T0);
    await reserved(user.id, [{ asset: USDC.sac, amount: 2n }], at(SPEND_WINDOW_MS));
    expect(await rollingUsage(db, user.id, at(SPEND_WINDOW_MS))).toEqual({ [USDC.sac]: "3" });
    expect(await rollingUsage(db, user.id, at(SPEND_WINDOW_MS + 1))).toEqual({ [USDC.sac]: "2" });
    expect(await rollingUsage(db, user.id, at(3 * SPEND_WINDOW_MS))).toEqual({});
  });

  it("sums i128-sized amounts exactly", async () => {
    const { user } = await seedUser(db);
    const big = 2n ** 126n;
    await reserved(user.id, [{ asset: USDC.sac, amount: big }]);
    await reserved(user.id, [{ asset: USDC.sac, amount: big - 1n }]);
    expect(await usageSince(db, user.id, T0)).toEqual({ [USDC.sac]: (2n * big - 1n).toString() });
  });

  it("moves entries only from the allowed states", async () => {
    const { user } = await seedUser(db);
    const { op } = await reserved(user.id, [{ asset: USDC.sac, amount: 5n }]);
    expect(await markSpendUnknown(db, { userId: user.id, operationId: op.id, validUntil: at(60_000), now: at(1) })).toMatchObject([
      { state: "unknown", validUntil: at(60_000).toISOString(), updatedAt: at(1).toISOString() },
    ]);
    expect(await releaseSpend(db, { userId: user.id, operationId: op.id })).toEqual([]);
    expect(await markSpendUnknown(db, { userId: user.id, operationId: op.id, validUntil: null })).toEqual([]);
    expect(await settleSpend(db, { userId: user.id, operationId: op.id })).toMatchObject([{ state: "settled" }]);
    expect(await releaseSpend(db, { userId: user.id, operationId: op.id, from: ["reserved", "unknown"] })).toEqual([]);
    await expect(settleSpend(db, { userId: user.id, operationId: op.id, from: ["spent" as never] })).rejects.toMatchObject({ code: "invalid_spend_state" });
  });

  it("can move one step's entries by id", async () => {
    const { user } = await seedUser(db);
    const { op, entries } = await reserved(user.id, [{ asset: USDC.sac, amount: 7n }, { asset: XLM_SAC, amount: 300n }]);
    const xlm = entries.find((e) => e.asset === XLM_SAC)!;
    await settleSpend(db, { userId: user.id, operationId: op.id, ids: [xlm.id] });
    await releaseSpend(db, { userId: user.id, operationId: op.id });
    const states = Object.fromEntries((await listSpendByOperation(db, user.id, op.id)).map((e) => [e.asset, e.state]));
    expect(states).toEqual({ [USDC.sac]: "released", [XLM_SAC]: "settled" });
  });

  it("releases unknown entries only after valid_until", async () => {
    const { user } = await seedUser(db);
    const { op } = await reserved(user.id, [{ asset: USDC.sac, amount: 9n }]);
    const { op: noExpiry } = await reserved(user.id, [{ asset: USDC.sac, amount: 1n }]);
    await markSpendUnknown(db, { userId: user.id, operationId: op.id, validUntil: at(300_000) });
    await markSpendUnknown(db, { userId: user.id, operationId: noExpiry.id, validUntil: null });

    expect((await listExpiredUnknownSpend(db, at(299_999))).filter((e) => e.userId === user.id)).toEqual([]);
    expect(await releaseExpiredUnknown(db, { userId: user.id, operationId: op.id, now: at(299_999) })).toEqual([]);
    expect((await listExpiredUnknownSpend(db, at(300_000))).filter((e) => e.userId === user.id).map((e) => e.operationId)).toEqual([op.id]);
    expect(await releaseExpiredUnknown(db, { userId: user.id, operationId: op.id, now: at(300_000) })).toMatchObject([{ state: "released" }]);
    expect(await releaseExpiredUnknown(db, { userId: user.id, operationId: noExpiry.id, now: at(10 * SPEND_WINDOW_MS) })).toEqual([]);
    expect(await usageSince(db, user.id, T0)).toEqual({ [USDC.sac]: "1" });
  });

  it("settles part of an asset's entries, splitting the one that straddles, and releases the rest at once", async () => {
    const { user } = await seedUser(db);
    const { op } = await reserved(user.id, [{ asset: XLM_SAC, amount: 10_000_100n }, { asset: USDC.sac, amount: 5n }], T0);
    await db.transaction((tx) => reserveSpend(tx, { userId: user.id, operationId: op.id, rows: [{ asset: XLM_SAC, amount: 300n }], now: at(1) }));
    const changed = await settlePartAndRelease(db, { userId: user.id, operationId: op.id, asset: XLM_SAC, amount: 150n, now: at(2) });
    expect(changed).toHaveLength(4);
    const rows = (await listSpendByOperation(db, user.id, op.id)).map((e) => ({ asset: e.asset, amount: e.amount, state: e.state, createdAt: e.createdAt, updatedAt: e.updatedAt }));
    expect(rows).toHaveLength(4);
    // The oldest XLM entry holds the settled part; its remainder keeps the reservation's time.
    expect(rows).toEqual(
      expect.arrayContaining([
        { asset: XLM_SAC, amount: "150", state: "settled", createdAt: T0.toISOString(), updatedAt: at(2).toISOString() },
        { asset: XLM_SAC, amount: "9999950", state: "released", createdAt: T0.toISOString(), updatedAt: at(2).toISOString() },
        { asset: USDC.sac, amount: "5", state: "released", createdAt: T0.toISOString(), updatedAt: at(2).toISOString() },
        { asset: XLM_SAC, amount: "300", state: "released", createdAt: at(1).toISOString(), updatedAt: at(2).toISOString() },
      ]),
    );
    expect(await usageSince(db, user.id, T0)).toEqual({ [XLM_SAC]: "150" });
    // Nothing is left in the from states: a second call changes nothing.
    expect(await settlePartAndRelease(db, { userId: user.id, operationId: op.id, asset: XLM_SAC, amount: 150n })).toEqual([]);
  });

  it("settles whole entries when the amount covers them, never more than they hold, and only from the given states", async () => {
    const { user } = await seedUser(db);
    const { op } = await reserved(user.id, [{ asset: XLM_SAC, amount: 100n }]);
    await markSpendUnknown(db, { userId: user.id, operationId: op.id, validUntil: at(60_000) });
    expect(await settlePartAndRelease(db, { userId: user.id, operationId: op.id, asset: XLM_SAC, amount: 500n })).toEqual([]);
    expect(await settlePartAndRelease(db, { userId: user.id, operationId: op.id, asset: XLM_SAC, amount: 500n, from: ["unknown", "reserved"] })).toMatchObject([
      { amount: "100", state: "settled", validUntil: at(60_000).toISOString() },
    ]);
    expect((await listSpendByOperation(db, user.id, op.id)).map((e) => [e.amount, e.state])).toEqual([["100", "settled"]]);

    const { op: none } = await reserved(user.id, [{ asset: XLM_SAC, amount: 100n }]);
    expect(await settlePartAndRelease(db, { userId: user.id, operationId: none.id, asset: XLM_SAC, amount: 0n })).toMatchObject([{ amount: "100", state: "released" }]);
    await expect(settlePartAndRelease(db, { userId: user.id, operationId: none.id, asset: XLM_SAC, amount: -1n })).rejects.toMatchObject({ code: "invalid_amount" });
  });

  it("never touches another user's entries", async () => {
    const { user } = await seedUser(db);
    const { user: other } = await seedUser(db);
    const { op } = await reserved(user.id, [{ asset: USDC.sac, amount: 11n }]);
    expect(await releaseSpend(db, { userId: other.id, operationId: op.id })).toEqual([]);
    expect(await settleSpend(db, { userId: other.id, operationId: op.id })).toEqual([]);
    expect(await settlePartAndRelease(db, { userId: other.id, operationId: op.id, asset: USDC.sac, amount: 1n })).toEqual([]);
    expect(await listSpendByOperation(db, other.id, op.id)).toEqual([]);
    expect(await usageSince(db, other.id, T0)).toEqual({});
    expect(sqlState(await rejection(db.transaction((tx) => reserveSpend(tx, { userId: other.id, operationId: op.id, rows: [{ asset: USDC.sac, amount: 1n }] }))))).toBe(
      "23503",
    );
  });

  it("validates amounts and assets, and skips zero amounts", async () => {
    const { user } = await seedUser(db);
    const op = await seedOperation(db, { userId: user.id });
    const reserve = (rows: { asset: string; amount: bigint | string }[]) => db.transaction((tx) => reserveSpend(tx, { userId: user.id, operationId: op.id, rows }));
    await expect(reserve([{ asset: USDC.sac, amount: -1n }])).rejects.toMatchObject({ code: "invalid_amount" });
    await expect(reserve([{ asset: USDC.sac, amount: "0.5" }])).rejects.toMatchObject({ code: "invalid_amount" });
    expect(sqlState(await rejection(reserve([{ asset: "XLM", amount: 1n }])))).toBe("23514");
    expect(await reserve([{ asset: USDC.sac, amount: 0n }])).toEqual([]);
  });

  it("keeps the daily cap with the lock → usage → reserve pattern", async () => {
    const { user } = await seedUser(db);
    const cap = 5n * 10_000_000n;
    const amount = 10_000_000n;
    const attempt = async () => {
      const op = await seedOperation(db, { userId: user.id });
      return db.transaction(async (tx) => {
        await lockSpend(tx, user.id);
        const used = BigInt((await usageSince(tx, user.id, at(-SPEND_WINDOW_MS)))[USDC.sac] ?? "0");
        if (used + amount > cap) return false;
        await reserveSpend(tx, { userId: user.id, operationId: op.id, rows: [{ asset: USDC.sac, amount }] });
        return true;
      });
    };
    const results = await Promise.all(Array.from({ length: 10 }, attempt));
    expect(results.filter(Boolean)).toHaveLength(5);
    expect(await usageSince(db, user.id, at(-SPEND_WINDOW_MS))).toEqual({ [USDC.sac]: cap.toString() });
  });
});

describe("withSpendLock", () => {
  const cap = 5n * 10_000_000n;
  const amount = 10_000_000n;

  it("hands fn the rolling usage read under the lock, so concurrent calls keep the cap", async () => {
    const { user } = await seedUser(db);
    const ops = await Promise.all(Array.from({ length: 10 }, () => seedOperation(db, { userId: user.id })));
    const results = await Promise.all(
      ops.map((op) =>
        withSpendLock(db, { userId: user.id, now: T0 }, async (tx, usage) => {
          if (BigInt(usage[USDC.sac] ?? "0") + amount > cap) return false;
          await reserveSpend(tx, { userId: user.id, operationId: op.id, rows: [{ asset: USDC.sac, amount }], now: T0 });
          return true;
        }),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(5);
    expect(await rollingUsage(db, user.id, T0)).toEqual({ [USDC.sac]: cap.toString() });
  });

  it("joins the caller's transaction and rolls back with it", async () => {
    const { user } = await seedUser(db);
    const op = await seedOperation(db, { userId: user.id });
    const reserveOne = (tx: Tx) =>
      withSpendLock(tx, { userId: user.id, now: T0 }, (inner) => reserveSpend(inner, { userId: user.id, operationId: op.id, rows: [{ asset: USDC.sac, amount: 1n }], now: T0 }));
    await expect(
      db.transaction(async (tx) => {
        await reserveOne(tx);
        throw new Error("abort after reserving");
      }),
    ).rejects.toThrow("abort after reserving");
    await expect(
      withSpendLock(db, { userId: user.id }, async (tx) => {
        await reserveSpend(tx, { userId: user.id, operationId: op.id, rows: [{ asset: USDC.sac, amount: 2n }] });
        throw new Error("policy says no");
      }),
    ).rejects.toThrow("policy says no");
    expect(await listSpendByOperation(db, user.id, op.id)).toEqual([]);
    await db.transaction(reserveOne);
    expect(await rollingUsage(db, user.id, T0)).toEqual({ [USDC.sac]: "1" });
  });
});
