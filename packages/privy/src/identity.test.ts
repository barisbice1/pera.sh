import { beforeAll, describe, expect, it, vi } from "vitest";
import { createTestIdentityIssuer, emailClaim, embeddedWalletClaim, type TestIdentityIssuer } from "../testing/identity-token";
import { createIdentityVerifier, MAX_IDENTITY_TOKEN_LENGTH, parseSpkiPublicKey } from "./identity";

const APP_ID = "cm-test-app";
const API_URL = "https://api.privy.test";
const JWKS_URL = `${API_URL}/v1/apps/${APP_ID}/jwks.json`;
const WALLET = { walletId: "wallet-id-1", address: "GCXKG6RN4ONIEPCMNFB732A436Z5PNDSRLGWK7GBLCMQLIFO4S7EYWVU" };

let issuer: TestIdentityIssuer;
let other: TestIdentityIssuer;

beforeAll(async () => {
  issuer = await createTestIdentityIssuer({ appId: APP_ID });
  // Same kid, different key: a forged token must fail on the signature, not on the kid.
  other = await createTestIdentityIssuer({ appId: APP_ID });
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function jwksFetch(responses: Array<() => Response | Promise<Response>>) {
  let i = 0;
  return vi.fn(async (input: string | URL | Request) => {
    expect(String(input)).toBe(JWKS_URL);
    const next = responses[Math.min(i++, responses.length - 1)];
    if (!next) throw new Error("no response configured");
    return next();
  });
}

describe("identity verifier with Privy's JWKS", () => {
  it("returns the user id and the wallet linked accounts the token carries", async () => {
    const fetch = jwksFetch([() => json(issuer.jwks)]);
    const verify = createIdentityVerifier({ appId: APP_ID, apiUrl: API_URL, fetch });
    const token = await issuer.issue({
      userId: "did:privy:user-1",
      linkedAccounts: [
        emailClaim("a@example.com"),
        embeddedWalletClaim(WALLET),
        { type: "wallet", wallet_client_type: "freighter", address: "GEXTERNAL", chain_type: "stellar", lv: 1 },
        { type: "smart_wallet", address: "0xsmart", smart_wallet_type: "kernel", lv: 1 },
        { type: "passkey", credential_id: "cred", lv: 1 },
      ],
    });

    await expect(verify(token)).resolves.toEqual({
      userId: "did:privy:user-1",
      linkedAccounts: [
        { type: "email" },
        { type: "wallet", address: WALLET.address, chainType: "stellar", walletId: WALLET.walletId },
        // External wallets have no Privy wallet id: they can never be proven as a pera-signable wallet.
        { type: "wallet", address: "GEXTERNAL", chainType: "stellar" },
        { type: "smart_wallet", address: "0xsmart" },
        { type: "passkey" },
      ],
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("caches the JWKS and fetches once for concurrent cold verifications", async () => {
    const fetch = jwksFetch([() => json(issuer.jwks)]);
    const verify = createIdentityVerifier({ appId: APP_ID, apiUrl: API_URL, fetch });
    const tokens = await Promise.all([1, 2, 3].map((n) => issuer.issue({ userId: `did:privy:u${n}` })));
    const results = await Promise.all(tokens.map((t) => verify(t)));
    expect(results.map((r) => r.userId)).toEqual(["did:privy:u1", "did:privy:u2", "did:privy:u3"]);
    await verify(tokens[0] ?? "");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["expired", { expiresInSec: -60 }, "expired"],
    ["for another app", { audience: "another-app" }, "invalid"],
    ["from another issuer", { issuer: "evil.example" }, "invalid"],
  ])("rejects a token %s as invalid_identity_token", async (_name, input, reason) => {
    const verify = createIdentityVerifier({ appId: APP_ID, apiUrl: API_URL, fetch: jwksFetch([() => json(issuer.jwks)]) });
    const token = await issuer.issue({ userId: "did:privy:u", ...input });
    await expect(verify(token)).rejects.toMatchObject({ code: "invalid_identity_token", details: { op: "identity.verify", reason } });
  });

  it("rejects tampered, forged, unsigned and access-token-shaped tokens", async () => {
    const verify = createIdentityVerifier({ appId: APP_ID, apiUrl: API_URL, fetch: jwksFetch([() => json(issuer.jwks)]) });
    const good = await issuer.issue({ userId: "did:privy:victim", linkedAccounts: [embeddedWalletClaim(WALLET)] });
    const [h, , s] = good.split(".");
    const forgedPayload = Buffer.from(JSON.stringify({ sub: "did:privy:attacker", iss: "privy.io", aud: APP_ID, exp: 9e9, linked_accounts: "[]" })).toString("base64url");
    const unsignedHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");

    const bad = [
      `${h}.${forgedPayload}.${s}`,
      await other.issue({ userId: "did:privy:victim", linkedAccounts: [embeddedWalletClaim(WALLET)] }),
      `${unsignedHeader}.${forgedPayload}.`,
      // An access token has a session id and no linked_accounts claim; the identity verifier must refuse it.
      await issuer.issue({ userId: "did:privy:victim", linkedAccounts: null, extraClaims: { sid: "session-1" } }),
      "not-a-jwt",
      "",
      "a".repeat(MAX_IDENTITY_TOKEN_LENGTH + 1),
    ];
    for (const token of bad) {
      await expect(verify(token)).rejects.toMatchObject({ code: "invalid_identity_token" });
    }
  });

  it("does not leak the token into the error", async () => {
    const verify = createIdentityVerifier({ appId: APP_ID, apiUrl: API_URL, fetch: jwksFetch([() => json(issuer.jwks)]) });
    const token = await issuer.issue({ userId: "did:privy:u", audience: "nope" });
    const err = await verify(token).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect(JSON.stringify(err)).not.toContain(token);
    expect(err?.message).not.toContain(token);
  });

  it("treats an unknown kid as a bad token and does not refetch the JWKS for every such token", async () => {
    let t = 1_000_000;
    const fetch = jwksFetch([() => json(issuer.jwks)]);
    const verify = createIdentityVerifier({ appId: APP_ID, apiUrl: API_URL, fetch, now: () => t, cooldownMs: 30_000 });
    await verify(await issuer.issue({ userId: "did:privy:u" }));
    const stranger = await issuer.issue({ userId: "did:privy:u", kid: "rotated-key" });
    await expect(verify(stranger)).rejects.toMatchObject({ code: "invalid_identity_token", details: { reason: "unknown_key" } });
    await expect(verify(stranger)).rejects.toMatchObject({ code: "invalid_identity_token" });
    expect(fetch).toHaveBeenCalledTimes(1);
    t += 31_000;
    await expect(verify(stranger)).rejects.toMatchObject({ details: { reason: "unknown_key" } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reports JWKS outages as privy_unavailable, not as a bad token", async () => {
    const token = await issuer.issue({ userId: "did:privy:u" });
    const down = createIdentityVerifier({ appId: APP_ID, apiUrl: API_URL, fetch: jwksFetch([() => json({ error: "down" }, 503)]) });
    await expect(down(token)).rejects.toMatchObject({ code: "privy_unavailable", details: { op: "identity.jwks", status: 503 } });

    const offline = createIdentityVerifier({
      appId: APP_ID,
      apiUrl: API_URL,
      fetch: jwksFetch([
        () => {
          throw new TypeError("fetch failed");
        },
      ]),
    });
    await expect(offline(token)).rejects.toMatchObject({ code: "privy_unavailable", details: { reason: "network" } });

    const empty = createIdentityVerifier({ appId: APP_ID, apiUrl: API_URL, fetch: jwksFetch([() => json({ keys: [] })]) });
    await expect(empty(token)).rejects.toMatchObject({ code: "privy_unavailable", details: { reason: "no_keys" } });

    const wrongApp = createIdentityVerifier({ appId: APP_ID, apiUrl: API_URL, fetch: jwksFetch([() => json({ error: "not found" }, 404)]) });
    await expect(wrongApp(token)).rejects.toMatchObject({ code: "privy_invalid_request", details: { status: 404 } });
  });

  it("keeps serving cached keys when a refresh fails, and backs off after a failed fetch", async () => {
    let t = 0;
    const fetch = jwksFetch([() => json(issuer.jwks), () => json({}, 502), () => json(issuer.jwks)]);
    const verify = createIdentityVerifier({ appId: APP_ID, apiUrl: API_URL, fetch, now: () => t, cacheMs: 60_000, cooldownMs: 10_000 });
    const token = await issuer.issue({ userId: "did:privy:u" });
    await verify(token);
    t = 61_000;
    await expect(verify(token)).resolves.toMatchObject({ userId: "did:privy:u" });
    expect(fetch).toHaveBeenCalledTimes(2);
    t = 65_000;
    await verify(token);
    expect(fetch).toHaveBeenCalledTimes(2);
    t = 72_000;
    await verify(token);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("fails fast during the cooldown after a failed cold fetch", async () => {
    let t = 0;
    const fetch = jwksFetch([() => json({}, 500), () => json(issuer.jwks)]);
    const verify = createIdentityVerifier({ appId: APP_ID, apiUrl: API_URL, fetch, now: () => t, cooldownMs: 10_000 });
    const token = await issuer.issue({ userId: "did:privy:u" });
    await expect(verify(token)).rejects.toMatchObject({ code: "privy_unavailable" });
    await expect(verify(token)).rejects.toMatchObject({ code: "privy_unavailable", details: { reason: "cooldown" } });
    expect(fetch).toHaveBeenCalledTimes(1);
    t = 10_001;
    await expect(verify(token)).resolves.toMatchObject({ userId: "did:privy:u" });
  });
});

describe("identity verifier with a configured verification key", () => {
  it("verifies offline with the PEM from the dashboard, also when the env holds literal \\n", async () => {
    const fetch = vi.fn();
    const token = await issuer.issue({ userId: "did:privy:u", linkedAccounts: [embeddedWalletClaim(WALLET)] });
    for (const key of [issuer.publicKeyPem, issuer.publicKeyPem.replace(/\n/g, "\\n")]) {
      const verify = createIdentityVerifier({ appId: APP_ID, apiUrl: API_URL, jwtVerificationKey: key, fetch });
      await expect(verify(token)).resolves.toMatchObject({ userId: "did:privy:u", linkedAccounts: [{ walletId: WALLET.walletId }] });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects tokens signed by another key", async () => {
    const verify = createIdentityVerifier({ appId: APP_ID, apiUrl: API_URL, jwtVerificationKey: issuer.publicKeyPem });
    await expect(verify(await other.issue({ userId: "did:privy:u" }))).rejects.toMatchObject({ code: "invalid_identity_token" });
  });

  it("refuses a malformed key at start-up and a non-P-256 key as invalid_env", async () => {
    expect(() => parseSpkiPublicKey("not a key")).toThrow(expect.objectContaining({ code: "invalid_env" }));
    expect(() => createIdentityVerifier({ appId: APP_ID, apiUrl: API_URL, jwtVerificationKey: "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----" })).toThrow(
      expect.objectContaining({ code: "invalid_env", details: { variable: "PRIVY_JWT_VERIFICATION_KEY" } }),
    );
    // A well-formed SPKI on the wrong curve passes the shape check and fails on first use.
    const p384 = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, true, ["sign", "verify"]);
    const p384Spki = Buffer.from(await crypto.subtle.exportKey("spki", p384.publicKey)).toString("base64");
    const verify = createIdentityVerifier({ appId: APP_ID, apiUrl: API_URL, jwtVerificationKey: p384Spki });
    await expect(verify(await issuer.issue({ userId: "did:privy:u" }))).rejects.toMatchObject({ code: "invalid_env" });
  });
});
