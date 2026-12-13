import { APIConnectionError, APIError, generateP256KeyPair, type KeyQuorum, type Wallet } from "@privy-io/node";
import { Keypair } from "@stellar/stellar-sdk";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createPrivyGateway, normalizeAuthorizationKey, type PrivyClientLike, type PrivyGatewayConfig, type PrivyGatewayOptions } from "./gateway";
import { idempotencyKeyFor, requestExpiry } from "./idempotency";

// pino writes straight to fd 1, so capture what the gateway hands its logger instead.
const logged = vi.hoisted(() => [] as unknown[][]);
vi.mock("@pera/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@pera/core")>();
  const sink = (...args: unknown[]) => void logged.push(args);
  return { ...actual, childLogger: () => ({ warn: sink, debug: sink, info: sink, error: sink }) };
});

const SIGNER = "kq-pera-signer";
const NOW = 1_765_000_000_000;
const HASH = "11".repeat(32);

let key: string;
const owner = Keypair.random();

beforeAll(async () => {
  key = (await generateP256KeyPair()).privateKey;
});

const walletFixture = (over: Partial<Wallet> = {}): Wallet => ({
  id: "wallet1",
  address: owner.publicKey(),
  chain_type: "stellar",
  created_at: NOW,
  exported_at: null,
  imported_at: null,
  owner_id: "kq-owner-1",
  policy_ids: [],
  additional_signers: [{ signer_id: SIGNER, override_policy_ids: [] }],
  ...over,
});

const quorum = (over: Partial<KeyQuorum> = {}): KeyQuorum => ({
  id: "kq-owner-1",
  authorization_keys: [],
  authorization_threshold: null,
  display_name: null,
  user_ids: ["did:privy:owner"],
  ...over,
});

const apiError = (status: number, body?: object) => APIError.generate(status, body, undefined, new Headers({ "x-request-id": `req-${status}` }));

interface StubState {
  wallets: Map<string, Wallet | (() => Wallet)>;
  quorums?: Map<string, KeyQuorum | (() => KeyQuorum)>;
  sign?: (walletId: string, hashHex: string) => { encoding: "hex"; signature: string };
}

function stub(state: StubState) {
  const calls = { list: [] as unknown[], get: [] as string[], rawSign: [] as Array<{ walletId: string; input: unknown }>, keyQuorums: [] as string[] };
  const read = <T>(v: T | (() => T) | undefined, status = 404): T => {
    if (v === undefined) throw apiError(status, { error: "not found" });
    return typeof v === "function" ? (v as () => T)() : v;
  };
  const client: PrivyClientLike = {
    wallets: () => ({
      list(query) {
        calls.list.push(query);
        const all = [...state.wallets.values()].map((w) => read(w));
        return (async function* () {
          yield* all;
        })();
      },
      async get(walletId) {
        calls.get.push(walletId);
        return read(state.wallets.get(walletId));
      },
      async rawSign(walletId, input) {
        calls.rawSign.push({ walletId, input });
        const hash = (input.params as { hash: string }).hash.slice(2);
        if (state.sign) return state.sign(walletId, hash);
        return { encoding: "hex", signature: `0x${Buffer.from(owner.sign(Buffer.from(hash, "hex"))).toString("hex").toUpperCase()}` };
      },
    }),
    keyQuorums: () => ({
      async get(id) {
        calls.keyQuorums.push(id);
        return read(state.quorums?.get(id));
      },
    }),
  };
  return { client, calls };
}

const config = (over: Partial<PrivyGatewayConfig> = {}): PrivyGatewayConfig => ({
  appId: "app-1",
  appSecret: "app-secret-1",
  authorizationKey: key,
  signerId: SIGNER,
  ...over,
});

const gatewayWith = (state: StubState, options: Omit<PrivyGatewayOptions, "client"> = {}) => {
  const s = stub(state);
  return { ...s, gateway: createPrivyGateway(config(), { client: s.client, now: () => NOW, ...options }) };
};

const signReq = (over: Partial<{ hashHex: string; idempotencyKey: string; requestExpiryMs: number }> = {}) => ({
  hashHex: HASH,
  idempotencyKey: idempotencyKeyFor("op-1", HASH),
  requestExpiryMs: requestExpiry(NOW),
  ...over,
});

describe("configuration", () => {
  it("requires every setting and names the variable, never the value", () => {
    expect(() => createPrivyGateway(config({ appId: " " }))).toThrow(expect.objectContaining({ code: "invalid_env", details: { variable: "PRIVY_APP_ID" } }));
    expect(() => createPrivyGateway(config({ signerId: "" }))).toThrow(expect.objectContaining({ details: { variable: "PRIVY_SIGNER_ID" } }));
    const bad = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgnotarealkeyatall";
    let err: unknown;
    try {
      createPrivyGateway(config({ authorizationKey: bad }));
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ code: "invalid_env", details: { variable: "PRIVY_AUTHORIZATION_KEY" } });
    expect(JSON.stringify(err) + String(err)).not.toContain(bad);
  });

  it("accepts the key as the dashboard or a PEM file gives it", () => {
    const pem = `-----BEGIN PRIVATE KEY-----\n${key.match(/.{1,64}/g)?.join("\n")}\n-----END PRIVATE KEY-----`;
    expect(normalizeAuthorizationKey(`wallet-auth:${key}`)).toBe(key);
    expect(normalizeAuthorizationKey(pem)).toBe(key);
    expect(normalizeAuthorizationKey(pem.replace(/\n/g, "\\n"))).toBe(key);
    expect(normalizeAuthorizationKey(`  ${key}\n`)).toBe(key);
  });

  it("keeps the key out of the gateway object", () => {
    const { gateway } = gatewayWith({ wallets: new Map() });
    expect(JSON.stringify(gateway)).not.toContain(key);
    expect(Object.values(gateway).some((v) => typeof v === "string" && v.includes(key))).toBe(false);
    expect(gateway.signerId).toBe(SIGNER);
  });
});

describe("wallet reads", () => {
  it("maps a wallet and confirms the owner through its single-user key quorum", async () => {
    const { gateway, calls } = gatewayWith({
      wallets: new Map([["wallet1", walletFixture({ additional_signers: [{ signer_id: SIGNER, override_policy_ids: ["pol-1"] }, { signer_id: "other" }] })]]),
      quorums: new Map([["kq-owner-1", quorum()]]),
    });
    await expect(gateway.getWallet("wallet1")).resolves.toEqual({
      id: "wallet1",
      address: owner.publicKey(),
      chainType: "stellar",
      ownerUserId: "did:privy:owner",
      additionalSigners: [
        { signerId: SIGNER, overridePolicyIds: ["pol-1"] },
        { signerId: "other", overridePolicyIds: [] },
      ],
    });
    expect(calls.keyQuorums).toEqual(["kq-owner-1"]);
  });

  it.each([
    ["has two users", quorum({ user_ids: ["did:privy:a", "did:privy:b"] })],
    ["also holds a key", quorum({ authorization_keys: [{ public_key: "pk", display_name: null }] })],
    ["nests another quorum", quorum({ key_quorum_ids: ["kq-x"] })],
    ["has no user", quorum({ user_ids: null })],
  ])("leaves the owner unconfirmed when the owner quorum %s", async (_name, kq) => {
    const { gateway } = gatewayWith({ wallets: new Map([["wallet1", walletFixture()]]), quorums: new Map([["kq-owner-1", kq]]) });
    const wallet = await gateway.getWallet("wallet1");
    expect(wallet.ownerUserId).toBeUndefined();
    expect("ownerUserId" in wallet).toBe(false);
  });

  it("treats an unreadable owner quorum as unconfirmed but an outage as an outage", async () => {
    const forbidden = gatewayWith({
      wallets: new Map([["wallet1", walletFixture()]]),
      quorums: new Map([
        [
          "kq-owner-1",
          () => {
            throw apiError(403, { error: "forbidden" });
          },
        ],
      ]),
    });
    await expect(forbidden.gateway.getWallet("wallet1")).resolves.not.toHaveProperty("ownerUserId");
    const missing = gatewayWith({ wallets: new Map([["wallet1", walletFixture()]]) });
    await expect(missing.gateway.getWallet("wallet1")).resolves.not.toHaveProperty("ownerUserId");
    const down = gatewayWith({
      wallets: new Map([["wallet1", walletFixture()]]),
      quorums: new Map([
        [
          "kq-owner-1",
          () => {
            throw apiError(503);
          },
        ],
      ]),
    });
    await expect(down.gateway.getWallet("wallet1")).rejects.toMatchObject({ code: "privy_unavailable", details: { op: "key_quorums.get", status: 503 } });
  });

  it("skips the quorum lookup for an ownerless wallet", async () => {
    const { gateway, calls } = gatewayWith({ wallets: new Map([["wallet1", walletFixture({ owner_id: null })]]) });
    await expect(gateway.getWallet("wallet1")).resolves.not.toHaveProperty("ownerUserId");
    expect(calls.keyQuorums).toEqual([]);
  });

  it("lists a user's wallets with the chain filter and one quorum lookup per owner", async () => {
    const { gateway, calls } = gatewayWith({
      wallets: new Map([
        ["wallet1", walletFixture()],
        ["wallet2", walletFixture({ id: "wallet2", additional_signers: [] })],
      ]),
      quorums: new Map([["kq-owner-1", quorum()]]),
    });
    const wallets = await gateway.listWallets("did:privy:owner", { chainType: "stellar" });
    expect(wallets.map((w) => [w.id, w.ownerUserId, w.additionalSigners.length])).toEqual([
      ["wallet1", "did:privy:owner", 1],
      ["wallet2", "did:privy:owner", 0],
    ]);
    expect(calls.list).toEqual([{ user_id: "did:privy:owner", chain_type: "stellar" }]);
    expect(calls.keyQuorums).toEqual(["kq-owner-1"]);
    await gateway.listWallets("did:privy:owner");
    expect(calls.list[1]).toEqual({ user_id: "did:privy:owner" });
  });

  it("answers hasSigner from a wallet read only", async () => {
    const { gateway, calls } = gatewayWith({ wallets: new Map([["wallet1", walletFixture()]]) });
    await expect(gateway.hasSigner("wallet1", SIGNER)).resolves.toBe(true);
    await expect(gateway.hasSigner("wallet1", "kq-someone-else")).resolves.toBe(false);
    expect(calls.rawSign).toEqual([]);
    expect(calls.keyQuorums).toEqual([]);
  });

  it("classifies read failures", async () => {
    const { gateway } = gatewayWith({
      wallets: new Map([
        [
          "down",
          () => {
            throw new APIConnectionError({ message: "fetch failed" });
          },
        ],
      ]),
    });
    await expect(gateway.getWallet("nope")).rejects.toMatchObject({ code: "privy_invalid_request", details: { op: "wallets.get", status: 404, walletId: "nope", requestId: "req-404" } });
    await expect(gateway.hasSigner("down", SIGNER)).rejects.toMatchObject({ code: "privy_unavailable", details: { reason: "network" } });
    await expect(gateway.getWallet("../users")).rejects.toMatchObject({ code: "privy_invalid_request", details: { field: "walletId" } });
  });
});

describe("rawSign", () => {
  it("re-reads the wallet, signs with pera's key and returns the verified 64-byte signature", async () => {
    const { gateway, calls } = gatewayWith({ wallets: new Map([["wallet1", walletFixture()]]) });
    const req = signReq({ hashHex: `0x${HASH.toUpperCase()}` });
    const { signatureHex } = await gateway.rawSign("wallet1", req);

    expect(signatureHex).toMatch(/^[0-9a-f]{128}$/);
    expect(owner.verify(Buffer.from(HASH, "hex"), Buffer.from(signatureHex, "hex"))).toBe(true);
    expect(calls.get).toEqual(["wallet1"]);
    expect(calls.rawSign).toEqual([
      {
        walletId: "wallet1",
        input: {
          params: { hash: `0x${HASH}` },
          authorization_context: { authorization_private_keys: [key] },
          idempotency_key: req.idempotencyKey,
          request_expiry: req.requestExpiryMs,
        },
      },
    ]);
    expect(gateway.rawSignCount).toBe(1);
  });

  it("stops at the pre-flight when pera's signer is gone, without calling raw_sign", async () => {
    const { gateway, calls } = gatewayWith({ wallets: new Map([["wallet1", walletFixture({ additional_signers: [] })]]) });
    await expect(gateway.rawSign("wallet1", signReq())).rejects.toMatchObject({
      code: "signer_missing",
      details: { op: "wallets.raw_sign", walletId: "wallet1", reason: "signer_not_listed" },
    });
    expect(calls.rawSign).toEqual([]);
    expect(gateway.rawSignCount).toBe(0);
  });

  it("refuses to sign with a wallet on another chain", async () => {
    const { gateway, calls } = gatewayWith({ wallets: new Map([["wallet1", walletFixture({ chain_type: "ethereum" })]]) });
    await expect(gateway.rawSign("wallet1", signReq())).rejects.toMatchObject({ code: "privy_invalid_request", details: { reason: "not_stellar" } });
    expect(calls.rawSign).toEqual([]);
  });

  it("refuses to sign with an ownerless wallet even when pera's signer is listed", async () => {
    const { gateway, calls } = gatewayWith({ wallets: new Map([["wallet1", walletFixture({ owner_id: null })]]) });
    await expect(gateway.rawSign("wallet1", signReq())).rejects.toMatchObject({ code: "privy_invalid_request", details: { reason: "no_owner" } });
    expect(calls.rawSign).toEqual([]);
    expect(gateway.rawSignCount).toBe(0);
  });

  it("maps Privy refusing the key to signer_missing (removed between pre-flight and sign)", async () => {
    const { gateway } = gatewayWith({
      wallets: new Map([["wallet1", walletFixture()]]),
      sign: () => {
        throw apiError(401, { error: "No valid authorization signatures", code: "zero_correct_authorization_signatures" });
      },
    });
    await expect(gateway.rawSign("wallet1", signReq())).rejects.toMatchObject({
      code: "signer_missing",
      details: { op: "wallets.raw_sign", status: 401, privyCode: "zero_correct_authorization_signatures", requestId: "req-401", walletId: "wallet1" },
    });
    expect(gateway.rawSignCount).toBe(1);
  });

  it("maps 5xx to privy_unavailable so the caller can retry with the same idempotency key", async () => {
    const { gateway } = gatewayWith({
      wallets: new Map([["wallet1", walletFixture()]]),
      sign: () => {
        throw apiError(502);
      },
    });
    await expect(gateway.rawSign("wallet1", signReq())).rejects.toMatchObject({ code: "privy_unavailable", details: { status: 502 } });
  });

  it("rejects a signature that is malformed or does not verify against the wallet address", async () => {
    const stranger = Keypair.random();
    const forged = gatewayWith({
      wallets: new Map([["wallet1", walletFixture()]]),
      sign: (_w, hash) => ({ encoding: "hex", signature: `0x${Buffer.from(stranger.sign(Buffer.from(hash, "hex"))).toString("hex")}` }),
    });
    await expect(forged.gateway.rawSign("wallet1", signReq())).rejects.toMatchObject({ code: "privy_unexpected_response", details: { reason: "bad_signature" } });
    const short = gatewayWith({ wallets: new Map([["wallet1", walletFixture()]]), sign: () => ({ encoding: "hex", signature: "0xdeadbeef" }) });
    await expect(short.gateway.rawSign("wallet1", signReq())).rejects.toMatchObject({ code: "privy_unexpected_response" });
  });

  it("can skip the pre-flight to observe Privy's own enforcement (Day-1 gate)", async () => {
    const { gateway, calls } = gatewayWith(
      {
        wallets: new Map([["wallet1", walletFixture({ additional_signers: [] })]]),
        sign: () => {
          throw apiError(401, { code: "zero_correct_authorization_signatures" });
        },
      },
      { preflightSignerCheck: false },
    );
    await expect(gateway.rawSign("wallet1", signReq())).rejects.toMatchObject({ code: "signer_missing", details: { status: 401 } });
    expect(calls.get).toEqual([]);
    expect(calls.rawSign).toHaveLength(1);
  });

  it("validates input before touching Privy", async () => {
    const { gateway, calls } = gatewayWith({ wallets: new Map([["wallet1", walletFixture()]]) });
    const bad = [
      signReq({ hashHex: "abc" }),
      signReq({ requestExpiryMs: NOW - 1 }),
      signReq({ requestExpiryMs: Math.floor(NOW / 1000) + 30 }),
      signReq({ idempotencyKey: "" }),
    ];
    for (const req of bad) await expect(gateway.rawSign("wallet1", req)).rejects.toMatchObject({ code: "privy_invalid_request" });
    await expect(gateway.rawSign("wallet/1", signReq())).rejects.toMatchObject({ code: "privy_invalid_request" });
    expect(calls.get).toEqual([]);
    expect(calls.rawSign).toEqual([]);
    expect(gateway.rawSignCount).toBe(0);
  });

  it("logs failures with op, code and details only, never the key", async () => {
    logged.length = 0;
    const { gateway } = gatewayWith({
      wallets: new Map([["wallet1", walletFixture()]]),
      sign: () => {
        throw apiError(401, { code: "zero_correct_authorization_signatures" });
      },
    });
    await gateway.rawSign("wallet1", signReq()).catch(() => undefined);
    expect(logged).toEqual([
      [
        {
          op: "wallets.raw_sign",
          code: "signer_missing",
          details: { op: "wallets.raw_sign", walletId: "wallet1", status: 401, privyCode: "zero_correct_authorization_signatures", requestId: "req-401" },
        },
        "privy call failed",
      ],
    ]);
    expect(JSON.stringify(logged)).not.toContain(key);
  });
});
