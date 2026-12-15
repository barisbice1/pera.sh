import { PeraError } from "@pera/core";
import { endGrant, getGrant, type GrantEndReason } from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { idempotencyKeyFor, type PrivyGateway } from "@pera/privy";
import { authEntryPayload, sep53HashHex, txHashHex, verifySignature } from "@pera/stellar";
import { byAddress, call, contract } from "@pera/stellar/testing";
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activateTestGrant, buildTestContext, fakeServices, recordingEvents, type RecordingEvents, type TestContext, type TestOwner } from "../testing";
import type { SigningRequest } from "../tools/types";
import { createSigningService } from "./signing";
import type { GrantsService } from "./types";

let tc: TestContext;
let events: RecordingEvents;
const ended: { userId: string; id: string; reason: GrantEndReason }[] = [];

/** The grants service as far as the signer needs it: end() → @pera/db endGrant plus the event. */
function grantsStub(opts: { fail?: boolean } = {}): GrantsService {
  return fakeServices({
    grants: {
      async end(userId: string, id: string, reason: GrantEndReason) {
        if (opts.fail) throw new PeraError("db_unavailable", "down");
        ended.push({ userId, id, reason });
        const g = await endGrant(tc.db, { id, userId, reason, now: new Date(tc.clock.now()) });
        if (g) await events.emit(userId, "grant.ended", { grantId: id, reason });
      },
    },
  }).grants;
}

beforeAll(async () => {
  tc = await buildTestContext();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => tc?.close());
beforeEach(() => {
  events = recordingEvents({ clock: tc.clock });
  ended.length = 0;
});

async function ownerWithGrant(opts: { addSigner?: boolean } = {}): Promise<{ owner: TestOwner; grantId: string }> {
  const owner = await tc.createOwner();
  const { caller } = await tc.createAgent(owner.userId);
  const { grant } = await activateTestGrant(tc, owner, { autoTools: ["sign"], agentTokenHashes: [caller.tokenHash], ...(opts.addSigner === false ? { addSigner: false } : {}) });
  return { owner, grantId: grant.id };
}

function txRequest(owner: TestOwner, memoSeq = "7"): SigningRequest {
  const envelope = new TransactionBuilder(new Account(owner.wallet.address, memoSeq), { fee: "100", networkPassphrase: Networks.TESTNET, timebounds: { minTime: 0, maxTime: 0 } })
    .addOperation(Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "1" }))
    .build()
    .toXDR();
  return { kind: "tx", xdr: envelope, hashHex: txHashHex(envelope) };
}

describe("autoSigner: signing", () => {
  it("re-reads the signer, raw_signs with the per-hash key and a 30 s expiry, and returns a verified signature", async () => {
    const { owner } = await ownerWithGrant();
    const signer = createSigningService(tc.ctx, { grants: grantsStub(), events }).autoSigner(owner.wallet, "op-1");
    expect(signer.mode).toBe("auto");
    const req = txRequest(owner);
    const before = tc.privy.rawSignCount;
    const sig = await signer.sign(req);
    expect(sig).toHaveLength(64);
    expect(verifySignature(owner.wallet.address, req.hashHex, sig)).toBe(true);
    expect(tc.privy.rawSignCalls.slice(before)).toEqual([
      {
        walletId: owner.wallet.privyWalletId,
        hashHex: req.hashHex,
        idempotencyKey: idempotencyKeyFor("op-1", req.hashHex),
        requestExpiryMs: tc.clock.now() + 30_000,
        outcome: "signed",
      },
    ]);
  });

  it("uses one key per signature: the same hash replays, another operation gets its own key", async () => {
    const { owner } = await ownerWithGrant();
    const service = createSigningService(tc.ctx, { grants: grantsStub(), events });
    const req = txRequest(owner);
    const before = tc.privy.rawSignCount;
    await service.autoSigner(owner.wallet, "op-a").sign(req);
    await service.autoSigner(owner.wallet, "op-a").sign(req);
    await service.autoSigner(owner.wallet, "op-b").sign(req);
    const calls = tc.privy.rawSignCalls.slice(before);
    expect(calls.map((c) => c.outcome)).toEqual(["signed", "replayed", "signed"]);
    expect(calls[2]!.idempotencyKey).toBe(idempotencyKeyFor("op-b", req.hashHex));
    expect(calls[0]!.idempotencyKey).not.toBe(calls[2]!.idempotencyKey);
  });

  it("signs auth entries and SEP-53 messages over the hash it recomputed", async () => {
    const { owner } = await ownerWithGrant();
    const signer = createSigningService(tc.ctx, { grants: grantsStub(), events }).autoSigner(owner.wallet, "op-2");
    const entry = byAddress(owner.wallet.address, 500, call(contract(4), "transfer", [])).toXDR("base64");
    const payload = authEntryPayload(entry, 600);
    const auth = await signer.sign({ kind: "auth_entry", preimageXdr: payload.preimageXdr, hashHex: payload.hashHex, validUntilLedger: 600, entryXdr: entry });
    expect(verifySignature(owner.wallet.address, payload.hashHex, auth)).toBe(true);
    const msg = await signer.sign({ kind: "message", message: "hello", hashHex: sep53HashHex("hello") });
    expect(verifySignature(owner.wallet.address, sep53HashHex("hello"), msg)).toBe(true);
  });

  it("refuses a request whose hash it did not compute before asking Privy anything (G5)", async () => {
    const { owner } = await ownerWithGrant();
    const signer = createSigningService(tc.ctx, { grants: grantsStub(), events }).autoSigner(owner.wallet, "op-3");
    const before = tc.privy.rawSignCount;
    tc.privy.failNext("wallets.get", "unavailable");
    await expect(signer.sign({ ...txRequest(owner), hashHex: "ab".repeat(32) })).rejects.toMatchObject({ code: "signing_request_mismatch" });
    expect(tc.privy.rawSignCount).toBe(before);
    // The injected wallets.get failure is still queued: the signer never read the wallet.
    await expect(tc.privy.getWallet(owner.wallet.privyWalletId)).rejects.toMatchObject({ code: "privy_unavailable" });
  });
});

describe("autoSigner: pera's signer is gone", () => {
  it("ends the active grant (signer_missing) and throws signer_removed when the wallet no longer lists pera", async () => {
    const { owner, grantId } = await ownerWithGrant();
    tc.privy.removeSigners(owner.wallet.privyWalletId);
    const before = tc.privy.rawSignCount;
    const signer = createSigningService(tc.ctx, { grants: grantsStub(), events }).autoSigner(owner.wallet, "op-4");
    await expect(signer.sign(txRequest(owner))).rejects.toMatchObject({ code: "signer_removed" });
    expect(tc.privy.rawSignCount).toBe(before);
    expect(ended).toEqual([{ userId: owner.userId, id: grantId, reason: "signer_missing" }]);
    expect(await getGrant(tc.db, owner.userId, grantId)).toMatchObject({ status: "ended", endReason: "signer_missing" });
    expect(events.ofType("grant.ended", owner.userId)).toHaveLength(1);
  });

  it("treats raw_sign refusing pera's authorization the same way (removed between the read and the signature)", async () => {
    const { owner, grantId } = await ownerWithGrant();
    tc.privy.failNext("wallets.raw_sign", "signer_removed");
    const signer = createSigningService(tc.ctx, { grants: grantsStub(), events }).autoSigner(owner.wallet, "op-5");
    await expect(signer.sign(txRequest(owner))).rejects.toMatchObject({ code: "signer_removed" });
    expect(tc.privy.rawSignCalls.at(-1)!.outcome).toBe("rejected");
    expect(await getGrant(tc.db, owner.userId, grantId)).toMatchObject({ status: "ended", endReason: "signer_missing" });
  });

  it("recognises every signer-rejection body code, whatever PeraError code carries it", async () => {
    const { owner, grantId } = await ownerWithGrant();
    const privy = delegatingPrivy({
      rawSign: async () => {
        throw new PeraError("privy_invalid_request", "rejected", { details: { privyCode: "insufficient_correct_authorization_signatures" } });
      },
    });
    const signer = createSigningService({ ...tc.ctx, privy }, { grants: grantsStub(), events }).autoSigner(owner.wallet, "op-6");
    await expect(signer.sign(txRequest(owner))).rejects.toMatchObject({ code: "signer_removed" });
    expect(await getGrant(tc.db, owner.userId, grantId)).toMatchObject({ status: "ended", endReason: "signer_missing" });
  });

  it("still denies when there is no active grant to end, or ending it fails", async () => {
    const owner = await tc.createOwner();
    const signer = createSigningService(tc.ctx, { grants: grantsStub(), events }).autoSigner(owner.wallet, "op-7");
    await expect(signer.sign(txRequest(owner))).rejects.toMatchObject({ code: "signer_removed" });
    expect(ended).toEqual([]);

    const withGrant = await ownerWithGrant({ addSigner: false });
    const failing = createSigningService(tc.ctx, { grants: grantsStub({ fail: true }), events }).autoSigner(withGrant.owner.wallet, "op-8");
    await expect(failing.sign(txRequest(withGrant.owner))).rejects.toMatchObject({ code: "signer_removed" });
    expect(await getGrant(tc.db, withGrant.owner.userId, withGrant.grantId)).toMatchObject({ status: "active" });
  });
});

/** A PrivyGateway that delegates to the fake except for the methods a test replaces. */
function delegatingPrivy(over: Partial<PrivyGateway>): PrivyGateway {
  const fake = tc.privy;
  return {
    signerId: fake.signerId,
    get rawSignCount() {
      return fake.rawSignCount;
    },
    verifyIdentityToken: (t) => fake.verifyIdentityToken(t),
    listWallets: (u, o) => fake.listWallets(u, o),
    getWallet: (w) => fake.getWallet(w),
    hasSigner: (w, s) => fake.hasSigner(w, s),
    rawSign: (w, r) => fake.rawSign(w, r),
    ...over,
  };
}

describe("autoSigner: other Privy failures fail the call and leave the grant", () => {
  it("raw_sign unavailable → privy_failed", async () => {
    const { owner, grantId } = await ownerWithGrant();
    tc.privy.failNext("wallets.raw_sign", "unavailable");
    const signer = createSigningService(tc.ctx, { grants: grantsStub(), events }).autoSigner(owner.wallet, "op-9");
    await expect(signer.sign(txRequest(owner))).rejects.toMatchObject({ code: "privy_failed", details: { privyCode: "privy_unavailable" } });
    expect(await getGrant(tc.db, owner.userId, grantId)).toMatchObject({ status: "active" });
    expect(ended).toEqual([]);
  });

  it("the signer read failing → privy_failed without a raw_sign", async () => {
    const { owner, grantId } = await ownerWithGrant();
    tc.privy.failNext("wallets.get", "unavailable");
    const before = tc.privy.rawSignCount;
    const signer = createSigningService(tc.ctx, { grants: grantsStub(), events }).autoSigner(owner.wallet, "op-10");
    await expect(signer.sign(txRequest(owner))).rejects.toMatchObject({ code: "privy_failed" });
    expect(tc.privy.rawSignCount).toBe(before);
    expect(await getGrant(tc.db, owner.userId, grantId)).toMatchObject({ status: "active" });
  });

  it("a signature that does not verify, or is not a signature, is privy_failed", async () => {
    const { owner } = await ownerWithGrant();
    for (const signatureHex of ["11".repeat(64), "nope"]) {
      const privy = delegatingPrivy({ rawSign: async () => ({ signatureHex }) });
      const signer = createSigningService({ ...tc.ctx, privy }, { grants: grantsStub(), events }).autoSigner(owner.wallet, "op-11");
      await expect(signer.sign(txRequest(owner))).rejects.toMatchObject({ code: "privy_failed" });
    }
    expect(ended).toEqual([]);
  });

  it("a wallet id that Privy maps to another address is privy_failed", async () => {
    const { owner } = await ownerWithGrant();
    const other = await tc.createOwner({ fund: false });
    const signer = createSigningService(tc.ctx, { grants: grantsStub(), events }).autoSigner({ ...owner.wallet, privyWalletId: other.wallet.privyWalletId }, "op-12");
    await expect(signer.sign(txRequest(owner))).rejects.toMatchObject({ code: "privy_failed" });
  });

  it("never puts a token, key or signature in the error", async () => {
    const { owner } = await ownerWithGrant();
    tc.privy.failNext("wallets.raw_sign", "invalid_request");
    const signer = createSigningService(tc.ctx, { grants: grantsStub(), events }).autoSigner(owner.wallet, "op-13");
    const err = await signer.sign(txRequest(owner)).then(
      () => expect.unreachable("the signature should have failed"),
      (e: unknown) => e as PeraError,
    );
    expect(err).toMatchObject({ code: "privy_failed" });
    expect(JSON.stringify({ message: err.message, details: err.details })).not.toMatch(/[0-9a-f]{128}/);
  });
});
