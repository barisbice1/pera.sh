import { isPeraError, PeraError } from "@pera/core";
import { getAgentToken, revokeAgentToken } from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { PRIVY_ERROR, type PrivyGateway } from "@pera/privy";
import type { FastifyRequest } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildTestContext, TEST_NOW, type TestContext } from "../testing";
import { bearerToken, createAuthenticators, isAgentToken, presentsAgentToken, requireWallet } from "./auth";
import { statusFor } from "./errors";
import type { DashboardUser } from "./types";

const request = (authorization?: string | string[]): FastifyRequest =>
  ({ headers: authorization === undefined ? {} : { authorization } }) as unknown as FastifyRequest;
const withToken = (token: string) => request(`Bearer ${token}`);

async function failure(p: Promise<unknown>): Promise<PeraError> {
  try {
    await p;
  } catch (e) {
    if (isPeraError(e)) return e;
    throw e;
  }
  throw new Error("expected a PeraError");
}

describe("bearerToken", () => {
  it("reads the token of an RFC 6750 header, scheme in any case", () => {
    expect(bearerToken(request("Bearer abc.def"))).toBe("abc.def");
    expect(bearerToken(request("bearer abc"))).toBe("abc");
    expect(bearerToken(request("BEARER   abc  "))).toBe("abc");
    expect(bearerToken(request("Bearer fake-identity-token.1.did:privy:x"))).toBe("fake-identity-token.1.did:privy:x");
  });

  it.each([
    ["no header", undefined],
    ["an empty header", ""],
    ["another scheme", "Basic dXNlcjpwYXNz"],
    ["the scheme alone", "Bearer"],
    ["the scheme and blanks", "Bearer   "],
    ["two tokens", "Bearer one two"],
    ["a token without a scheme", "pat_abc"],
    ["a repeated header", ["Bearer a", "Bearer b"]],
  ])("finds no token in %s", (_what, header) => {
    expect(bearerToken(request(header as string | undefined))).toBeNull();
  });

  it("tells agent tokens apart", () => {
    expect(isAgentToken("pat_abc")).toBe(true);
    expect(isAgentToken("eyJhbGciOi")).toBe(false);
    expect(presentsAgentToken(request("Bearer pat_abc"))).toBe(true);
    expect(presentsAgentToken(request("Bearer eyJ"))).toBe(false);
    expect(presentsAgentToken(request())).toBe(false);
  });
});

describe("createAuthenticators", () => {
  let tc: TestContext;

  beforeAll(async () => {
    tc = await buildTestContext();
  }, TEST_DB_TIMEOUT_MS);
  afterAll(async () => tc?.close());
  afterEach(() => {
    tc.clock.set(TEST_NOW);
    vi.restoreAllMocks();
  });

  describe("dashboard (Privy identity token)", () => {
    it("returns the owner with the wallet stored for them", async () => {
      const owner = await tc.createOwner({ fund: false });
      const user = await createAuthenticators(tc.ctx).dashboard(withToken(owner.identityToken));
      expect(user).toEqual({
        userId: owner.userId,
        privyUserId: owner.privyUserId,
        wallet: { address: owner.wallet.address, privyWalletId: owner.wallet.privyWalletId },
      });
    });

    it("creates the user on first sign-in, with no wallet yet, and finds the same user afterwards", async () => {
      const privyUserId = tc.privy.addUser();
      const token = tc.privy.issueIdentityToken(privyUserId);
      const first = await createAuthenticators(tc.ctx).dashboard(withToken(token));
      expect(first).toMatchObject({ privyUserId, wallet: null });
      tc.clock.advance(60_000);
      const again = await createAuthenticators(tc.ctx).dashboard(withToken(tc.privy.issueIdentityToken(privyUserId)));
      expect(again.userId).toBe(first.userId);
      const rows = await tc.db.query<{ n: number }>("select count(*)::int as n from users where privy_user_id = $1", [privyUserId]);
      expect(rows[0]!.n).toBe(1);
    });

    it("keeps owners apart: each token resolves to its own user and wallet", async () => {
      const alice = await tc.createOwner({ fund: false });
      const bob = await tc.createOwner({ fund: false });
      const auth = createAuthenticators(tc.ctx);
      const [a, b] = await Promise.all([auth.dashboard(withToken(alice.identityToken)), auth.dashboard(withToken(bob.identityToken))]);
      expect([a.userId, a.wallet?.address]).toEqual([alice.userId, alice.wallet.address]);
      expect([b.userId, b.wallet?.address]).toEqual([bob.userId, bob.wallet.address]);
    });

    it.each([
      ["no Authorization header", request()],
      ["another scheme", request("Basic dXNlcjpwYXNz")],
      ["the scheme alone", request("Bearer")],
    ])("answers %s with 401 unauthorized", async (_what, req) => {
      const err = await failure(createAuthenticators(tc.ctx).dashboard(req));
      expect([err.code, statusFor(err.code)]).toEqual(["unauthorized", 401]);
    });

    it("answers an agent token with 403 pat_not_allowed without asking Privy", async () => {
      const owner = await tc.createOwner({ fund: false });
      const { token } = await tc.createAgent(owner.userId);
      const verify = vi.spyOn(tc.privy, "verifyIdentityToken");
      const err = await failure(createAuthenticators(tc.ctx).dashboard(withToken(token)));
      expect([err.code, statusFor(err.code)]).toEqual(["pat_not_allowed", 403]);
      expect(verify).not.toHaveBeenCalled();
      expect(JSON.stringify({ message: err.message, details: err.details })).not.toContain(token);
    });

    it("answers an unknown or revoked identity token with 401 invalid_identity_token and the reason only", async () => {
      const owner = await tc.createOwner({ fund: false });
      tc.privy.revokeIdentityToken(owner.identityToken);
      for (const token of [owner.identityToken, "garbage-token"]) {
        const err = await failure(createAuthenticators(tc.ctx).dashboard(withToken(token)));
        expect([err.code, statusFor(err.code)]).toEqual(["invalid_identity_token", 401]);
        expect(err.details).toEqual({ reason: "invalid" });
        expect(err.cause).toBeUndefined();
        expect(err.message).not.toContain(token);
      }
    });

    it("answers an expired identity token with 401 and reason expired, dropping Privy's own error", async () => {
      // The fake gateway has no expiry; this is the error the real verifier throws for an expired token.
      const expired: PrivyGateway = Object.assign(Object.create(tc.privy) as PrivyGateway, {
        verifyIdentityToken: async (): Promise<never> => {
          throw new PeraError(PRIVY_ERROR.invalidIdentityToken, "Privy identity token is invalid or expired", {
            details: { op: "identity.verify", reason: "expired" },
            cause: new Error("\"exp\" claim timestamp check failed for eyJhbGciOiJFUzI1NiJ9.payload.sig"),
          });
        },
      });
      const err = await failure(createAuthenticators({ ...tc.ctx, privy: expired }).dashboard(withToken("eyJhbGciOiJFUzI1NiJ9.payload.sig")));
      expect([err.code, statusFor(err.code)]).toEqual(["invalid_identity_token", 401]);
      expect(err.details).toEqual({ reason: "expired" });
      expect(err.cause).toBeUndefined();
      expect(JSON.stringify({ message: err.message, details: err.details })).not.toContain("eyJ");
    });

    it("passes a Privy outage through as 503 privy_unavailable: the token may be fine", async () => {
      const owner = await tc.createOwner({ fund: false });
      tc.privy.failNext("identity.verify", "unavailable");
      const err = await failure(createAuthenticators(tc.ctx).dashboard(withToken(owner.identityToken)));
      expect([err.code, statusFor(err.code)]).toEqual([PRIVY_ERROR.unavailable, 503]);
      // The next attempt succeeds.
      expect((await createAuthenticators(tc.ctx).dashboard(withToken(owner.identityToken))).userId).toBe(owner.userId);
    });

    it("verifies once per request however often a route asks", async () => {
      const owner = await tc.createOwner({ fund: false });
      const verify = vi.spyOn(tc.privy, "verifyIdentityToken");
      const auth = createAuthenticators(tc.ctx);
      const req = withToken(owner.identityToken);
      const [a, b] = await Promise.all([auth.dashboard(req), auth.dashboard(req)]);
      expect(a).toEqual(b);
      expect(verify).toHaveBeenCalledTimes(1);
      // A failure is remembered for the request too.
      const bad = withToken("garbage-token");
      await failure(auth.dashboard(bad));
      await failure(auth.dashboard(bad));
      expect(verify).toHaveBeenCalledTimes(2);
      // Another request verifies again.
      await auth.dashboard(withToken(owner.identityToken));
      expect(verify).toHaveBeenCalledTimes(3);
    });
  });

  describe("agent (pat_ token)", () => {
    it("returns the caller of a live token and records its use at the API clock's time", async () => {
      const owner = await tc.createOwner({ fund: false });
      const { token, caller } = await tc.createAgent(owner.userId, { name: "claude-code" });
      tc.clock.advance(5_000);
      const got = await createAuthenticators(tc.ctx).agent(withToken(token));
      expect(got).toEqual(caller);
      expect(got).toMatchObject({ userId: owner.userId, tokenName: "claude-code", client: null });
      expect(got.tokenHash).not.toContain(token);
      const stored = await getAgentToken(tc.db, owner.userId, caller.tokenId);
      expect(stored?.lastUsedAt).toBe(new Date(TEST_NOW + 5_000).toISOString());
    });

    it("resolves each token to its own owner", async () => {
      const alice = await tc.createOwner({ fund: false });
      const bob = await tc.createOwner({ fund: false });
      const a = await tc.createAgent(alice.userId);
      const b = await tc.createAgent(bob.userId);
      const auth = createAuthenticators(tc.ctx);
      expect((await auth.agent(withToken(a.token))).userId).toBe(alice.userId);
      expect((await auth.agent(withToken(b.token))).userId).toBe(bob.userId);
      // Bob's token never touches Alice's.
      expect((await getAgentToken(tc.db, alice.userId, a.caller.tokenId))?.lastUsedAt).not.toBeNull();
      expect(await getAgentToken(tc.db, alice.userId, b.caller.tokenId)).toBeNull();
    });

    it.each([
      ["no Authorization header", () => request()],
      ["an identity token", () => withToken("fake-identity-token.1.did:privy:someone")],
      ["an unknown pat_ token", () => withToken(`pat_${"x".repeat(43)}`)],
      ["a bare prefix", () => withToken("pat_")],
      ["another scheme", () => request("Basic cGF0X3g=")],
    ])("answers %s with 401 token_invalid", async (_what, req) => {
      const err = await failure(createAuthenticators(tc.ctx).agent(req()));
      expect([err.code, statusFor(err.code)]).toEqual(["token_invalid", 401]);
    });

    it("answers a real owner's identity token with 401 token_invalid", async () => {
      const owner = await tc.createOwner({ fund: false });
      const err = await failure(createAuthenticators(tc.ctx).agent(withToken(owner.identityToken)));
      expect(err.code).toBe("token_invalid");
    });

    it("refuses a revoked token", async () => {
      const owner = await tc.createOwner({ fund: false });
      const { token, caller } = await tc.createAgent(owner.userId);
      await revokeAgentToken(tc.db, { userId: owner.userId, id: caller.tokenId, now: new Date(tc.clock.now()) });
      const err = await failure(createAuthenticators(tc.ctx).agent(withToken(token)));
      expect(err.code).toBe("token_invalid");
      expect(err.message).not.toContain(token);
    });

    it("refuses a token from its expiry on, by the API clock", async () => {
      const owner = await tc.createOwner({ fund: false });
      const { token } = await tc.createAgent(owner.userId, { expiresAt: new Date(TEST_NOW + 60_000) });
      const auth = createAuthenticators(tc.ctx);
      tc.clock.advance(59_999);
      expect((await auth.agent(withToken(token))).userId).toBe(owner.userId);
      tc.clock.advance(1);
      expect((await failure(createAuthenticators(tc.ctx).agent(withToken(token)))).code).toBe("token_invalid");
    });

    it("leaves last_used_at alone when it refuses the token", async () => {
      const owner = await tc.createOwner({ fund: false });
      const { token, caller } = await tc.createAgent(owner.userId, { expiresAt: new Date(TEST_NOW + 1_000) });
      tc.clock.advance(1_000);
      await failure(createAuthenticators(tc.ctx).agent(withToken(token)));
      expect((await getAgentToken(tc.db, owner.userId, caller.tokenId))?.lastUsedAt).toBeNull();
    });
  });
});

describe("requireWallet", () => {
  const user: DashboardUser = { userId: "u1", privyUserId: "did:privy:u1", wallet: { address: "GABC", privyWalletId: "w1" } };

  it("returns the owner's wallet", () => {
    expect(requireWallet(user)).toEqual({ userId: "u1", address: "GABC", privyWalletId: "w1" });
  });

  it("answers an owner without a wallet with 409 wallet_missing", () => {
    let err: unknown;
    try {
      requireWallet({ ...user, wallet: null });
    } catch (e) {
      err = e;
    }
    expect(isPeraError(err) && [err.code, statusFor(err.code)]).toEqual(["wallet_missing", 409]);
  });
});
