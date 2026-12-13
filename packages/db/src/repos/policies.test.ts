import { USDC, XLM_SAC } from "@pera/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB_TIMEOUT_MS, openTestDb, rejection, seedUser } from "../../testing";
import type { Db } from "../client";
import { sqlState } from "../rows";
import { getLatestPolicy, getPolicyVersion, insertPolicy } from "./policies";

let db: Db;
beforeAll(async () => {
  db = await openTestDb();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => {
  await db.close();
});

const policy = (usdcPerCall: string) => ({
  version: 1,
  autoTools: [],
  perCall: { [USDC.sac]: usdcPerCall, [XLM_SAC]: "100000000" },
  daily: { [USDC.sac]: "50000000", [XLM_SAC]: "1000000000" },
  writeContracts: [],
  payPayees: [],
  payDomains: ["demo.example.com"],
  bridgeDestination: null,
});

describe("policies", () => {
  it("stores versions 1, 2, … and serves the latest", async () => {
    const { user } = await seedUser(db);
    expect(await getLatestPolicy(db, user.id)).toBeNull();
    const v1 = await insertPolicy(db, { userId: user.id, rules: policy("10000000"), now: new Date("2026-12-13T10:00:00.000Z") });
    const v2 = await insertPolicy(db, { userId: user.id, rules: policy("20000000") });
    expect(v1).toMatchObject({ userId: user.id, version: 1, createdAt: "2026-12-13T10:00:00.000Z" });
    expect(v2.version).toBe(2);
    expect(v1.rules).toEqual(policy("10000000"));
    expect(await getLatestPolicy(db, user.id)).toEqual(v2);
    expect(await getPolicyVersion(db, user.id, 1)).toEqual(v1);
    expect(await getPolicyVersion(db, user.id, 3)).toBeNull();
  });

  it("numbers each user's versions independently", async () => {
    const { user: a } = await seedUser(db);
    const { user: b } = await seedUser(db);
    await insertPolicy(db, { userId: a.id, rules: policy("1") });
    await insertPolicy(db, { userId: a.id, rules: policy("2") });
    expect((await insertPolicy(db, { userId: b.id, rules: policy("3") })).version).toBe(1);
    expect(await getPolicyVersion(db, b.id, 2)).toBeNull();
  });

  it("allocates distinct versions for concurrent saves", async () => {
    const { user } = await seedUser(db);
    const saved = await Promise.all([1, 2, 3, 4].map((i) => insertPolicy(db, { userId: user.id, rules: policy(String(i)) })));
    expect(saved.map((s) => s.version).sort()).toEqual([1, 2, 3, 4]);
  });

  it("works inside a caller's transaction", async () => {
    const { user } = await seedUser(db);
    await expect(
      db.transaction(async (tx) => {
        await insertPolicy(tx, { userId: user.id, rules: policy("5") });
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");
    expect(await getLatestPolicy(db, user.id)).toBeNull();
  });

  it("only stores JSON objects as rules", async () => {
    const { user } = await seedUser(db);
    expect(sqlState(await rejection(insertPolicy(db, { userId: user.id, rules: ["not", "an", "object"] })))).toBe("23514");
  });
});
