import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB_TIMEOUT_MS, openTestDb, rejection, seedUser } from "../../testing";
import type { Db } from "../client";
import { sqlState } from "../rows";
import { insertEvent, listEvents } from "./events";
import { getSetting, setSetting } from "./settings";

let db: Db;
beforeAll(async () => {
  db = await openTestDb();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => {
  await db.close();
});

const T0 = new Date("2026-12-13T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

describe("events", () => {
  it("lists a user's events chronologically, the latest N or those after `since`", async () => {
    const { user } = await seedUser(db);
    const { user: other } = await seedUser(db);
    for (let i = 0; i < 5; i++) {
      await insertEvent(db, { userId: user.id, type: "approval.requested", payload: { approvalId: `a${i}`, amount: 10n ** 20n }, ts: at(i * 1000) });
    }
    await insertEvent(db, { userId: other.id, type: "wallet.funded", ts: at(500) });

    const latest = await listEvents(db, { userId: user.id, limit: 2 });
    expect(latest.map((e) => e.payload.approvalId)).toEqual(["a3", "a4"]);
    expect(latest[0]).toMatchObject({ userId: user.id, type: "approval.requested", ts: at(3000).toISOString(), payload: { amount: "100000000000000000000" } });

    expect((await listEvents(db, { userId: user.id, since: at(1000) })).map((e) => e.payload.approvalId)).toEqual(["a2", "a3", "a4"]);
    expect((await listEvents(db, { userId: user.id, since: at(1000).toISOString(), limit: 1 })).map((e) => e.payload.approvalId)).toEqual(["a2"]);
    expect((await listEvents(db, { userId: other.id })).map((e) => e.type)).toEqual(["wallet.funded"]);
    expect((await listEvents(db, { userId: other.id }))[0]!.payload).toEqual({});
  });

  it("stores only object payloads", async () => {
    const { user } = await seedUser(db);
    expect(sqlState(await rejection(insertEvent(db, { userId: user.id, type: "x", payload: [1, 2] })))).toBe("23514");
  });
});

describe("settings", () => {
  it("sets and overwrites deployment-wide values", async () => {
    expect(await getSetting(db, "soroswap.router")).toBeNull();
    await setSetting(db, "soroswap.router", "C1");
    await setSetting(db, "soroswap.router", "C2");
    expect(await getSetting(db, "soroswap.router")).toBe("C2");
  });
});
