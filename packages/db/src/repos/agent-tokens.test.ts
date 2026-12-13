import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB_TIMEOUT_MS, openTestDb, rejection, seedUser } from "../../testing";
import type { Db } from "../client";
import { sqlState } from "../rows";
import {
  createAgentToken,
  findAgentTokenBySecret,
  getAgentToken,
  hashAgentToken,
  listAgentTokens,
  listAgentTokensByIds,
  revokeAgentToken,
  touchAgentToken,
} from "./agent-tokens";

let db: Db;
beforeAll(async () => {
  db = await openTestDb();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => {
  await db.close();
});

const T0 = new Date("2026-12-13T10:00:00.000Z");

describe("agent tokens", () => {
  it("returns a pat_ secret once and stores only its SHA-256", async () => {
    const { user } = await seedUser(db);
    const { token, secret } = await createAgentToken(db, { userId: user.id, name: "Claude Code", now: T0 });
    expect(secret).toMatch(/^pat_[A-Za-z0-9_-]{43}$/);
    expect(token).toEqual({
      id: expect.any(String),
      userId: user.id,
      name: "Claude Code",
      tokenHash: createHash("sha256").update(secret).digest("hex"),
      createdAt: T0.toISOString(),
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
    });
    const raw = await db.query("select * from agent_tokens where id = $1", [token.id]);
    expect(JSON.stringify(raw)).not.toContain(secret.slice(4));
    expect(hashAgentToken("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("resolves a presented secret, and rejects unknown, revoked and expired ones", async () => {
    const { user } = await seedUser(db);
    const live = await createAgentToken(db, { userId: user.id, name: "live" });
    const expiring = await createAgentToken(db, { userId: user.id, name: "expiring", expiresAt: new Date(T0.getTime() + 60_000) });
    const revoked = await createAgentToken(db, { userId: user.id, name: "revoked" });
    await revokeAgentToken(db, { userId: user.id, id: revoked.token.id });

    expect((await findAgentTokenBySecret(db, live.secret))?.id).toBe(live.token.id);
    expect(await findAgentTokenBySecret(db, `${live.secret}x`)).toBeNull();
    expect(await findAgentTokenBySecret(db, live.secret.slice(4))).toBeNull();
    expect(await findAgentTokenBySecret(db, revoked.secret)).toBeNull();
    expect((await findAgentTokenBySecret(db, expiring.secret, T0))?.id).toBe(expiring.token.id);
    expect(await findAgentTokenBySecret(db, expiring.secret, new Date(T0.getTime() + 60_000))).toBeNull();
  });

  it("lists newest first, optionally only usable tokens", async () => {
    const { user } = await seedUser(db);
    const a = await createAgentToken(db, { userId: user.id, name: "a", now: new Date(T0.getTime() + 1) });
    const b = await createAgentToken(db, { userId: user.id, name: "b", now: new Date(T0.getTime() + 2) });
    const c = await createAgentToken(db, { userId: user.id, name: "c", now: new Date(T0.getTime() + 3), expiresAt: T0 });
    await revokeAgentToken(db, { userId: user.id, id: a.token.id });
    expect((await listAgentTokens(db, user.id)).map((t) => t.name)).toEqual(["c", "b", "a"]);
    expect((await listAgentTokens(db, user.id, { activeOnly: true, now: new Date(T0.getTime() + 10) })).map((t) => t.id)).toEqual([b.token.id]);
    expect(c.token.expiresAt).toBe(T0.toISOString());
  });

  it("scopes every id lookup by user", async () => {
    const { user: owner } = await seedUser(db);
    const { user: other } = await seedUser(db);
    const { token } = await createAgentToken(db, { userId: owner.id, name: "mine" });
    expect(await getAgentToken(db, other.id, token.id)).toBeNull();
    expect(await listAgentTokensByIds(db, other.id, [token.id])).toEqual([]);
    expect((await listAgentTokensByIds(db, owner.id, [token.id, "missing"])).map((t) => t.id)).toEqual([token.id]);
    expect(await revokeAgentToken(db, { userId: other.id, id: token.id })).toBeNull();
    await touchAgentToken(db, { userId: other.id, id: token.id, now: T0 });
    expect(await getAgentToken(db, owner.id, token.id)).toMatchObject({ revokedAt: null, lastUsedAt: null });
  });

  it("revokes once and records use", async () => {
    const { user } = await seedUser(db);
    const { token } = await createAgentToken(db, { userId: user.id, name: "t" });
    expect(await revokeAgentToken(db, { userId: user.id, id: token.id, now: T0 })).toMatchObject({ revokedAt: T0.toISOString() });
    expect(await revokeAgentToken(db, { userId: user.id, id: token.id })).toBeNull();
    await touchAgentToken(db, { userId: user.id, id: token.id, now: new Date(T0.getTime() + 5) });
    expect((await getAgentToken(db, user.id, token.id))?.lastUsedAt).toBe(new Date(T0.getTime() + 5).toISOString());
  });

  it("requires a 1-100 character name", async () => {
    const { user } = await seedUser(db);
    expect(sqlState(await rejection(createAgentToken(db, { userId: user.id, name: "" })))).toBe("23514");
    expect(sqlState(await rejection(createAgentToken(db, { userId: user.id, name: "x".repeat(101) })))).toBe("23514");
  });
});
