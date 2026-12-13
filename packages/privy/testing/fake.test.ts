import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { idempotencyKeyFor, requestExpiry } from "../src/idempotency";
import { FAKE_SIGNER_ID, FakePrivyGateway } from "./fake";

const NOW = 1_765_000_000_000;
const HASH = "42".repeat(32);
const req = (hashHex = HASH, op = "op-1") => ({ hashHex, idempotencyKey: idempotencyKeyFor(op, hashHex), requestExpiryMs: requestExpiry(NOW) });

function setup(opts: { preflightSignerCheck?: boolean } = {}) {
  const privy = new FakePrivyGateway({ now: () => NOW, ...opts });
  const userId = privy.addUser("did:privy:alice");
  const wallet = privy.createWallet(userId);
  return { privy, userId, wallet };
}

describe("FakePrivyGateway identity", () => {
  it("verifies issued tokens into the user and the embedded wallet linked account", async () => {
    const { privy, userId, wallet } = setup();
    const token = privy.issueIdentityToken(userId);
    await expect(privy.verifyIdentityToken(token)).resolves.toEqual({
      userId,
      linkedAccounts: [{ type: "email" }, { type: "wallet", address: wallet.address, chainType: "stellar", walletId: wallet.id }],
    });
    privy.revokeIdentityToken(token);
    await expect(privy.verifyIdentityToken(token)).rejects.toMatchObject({ code: "invalid_identity_token" });
    await expect(privy.verifyIdentityToken("forged")).rejects.toMatchObject({ code: "invalid_identity_token", details: { op: "identity.verify" } });
  });
});

describe("FakePrivyGateway wallets and signers", () => {
  it("lists only the user's wallets, filtered by chain", async () => {
    const { privy, userId, wallet } = setup();
    const evm = privy.createWallet(userId, { chainType: "ethereum" });
    const bob = privy.addUser("did:privy:bob");
    privy.createWallet(bob);
    expect((await privy.listWallets(userId)).map((w) => w.id)).toEqual([wallet.id, evm.id]);
    expect((await privy.listWallets(userId, { chainType: "stellar" })).map((w) => w.id)).toEqual([wallet.id]);
  });

  it("reflects addSigner and removeSigners like the owner's dashboard calls", async () => {
    const { privy, wallet, userId } = setup();
    expect(await privy.hasSigner(wallet.id, FAKE_SIGNER_ID)).toBe(false);
    privy.addSigner(wallet.id);
    privy.addSigner(wallet.id, "kq-other", ["pol-1"]);
    await expect(privy.getWallet(wallet.id)).resolves.toEqual({
      id: wallet.id,
      address: wallet.address,
      chainType: "stellar",
      ownerUserId: userId,
      additionalSigners: [
        { signerId: FAKE_SIGNER_ID, overridePolicyIds: [] },
        { signerId: "kq-other", overridePolicyIds: ["pol-1"] },
      ],
    });
    privy.removeSigners(wallet.id);
    expect(await privy.hasSigner(wallet.id, FAKE_SIGNER_ID)).toBe(false);
  });

  it("answers 404 for unknown wallets as privy_invalid_request", async () => {
    const { privy } = setup();
    await expect(privy.getWallet("missing")).rejects.toMatchObject({ code: "privy_invalid_request", details: { status: 404, walletId: "missing" } });
  });
});

describe("FakePrivyGateway rawSign", () => {
  it("signs with the wallet's key once pera's signer is added, and counts it", async () => {
    const { privy, wallet } = setup();
    privy.addSigner(wallet.id);
    const { signatureHex } = await privy.rawSign(wallet.id, req());
    expect(Keypair.fromPublicKey(wallet.address).verify(Buffer.from(HASH, "hex"), Buffer.from(signatureHex, "hex"))).toBe(true);
    expect(privy.rawSignCount).toBe(1);
    expect(privy.rawSignCalls).toEqual([expect.objectContaining({ walletId: wallet.id, hashHex: HASH, outcome: "signed" })]);
  });

  it("refuses at the pre-flight without a signer and does not count", async () => {
    const { privy, wallet } = setup();
    await expect(privy.rawSign(wallet.id, req())).rejects.toMatchObject({
      code: "signer_missing",
      details: { op: "wallets.raw_sign", walletId: wallet.id, reason: "signer_not_listed" },
    });
    expect(privy.rawSignCount).toBe(0);
  });

  it("without the pre-flight, Privy itself refuses with 401 and the request counts", async () => {
    const { privy, wallet } = setup({ preflightSignerCheck: false });
    await expect(privy.rawSign(wallet.id, req())).rejects.toMatchObject({
      code: "signer_missing",
      details: { status: 401, privyCode: "zero_correct_authorization_signatures" },
    });
    expect(privy.rawSignCalls.map((c) => c.outcome)).toEqual(["rejected"]);
  });

  it("replays the stored signature for a repeated idempotency key and refuses the key for another hash", async () => {
    const { privy, wallet } = setup();
    privy.addSigner(wallet.id);
    const first = await privy.rawSign(wallet.id, req());
    await expect(privy.rawSign(wallet.id, req())).resolves.toEqual(first);
    const reused = { ...req("43".repeat(32)), idempotencyKey: req().idempotencyKey };
    await expect(privy.rawSign(wallet.id, reused)).rejects.toMatchObject({ code: "privy_invalid_request", details: { status: 400, reason: "idempotency_key_reused" } });
    expect(privy.rawSignCalls.map((c) => c.outcome)).toEqual(["signed", "replayed", "failed"]);
  });

  it("injects outages and the removal race", async () => {
    const { privy, wallet } = setup();
    privy.addSigner(wallet.id);
    privy.failNext("wallets.raw_sign", "unavailable");
    await expect(privy.rawSign(wallet.id, req())).rejects.toMatchObject({ code: "privy_unavailable", details: { status: 503 } });
    await expect(privy.rawSign(wallet.id, req())).resolves.toHaveProperty("signatureHex");

    privy.failNext("wallets.raw_sign", "signer_removed");
    await expect(privy.rawSign(wallet.id, req("44".repeat(32)))).rejects.toMatchObject({ code: "signer_missing", details: { status: 401 } });
    expect(await privy.hasSigner(wallet.id, FAKE_SIGNER_ID)).toBe(false);

    privy.addSigner(wallet.id);
    privy.failNext("wallets.get", "unavailable", 2);
    await expect(privy.hasSigner(wallet.id, FAKE_SIGNER_ID)).rejects.toMatchObject({ code: "privy_unavailable" });
    await expect(privy.rawSign(wallet.id, req("45".repeat(32)))).rejects.toMatchObject({ code: "privy_unavailable", details: { op: "wallets.get" } });
    expect(await privy.hasSigner(wallet.id, FAKE_SIGNER_ID)).toBe(true);
  });

  it("stops replaying once the signer is removed", async () => {
    const { privy, wallet } = setup({ preflightSignerCheck: false });
    privy.addSigner(wallet.id);
    await privy.rawSign(wallet.id, req());
    privy.removeSigners(wallet.id);
    await expect(privy.rawSign(wallet.id, req())).rejects.toMatchObject({ code: "signer_missing" });
  });

  it("validates input exactly like the real gateway", async () => {
    const { privy, wallet } = setup();
    privy.addSigner(wallet.id);
    await expect(privy.rawSign(wallet.id, { ...req(), requestExpiryMs: NOW - 1 })).rejects.toMatchObject({ code: "privy_invalid_request", details: { field: "requestExpiryMs" } });
    await expect(privy.rawSign(wallet.id, { ...req(), hashHex: "00" })).rejects.toMatchObject({ details: { field: "hashHex" } });
    await expect(privy.rawSign("a/b", req())).rejects.toMatchObject({ details: { field: "walletId" } });
    expect(privy.rawSignCount).toBe(0);
  });

  it("lets a test produce the owner's own signature without counting it as pera's", () => {
    const { privy, wallet } = setup();
    const sig = privy.ownerSign(wallet.id, `0x${HASH}`);
    expect(Keypair.fromPublicKey(wallet.address).verify(Buffer.from(HASH, "hex"), Buffer.from(sig, "hex"))).toBe(true);
    expect(privy.rawSignCount).toBe(0);
  });
});
