import { randomUUID } from "node:crypto";
import { createAgentToken, findAgentTokenBySecret, getAgentToken, hashAgentToken, LISTED_INACTIVE_AGENT_TOKENS, MAX_ACTIVE_AGENT_TOKENS } from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectionCommands } from "../connect";
import type { ApiEnv } from "../env";
import { buildTestContext, TEST_DEMO_RESOURCE_URL, TEST_NOW, type TestContext, type TestOwner } from "../testing";
import { agentTokenView, registerAgentTokensRoutes } from "./agent-tokens";
import { bearer, errorOf, newPrivyUser, routeHarness, type RouteHarness } from "./test-support";

let tc: TestContext;
let h: RouteHarness;

const DAY_MS = 86_400_000;
const NOW = new Date(TEST_NOW);

beforeAll(async () => {
  tc = await buildTestContext();
  h = await routeHarness(tc, [registerAgentTokensRoutes]);
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  await h?.app.close();
  await tc?.close();
});

/** `n` tokens named "bulk 1".."bulk n", one second apart after NOW, in one statement. */
async function bulkTokens(userId: string, n: number, o: { revokedAt?: Date; expiresAt?: Date }): Promise<void> {
  await tc.db.query(
    `insert into agent_tokens (id, user_id, name, token_hash, created_at, expires_at, revoked_at)
     select gen_random_uuid()::text, $1, 'bulk ' || g, encode(sha256(convert_to($2 || ':' || g, 'UTF8')), 'hex'),
            $3::timestamptz + make_interval(secs => g), $4::timestamptz, $5::timestamptz
     from generate_series(1, $6::int) g`,
    [userId, randomUUID(), NOW.toISOString(), o.expiresAt?.toISOString() ?? null, o.revokedAt?.toISOString() ?? null, n],
  );
}

const mint = (owner: { identityToken: string }, payload: unknown, app = h.app) =>
  app.inject({ method: "POST", url: "/v1/agent-tokens", headers: bearer(owner.identityToken), payload: payload as object });
const list = (owner: TestOwner) => h.app.inject({ method: "GET", url: "/v1/agent-tokens", headers: bearer(owner.identityToken) });
const revoke = (owner: TestOwner, id: string) => h.app.inject({ method: "DELETE", url: `/v1/agent-tokens/${id}`, headers: bearer(owner.identityToken) });

describe("authentication", () => {
  it("needs a signed-in owner and refuses pat_ tokens", async () => {
    expect((await h.app.inject({ method: "GET", url: "/v1/agent-tokens" })).statusCode).toBe(401);
    expect((await h.app.inject({ method: "POST", url: "/v1/agent-tokens", payload: { name: "x" } })).statusCode).toBe(401);
    expect((await h.app.inject({ method: "DELETE", url: "/v1/agent-tokens/abc" })).statusCode).toBe(401);
    const owner = await tc.createOwner();
    const { token } = await tc.createAgent(owner.userId);
    // An assistant can never mint or revoke tokens with its own token.
    const res = await h.app.inject({ method: "POST", url: "/v1/agent-tokens", headers: bearer(token), payload: { name: "x" } });
    expect(res.statusCode).toBe(403);
    expect(errorOf(res).code).toBe("pat_not_allowed");
  });
});

describe("POST /v1/agent-tokens", () => {
  it("mints a token shown once, with the connection commands and the try prompt", async () => {
    const owner = await tc.createOwner();
    const res = await mint(owner, { name: "Claude Code" });
    expect(res.statusCode).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json();
    expect(body).toEqual({
      id: expect.any(String),
      name: "Claude Code",
      token: expect.stringMatching(/^pat_[A-Za-z0-9_-]{43}$/),
      createdAt: NOW.toISOString(),
      expiresAt: new Date(TEST_NOW + 90 * DAY_MS).toISOString(),
      commands: connectionCommands({ publicApiUrl: tc.ctx.env.PUBLIC_API_URL, token: body.token }),
      tryPrompt: `Pay this URL: ${TEST_DEMO_RESOURCE_URL}`,
    });
    expect(body.commands.claudeCode.http).toContain("http://localhost:3000/mcp");
    // Only the hash is stored; the token resolves to this user's row.
    const found = await findAgentTokenBySecret(tc.db, body.token, NOW);
    expect(found).toMatchObject({ id: body.id, userId: owner.userId, tokenHash: hashAgentToken(body.token) });
    expect(JSON.stringify(body)).not.toContain(hashAgentToken(body.token));
  });

  it("accepts lifetimes of 1 to 365 days", async () => {
    const owner = await tc.createOwner();
    expect((await mint(owner, { name: "short", expiresInDays: 1 })).json().expiresAt).toBe(new Date(TEST_NOW + DAY_MS).toISOString());
    expect((await mint(owner, { name: "long", expiresInDays: 365 })).json().expiresAt).toBe(new Date(TEST_NOW + 365 * DAY_MS).toISOString());
  });

  it("validates the body", async () => {
    const owner = await tc.createOwner();
    for (const payload of [
      {},
      { name: "" },
      { name: "  " },
      { name: "x".repeat(101) },
      { name: "a\tb" },
      { name: "ok", expiresInDays: 0 },
      { name: "ok", expiresInDays: 366 },
      { name: "ok", expiresInDays: "30" },
      { name: "ok", scopes: ["pay"] },
    ]) {
      const res = await mint(owner, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorOf(res).code).toBe("invalid_request");
    }
    expect((await list(owner)).json().items).toEqual([]);
  });

  it("has no try prompt without a demo resource", async () => {
    const owner = await tc.createOwner();
    const env = { ...tc.ctx.env, DEMO_RESOURCE_URL: undefined } as ApiEnv;
    const bare = await routeHarness(tc, [registerAgentTokensRoutes], { ctx: { env } });
    expect((await mint(owner, { name: "x" }, bare.app)).json().tryPrompt).toBeNull();
    await bare.app.close();
  });

  it("works before the wallet exists", async () => {
    expect((await mint(newPrivyUser(tc), { name: "early" })).statusCode).toBe(201);
  });

  it(`refuses a token past ${MAX_ACTIVE_AGENT_TOKENS} active ones with 409 too_many_agent_tokens; revoked and expired ones do not count`, async () => {
    const owner = await tc.createOwner();
    await bulkTokens(owner.userId, MAX_ACTIVE_AGENT_TOKENS - 1, {});
    await bulkTokens(owner.userId, 3, { revokedAt: NOW });
    await bulkTokens(owner.userId, 3, { expiresAt: NOW });
    const last = (await mint(owner, { name: "fiftieth" })).json();
    expect(last.token).toMatch(/^pat_/);

    const refused = await mint(owner, { name: "one too many" });
    expect(refused.statusCode).toBe(409);
    expect(errorOf(refused)).toEqual({
      code: "too_many_agent_tokens",
      message: expect.stringMatching(/at most 50 active agent tokens/i),
      details: { active: MAX_ACTIVE_AGENT_TOKENS, max: MAX_ACTIVE_AGENT_TOKENS },
    });

    await revoke(owner, last.id);
    expect((await mint(owner, { name: "fits again" })).statusCode).toBe(201);
  });
});

describe("GET /v1/agent-tokens", () => {
  it("lists the owner's tokens newest first with their status, never the hash", async () => {
    const owner = await tc.createOwner();
    const expired = await createAgentToken(tc.db, { userId: owner.userId, name: "old", expiresAt: new Date(TEST_NOW - DAY_MS), now: new Date(TEST_NOW - 2 * DAY_MS) });
    const revoked = await createAgentToken(tc.db, { userId: owner.userId, name: "revoked", expiresAt: new Date(TEST_NOW + DAY_MS), now: new Date(TEST_NOW - 3_600_000) });
    await revoke(owner, revoked.token.id);
    const active = (await mint(owner, { name: "active" })).json();

    const res = await list(owner);
    expect(res.statusCode).toBe(200);
    const { items } = res.json();
    expect(items.map((t: { name: string; status: string }) => [t.name, t.status])).toEqual([
      ["active", "active"],
      ["revoked", "revoked"],
      ["old", "expired"],
    ]);
    expect(items[0]).toEqual({ id: active.id, name: "active", createdAt: NOW.toISOString(), expiresAt: active.expiresAt, lastUsedAt: null, revokedAt: null, status: "active" });
    const text = res.body;
    expect(text).not.toMatch(/tokenHash|token_hash|pat_/);
    expect(text).not.toContain(expired.token.tokenHash);
  });

  it("shows each user only their own tokens", async () => {
    const a = await tc.createOwner();
    const b = await tc.createOwner();
    await mint(a, { name: "a's" });
    expect((await list(b)).json().items).toEqual([]);
  });

  it("always lists every active token, even behind more than a hundred newer revoked ones", async () => {
    const owner = await tc.createOwner();
    const laptop = (await mint(owner, { name: "laptop" })).json();
    await bulkTokens(owner.userId, 110, { revokedAt: NOW });

    const { items } = (await list(owner)).json() as { items: { id: string; name: string; status: string }[] };
    expect(items.at(-1)).toMatchObject({ id: laptop.id, name: "laptop", status: "active" });
    expect(items.filter((t) => t.status === "active")).toHaveLength(1);
    // Only the newest inactive ones, so the list stays short.
    expect(items.filter((t) => t.status === "revoked")).toHaveLength(LISTED_INACTIVE_AGENT_TOKENS);
    expect(items[0]!.name).toBe("bulk 110");
    // It can still be revoked from the list.
    expect((await revoke(owner, laptop.id)).json()).toMatchObject({ id: laptop.id, status: "revoked" });
  });
});

describe("DELETE /v1/agent-tokens/:id", () => {
  it("revokes the token, idempotently", async () => {
    const owner = await tc.createOwner();
    const created = (await mint(owner, { name: "x" })).json();
    const first = await revoke(owner, created.id);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ id: created.id, status: "revoked", revokedAt: NOW.toISOString() });
    expect(await findAgentTokenBySecret(tc.db, created.token, NOW)).toBeNull();
    const again = await revoke(owner, created.id);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
  });

  it("answers 404 for another user's token or an unknown id, and leaves the token alone", async () => {
    const owner = await tc.createOwner();
    const intruder = await tc.createOwner();
    const created = (await mint(owner, { name: "x" })).json();
    for (const id of [created.id, "00000000-0000-4000-8000-000000000000"]) {
      const res = await revoke(intruder, id);
      expect(res.statusCode).toBe(404);
      expect(errorOf(res).code).toBe("token_not_found");
    }
    expect((await getAgentToken(tc.db, owner.userId, created.id))?.revokedAt).toBeNull();
    expect((await revoke(owner, "bad%20id")).statusCode).toBe(400);
  });
});

describe("agentTokenView", () => {
  it("picks the public fields and lets revoked win over expired", () => {
    const token = {
      id: "t",
      userId: "u",
      name: "n",
      tokenHash: "ab".repeat(32),
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-02-01T00:00:00.000Z",
      lastUsedAt: null,
      revokedAt: "2026-01-15T00:00:00.000Z",
    };
    expect(agentTokenView(token, NOW)).toEqual({
      id: "t",
      name: "n",
      createdAt: token.createdAt,
      expiresAt: token.expiresAt,
      lastUsedAt: null,
      revokedAt: token.revokedAt,
      status: "revoked",
    });
    expect(agentTokenView({ ...token, revokedAt: null }, NOW).status).toBe("expired");
    expect(agentTokenView({ ...token, revokedAt: null, expiresAt: null }, NOW).status).toBe("active");
  });
});
