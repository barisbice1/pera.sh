// The real PrivyClient over a fake fetch: pins the HTTP shape of every call pera makes, including the
// authorization signature, so an SDK upgrade that changes the wire format fails here, offline.
import { createVerify } from "node:crypto";
import { formatRequestForAuthorizationSignature, generateP256KeyPair, type P256KeyPair } from "@privy-io/node";
import { Keypair } from "@stellar/stellar-sdk";
import { beforeAll, describe, expect, it } from "vitest";
import { createTestIdentityIssuer, embeddedWalletClaim } from "../testing/identity-token";
import { createPrivyGateway } from "./gateway";
import { idempotencyKeyFor, requestExpiry } from "./idempotency";

const APP_ID = "app-wire";
const APP_SECRET = "secret-wire";
const API = "https://api.privy.test";
const SIGNER = "kq-pera";
const HASH = "ab".repeat(32);

let pair: P256KeyPair;
const owner = Keypair.random();

beforeAll(async () => {
  pair = await generateP256KeyPair();
});

interface Seen {
  method: string;
  url: string;
  headers: Headers;
  body: string | undefined;
}

type Route = (req: Seen) => Response | Promise<Response>;

function fakeFetch(routes: Record<string, Route>) {
  const seen: Seen[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const req: Seen = { method: init?.method ?? "GET", url, headers: new Headers(init?.headers), body: typeof init?.body === "string" ? init.body : undefined };
    seen.push(req);
    const route = routes[`${req.method} ${new URL(url).pathname}`];
    if (!route) return json({ error: "no route" }, 404);
    return route(req);
  };
  return { fetch: fetch as typeof globalThis.fetch, seen };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const walletJson = (signers: string[]) => ({
  id: "w1",
  address: owner.publicKey(),
  chain_type: "stellar",
  created_at: 1,
  exported_at: null,
  imported_at: null,
  owner_id: "kq-owner",
  policy_ids: [],
  additional_signers: signers.map((signer_id) => ({ signer_id, override_policy_ids: [] })),
});

const signature = (hashHex: string) => `0x${Buffer.from(owner.sign(Buffer.from(hashHex, "hex"))).toString("hex")}`;

function gatewayOver(routes: Record<string, Route>, now = Date.now()) {
  const f = fakeFetch(routes);
  const gateway = createPrivyGateway(
    { appId: APP_ID, appSecret: APP_SECRET, authorizationKey: pair.privateKey, signerId: SIGNER, apiUrl: API },
    { fetch: f.fetch, maxRetries: 0, now: () => now },
  );
  return { gateway, seen: f.seen };
}

const spkiPem = (b64: string) => `-----BEGIN PUBLIC KEY-----\n${b64.match(/.{1,64}/g)?.join("\n")}\n-----END PUBLIC KEY-----\n`;

describe("raw_sign on the wire", () => {
  it("sends app auth, the hash-only body, idempotency and expiry headers, and a valid authorization signature", async () => {
    const { gateway, seen } = gatewayOver({
      "GET /v1/wallets/w1": () => json(walletJson([SIGNER])),
      "POST /v1/wallets/w1/raw_sign": (req) => {
        const body = JSON.parse(req.body ?? "{}") as { params: { hash: string } };
        return json({ method: "raw_sign", data: { encoding: "hex", signature: signature(body.params.hash.slice(2)) } });
      },
    });
    const now = Date.now();
    const req = { hashHex: HASH, idempotencyKey: idempotencyKeyFor("op-wire", HASH), requestExpiryMs: requestExpiry(now) };
    const { signatureHex } = await gateway.rawSign("w1", req);
    expect(owner.verify(Buffer.from(HASH, "hex"), Buffer.from(signatureHex, "hex"))).toBe(true);

    const [get, post] = seen;
    const basic = `Basic ${Buffer.from(`${APP_ID}:${APP_SECRET}`).toString("base64")}`;
    expect(get).toMatchObject({ method: "GET", url: `${API}/v1/wallets/w1` });
    expect(get?.headers.get("authorization")).toBe(basic);
    expect(get?.headers.get("privy-app-id")).toBe(APP_ID);
    expect(get?.headers.get("privy-authorization-signature")).toBeNull();

    expect(post).toMatchObject({ method: "POST", url: `${API}/v1/wallets/w1/raw_sign` });
    expect(post?.headers.get("authorization")).toBe(basic);
    expect(post?.headers.get("privy-app-id")).toBe(APP_ID);
    expect(post?.headers.get("privy-idempotency-key")).toBe(req.idempotencyKey);
    expect(post?.headers.get("privy-request-expiry")).toBe(String(req.requestExpiryMs));
    // Only the hash travels in the body: no key, no authorization context, no idempotency key.
    expect(JSON.parse(post?.body ?? "")).toEqual({ params: { hash: `0x${HASH}` } });
    expect(post?.body).not.toContain(pair.privateKey);
    expect([...(post?.headers.values() ?? [])].join("|")).not.toContain(pair.privateKey);

    const sig = post?.headers.get("privy-authorization-signature") ?? "";
    expect(sig).not.toContain(",");
    const payload = formatRequestForAuthorizationSignature({
      version: 1,
      method: "POST",
      url: `${API}/v1/wallets/w1/raw_sign`,
      body: { params: { hash: `0x${HASH}` } },
      headers: { "privy-app-id": APP_ID, "privy-idempotency-key": req.idempotencyKey, "privy-request-expiry": String(req.requestExpiryMs) },
    });
    const verifier = createVerify("SHA256");
    verifier.update(payload);
    expect(verifier.verify({ key: spkiPem(pair.publicKey), dsaEncoding: "der" }, Buffer.from(sig, "base64"))).toBe(true);
  });

  it.each([
    [401, { error: "Invalid authorization signatures", code: "zero_correct_authorization_signatures" }, "signer_missing"],
    [400, { error: "Missing privy-authorization-signature", code: "missing_or_empty_authorization_header" }, "signer_missing"],
    [400, { error: "Invalid use of idempotency key" }, "privy_invalid_request"],
    [403, { error: "Forbidden" }, "privy_invalid_request"],
    [500, { error: "internal" }, "privy_unavailable"],
    [503, { error: "unavailable" }, "privy_unavailable"],
    [429, { error: "slow down" }, "privy_unavailable"],
  ])("maps a raw_sign %i through the real SDK to %s", async (status, body, code) => {
    const { gateway } = gatewayOver({
      "GET /v1/wallets/w1": () => json(walletJson([SIGNER])),
      "POST /v1/wallets/w1/raw_sign": () => json(body, status, { "x-request-id": "req-wire" }),
    });
    const err = await gateway.rawSign("w1", { hashHex: HASH, idempotencyKey: "k-1", requestExpiryMs: requestExpiry() }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code, details: { op: "wallets.raw_sign", status, requestId: "req-wire" } });
  });

  it("maps a connection failure to privy_unavailable", async () => {
    const { gateway } = gatewayOver({
      "GET /v1/wallets/w1": () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(gateway.hasSigner("w1", SIGNER)).rejects.toMatchObject({ code: "privy_unavailable", details: { op: "wallets.get" } });
  });
});

describe("reads on the wire", () => {
  it("lists a user's Stellar wallets with the documented query and follows the cursor", async () => {
    const { gateway, seen } = gatewayOver({
      "GET /v1/wallets": (req) => {
        const cursor = new URL(req.url).searchParams.get("cursor");
        return cursor === "page-2"
          ? json({ data: [{ ...walletJson([]), id: "w2" }], next_cursor: null })
          : json({ data: [walletJson([SIGNER])], next_cursor: "page-2" });
      },
    });
    const wallets = await gateway.listWallets("did:privy:u1", { chainType: "stellar" });
    expect(wallets.map((w) => [w.id, w.additionalSigners.map((s) => s.signerId)])).toEqual([
      ["w1", [SIGNER]],
      ["w2", []],
    ]);
    const first = new URL(seen[0]?.url ?? "");
    expect(first.searchParams.get("user_id")).toBe("did:privy:u1");
    expect(first.searchParams.get("chain_type")).toBe("stellar");
    expect(new URL(seen[1]?.url ?? "").searchParams.get("cursor")).toBe("page-2");
  });

  it("verifies identity tokens against the app's JWKS endpoint", async () => {
    const issuer = await createTestIdentityIssuer({ appId: APP_ID });
    const { gateway, seen } = gatewayOver({ [`GET /v1/apps/${APP_ID}/jwks.json`]: () => json(issuer.jwks) });
    const token = await issuer.issue({ userId: "did:privy:u1", linkedAccounts: [embeddedWalletClaim({ walletId: "w1", address: owner.publicKey() })] });
    await expect(gateway.verifyIdentityToken(token)).resolves.toEqual({
      userId: "did:privy:u1",
      linkedAccounts: [{ type: "wallet", address: owner.publicKey(), chainType: "stellar", walletId: "w1" }],
    });
    expect(seen.map((s) => s.url)).toEqual([`${API}/v1/apps/${APP_ID}/jwks.json`]);
    // The JWKS is public: no app secret goes with it.
    expect(seen[0]?.headers.get("authorization")).toBeNull();
  });
});
