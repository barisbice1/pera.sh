import { isGAddress } from "@pera/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB_TIMEOUT_MS, openTestDb, randomGAddress, rejection } from "../../testing";
import type { Db } from "../client";
import { sqlState } from "../rows";
import { bootstrapUser, ensureWallet, getUser, getUserByPrivyId, getWallet, getWalletByAddress, getWalletByPrivyWalletId, upsertUser } from "./users";

let db: Db;
beforeAll(async () => {
  db = await openTestDb();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => {
  await db.close();
});

const now = new Date("2026-12-13T10:00:00.000Z");

describe("users", () => {
  it("upsertUser is idempotent per Privy user id", async () => {
    const a = await upsertUser(db, { privyUserId: "did:privy:alice", now });
    const b = await upsertUser(db, { privyUserId: "did:privy:alice" });
    expect(a.created).toBe(true);
    expect(b).toEqual({ user: a.user, created: false });
    expect(a.user).toEqual({ id: expect.any(String), privyUserId: "did:privy:alice", createdAt: now.toISOString() });
    expect(await getUser(db, a.user.id)).toEqual(a.user);
    expect(await getUserByPrivyId(db, "did:privy:alice")).toEqual(a.user);
    expect(await getUser(db, "missing")).toBeNull();
  });

  it("rejects an empty Privy user id", async () => {
    expect(sqlState(await rejection(upsertUser(db, { privyUserId: "" })))).toBe("23514");
  });
});

describe("wallets", () => {
  it("records one wallet per user and returns the existing one afterwards", async () => {
    const { user } = await upsertUser(db, { privyUserId: "did:privy:w1" });
    const address = randomGAddress();
    expect(isGAddress(address)).toBe(true);
    const first = await ensureWallet(db, { userId: user.id, address, privyWalletId: "pw-1", now });
    expect(first.created).toBe(true);
    expect(first.wallet).toEqual({ userId: user.id, address, privyWalletId: "pw-1", createdAt: now.toISOString() });
    const again = await ensureWallet(db, { userId: user.id, address: randomGAddress(), privyWalletId: "pw-other" });
    expect(again).toEqual({ wallet: first.wallet, created: false });
    expect(await getWallet(db, user.id)).toEqual(first.wallet);
    expect(await getWalletByAddress(db, address)).toEqual(first.wallet);
    expect(await getWalletByPrivyWalletId(db, "pw-1")).toEqual(first.wallet);
  });

  it("refuses a wallet that belongs to another user", async () => {
    const { user: a } = await upsertUser(db, { privyUserId: "did:privy:w2a" });
    const { user: b } = await upsertUser(db, { privyUserId: "did:privy:w2b" });
    const address = randomGAddress();
    await ensureWallet(db, { userId: a.id, address, privyWalletId: "pw-2a" });
    await expect(ensureWallet(db, { userId: b.id, address, privyWalletId: "pw-2b" })).rejects.toMatchObject({
      code: "wallet_conflict",
      details: { constraint: "wallets_address_key" },
    });
    await expect(ensureWallet(db, { userId: b.id, address: randomGAddress(), privyWalletId: "pw-2a" })).rejects.toMatchObject({
      code: "wallet_conflict",
    });
  });

  it("rejects anything that is not a G… address", async () => {
    const { user } = await upsertUser(db, { privyUserId: "did:privy:w3" });
    expect(sqlState(await rejection(ensureWallet(db, { userId: user.id, address: "GABC", privyWalletId: "pw-3" })))).toBe("23514");
    expect(sqlState(await rejection(ensureWallet(db, { userId: user.id, address: `C${randomGAddress().slice(1)}`, privyWalletId: "pw-3" })))).toBe(
      "23514",
    );
  });
});

describe("bootstrapUser", () => {
  it("creates the user and wallet once and is a no-op on later logins", async () => {
    const wallet = { address: randomGAddress(), privyWalletId: "pw-boot" };
    const first = await bootstrapUser(db, { privyUserId: "did:privy:boot", wallet, now });
    expect(first).toMatchObject({ userCreated: true, walletCreated: true, wallet: { address: wallet.address } });
    const second = await bootstrapUser(db, { privyUserId: "did:privy:boot", wallet });
    expect(second).toEqual({ user: first.user, userCreated: false, wallet: first.wallet, walletCreated: false });
    const withoutWallet = await bootstrapUser(db, { privyUserId: "did:privy:boot" });
    expect(withoutWallet.wallet).toEqual(first.wallet);
  });

  it("creates nothing when the wallet conflicts (one transaction)", async () => {
    const taken = { address: randomGAddress(), privyWalletId: "pw-taken" };
    await bootstrapUser(db, { privyUserId: "did:privy:owner", wallet: taken });
    await expect(bootstrapUser(db, { privyUserId: "did:privy:intruder", wallet: taken })).rejects.toMatchObject({ code: "wallet_conflict" });
    expect(await getUserByPrivyId(db, "did:privy:intruder")).toBeNull();
  });

  it("supports a user without a wallet yet", async () => {
    const r = await bootstrapUser(db, { privyUserId: "did:privy:nowallet" });
    expect(r).toMatchObject({ userCreated: true, wallet: null, walletCreated: false });
  });
});
