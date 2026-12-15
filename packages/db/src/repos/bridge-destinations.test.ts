import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB_TIMEOUT_MS, openTestDb, rejection, seedUser } from "../../testing";
import type { Db } from "../client";
import { sqlState } from "../rows";
import { confirmBridgeDestination, createBridgeDestination, getConfirmedBridgeDestination, getPendingBridgeDestination } from "./bridge-destinations";

let db: Db;
beforeAll(async () => {
  db = await openTestDb();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => {
  await db.close();
});

const EVM = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
const message = (addr: string) => `pera:bridge-destination:${addr.toLowerCase()}`;

describe("bridge destinations", () => {
  it("stores the message, confirms it with the signature and serves the confirmed address", async () => {
    const { user } = await seedUser(db);
    const created = await createBridgeDestination(db, { userId: user.id, evmAddress: EVM, message: message(EVM), now: new Date("2026-12-13T10:00:00.000Z") });
    expect(created).toMatchObject({ evmAddress: EVM.toLowerCase(), signature: null, confirmedAt: null });
    expect(await getConfirmedBridgeDestination(db, user.id)).toBeNull();

    const pending = await getPendingBridgeDestination(db, user.id, EVM.toUpperCase().replace("0X", "0x"));
    expect(pending?.id).toBe(created.id);

    const confirmed = await confirmBridgeDestination(db, { id: created.id, userId: user.id, signature: "sig-base64", now: new Date("2026-12-13T10:01:00.000Z") });
    expect(confirmed).toMatchObject({ signature: "sig-base64", confirmedAt: "2026-12-13T10:01:00.000Z" });
    expect(await getConfirmedBridgeDestination(db, user.id)).toEqual(confirmed);
    expect(await getPendingBridgeDestination(db, user.id, EVM)).toBeNull();
    expect(await confirmBridgeDestination(db, { id: created.id, userId: user.id, signature: "again" })).toBeNull();
  });

  it("serves the most recently confirmed address", async () => {
    const { user } = await seedUser(db);
    const other = "0x1111111111111111111111111111111111111111";
    const a = await createBridgeDestination(db, { userId: user.id, evmAddress: EVM, message: message(EVM) });
    const b = await createBridgeDestination(db, { userId: user.id, evmAddress: other, message: message(other) });
    await confirmBridgeDestination(db, { id: a.id, userId: user.id, signature: "s1", now: new Date("2026-12-13T10:00:00.000Z") });
    await confirmBridgeDestination(db, { id: b.id, userId: user.id, signature: "s2", now: new Date("2026-12-13T11:00:00.000Z") });
    expect((await getConfirmedBridgeDestination(db, user.id))?.evmAddress).toBe(other);
  });

  it("keeps one pending message per address: a new message replaces the older, same timestamp included", async () => {
    const { user } = await seedUser(db);
    const other = "0x2222222222222222222222222222222222222222";
    const now = new Date("2026-12-13T12:00:00.000Z");
    const confirmed = await createBridgeDestination(db, { userId: user.id, evmAddress: EVM, message: message(EVM), now });
    await confirmBridgeDestination(db, { id: confirmed.id, userId: user.id, signature: "s0", now });
    const older = await createBridgeDestination(db, { userId: user.id, evmAddress: EVM, message: `${message(EVM)}:1`, now });
    const elsewhere = await createBridgeDestination(db, { userId: user.id, evmAddress: other, message: message(other), now });
    const newer = await createBridgeDestination(db, { userId: user.id, evmAddress: EVM, message: `${message(EVM)}:2`, now });
    expect((await getPendingBridgeDestination(db, user.id, EVM))?.id).toBe(newer.id);
    expect(await confirmBridgeDestination(db, { id: older.id, userId: user.id, signature: "late" })).toBeNull();
    expect((await getPendingBridgeDestination(db, user.id, other))?.id).toBe(elsewhere.id);
    expect((await getConfirmedBridgeDestination(db, user.id))?.id).toBe(confirmed.id);
  });

  it("never confirms another user's registration", async () => {
    const { user: owner } = await seedUser(db);
    const { user: intruder } = await seedUser(db);
    const created = await createBridgeDestination(db, { userId: owner.id, evmAddress: EVM, message: message(EVM) });
    expect(await confirmBridgeDestination(db, { id: created.id, userId: intruder.id, signature: "forged" })).toBeNull();
    expect(await getPendingBridgeDestination(db, intruder.id, EVM)).toBeNull();
    expect(await getConfirmedBridgeDestination(db, owner.id)).toBeNull();
  });

  it("only accepts pera:-prefixed messages and 20-byte EVM addresses", async () => {
    const { user } = await seedUser(db);
    expect(sqlState(await rejection(createBridgeDestination(db, { userId: user.id, evmAddress: EVM, message: "please sign" })))).toBe("23514");
    expect(sqlState(await rejection(createBridgeDestination(db, { userId: user.id, evmAddress: "0x1234", message: message("0x1234") })))).toBe("23514");
  });
});
