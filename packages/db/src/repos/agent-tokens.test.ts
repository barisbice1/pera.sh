import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB_TIMEOUT_MS, openTestDb, rejection, seedUser } from "../../testing";
import type { Db } from "../client";
import { sqlState } from "../rows";
import {
  createAgentToken,
  findAgentTokenBySecret,
  getAgentToken,
  hashAgentToken,
  LISTED_INACTIVE_AGENT_TOKENS,
  listAgentTokens,
  listAgentTokensByIds,
  MAX_ACTIVE_AGENT_TOKENS,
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

  it("lists every active token, however many revoked or expired ones are newer, and caps only the inactive ones", async () => {
    const { user } = await seedUser(db);
    const now = new Date(T0.getTime() + 3_600_000);
    const laptop = await createAgentToken(db, { userId: user.id, name: "laptop", expiresAt: new Date(T0.getTime() + 90 * 86_400_000), now: T0 });
    await bulkTokens(user.id, 110, { from: new Date(T0.getTime() + 1_000), revokedAt: now });
    await bulkTokens(user.id, 5, { from: new Date(T0.getTime() + 200_000), expiresAt: now });
    const desk = await createAgentToken(db, { userId: user.id, name: "desk", now: new Date(T0.getTime() + 300_000) });

    const listed = await listAgentTokens(db, user.id, { now });
    expect(listed).toHaveLength(2 + LISTED_INACTIVE_AGENT_TOKENS);
    expect(listed[0]!.id).toBe(desk.token.id);
    expect(listed.at(-1)!.id).toBe(laptop.token.id);
    // Newest first throughout; the inactive ones are the newest of their kind (the 5 expired, then revoked).
    for (let i = 1; i < listed.length; i++) expect(listed[i - 1]!.createdAt >= listed[i]!.createdAt).toBe(true);
    expect(listed.slice(1, 6).every((t) => t.revokedAt === null && t.expiresAt === now.toISOString())).toBe(true);

    expect((await listAgentTokens(db, user.id, { now, inactiveLimit: 2 })).map((t) => t.name)).toEqual(["desk", "bulk 5", "bulk 4", "laptop"]);
    expect((await listAgentTokens(db, user.id, { now, inactiveLimit: 0 })).map((t) => t.name)).toEqual(["desk", "laptop"]);
    expect((await listAgentTokens(db, user.id, { now, activeOnly: true })).map((t) => t.name)).toEqual(["desk", "laptop"]);
  });

  it(`refuses a token past ${MAX_ACTIVE_AGENT_TOKENS} active ones; revoked and expired ones do not count`, async () => {
    const { user } = await seedUser(db);
    const { user: other } = await seedUser(db);
    await bulkTokens(user.id, MAX_ACTIVE_AGENT_TOKENS - 1, { from: T0 });
    await bulkTokens(user.id, 5, { from: T0, revokedAt: T0 });
    await bulkTokens(user.id, 5, { from: T0, expiresAt: T0 });
    const last = await createAgentToken(db, { userId: user.id, name: "fiftieth", now: T0 });

    const refused = await rejection(createAgentToken(db, { userId: user.id, name: "one too many", now: T0 }));
    expect(refused).toMatchObject({ code: "too_many_agent_tokens", details: { active: MAX_ACTIVE_AGENT_TOKENS, max: MAX_ACTIVE_AGENT_TOKENS } });
    expect((refused as Error).message).toMatch(/at most 50 active agent tokens/i);
    expect(await listAgentTokens(db, user.id, { now: T0, activeOnly: true })).toHaveLength(MAX_ACTIVE_AGENT_TOKENS);
    // Another user is not affected; revoking one makes room; maxActive: null lifts the cap.
    expect((await createAgentToken(db, { userId: other.id, name: "theirs", now: T0 })).token.userId).toBe(other.id);
    await revokeAgentToken(db, { userId: user.id, id: last.token.id, now: T0 });
    expect((await createAgentToken(db, { userId: user.id, name: "fits again", now: T0 })).token.name).toBe("fits again");
    expect((await createAgentToken(db, { userId: user.id, name: "uncapped", now: T0, maxActive: null })).token.name).toBe("uncapped");
    await expect(createAgentToken(db, { userId: user.id, name: "small cap", now: T0, maxActive: 3 })).rejects.toMatchObject({ code: "too_many_agent_tokens" });
  });
});

/** `n` tokens named "bulk 1".."bulk n", one second apart from `from`, in one statement. */
async function bulkTokens(userId: string, n: number, o: { from: Date; revokedAt?: Date; expiresAt?: Date }): Promise<void> {
  await db.query(
    `insert into agent_tokens (id, user_id, name, token_hash, created_at, expires_at, revoked_at)
     select gen_random_uuid()::text, $1, 'bulk ' || g, encode(sha256(convert_to($2 || ':' || g, 'UTF8')), 'hex'),
            $3::timestamptz + make_interval(secs => g), $4::timestamptz, $5::timestamptz
     from generate_series(1, $6::int) g`,
    [userId, randomUUID(), o.from.toISOString(), o.expiresAt?.toISOString() ?? null, o.revokedAt?.toISOString() ?? null, n],
  );
}
