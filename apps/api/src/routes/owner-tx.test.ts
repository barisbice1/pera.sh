import { stellarTxUrl } from "@pera/core/explorer";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import {
  buildGrantClearTx,
  buildGrantRecordTx,
  buildKillTx,
  buildTrustlineTx,
  GRANT_DATA_NAME,
  inspectOwnerTx,
  KILL_SEQUENCE_BUMP,
  OWNER_TX_TIMEOUT_SEC,
  txHashHex,
} from "@pera/stellar/pure";
import { Account, Asset, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTestContext, TEST_NOW, type TestContext, type TestOwner } from "../testing";
import { recogniseOwnerTx, registerOwnerTxRoutes } from "./owner-tx";
import { bearer, errorOf, newPrivyUser, routeHarness, type RouteHarness } from "./test-support";

let tc: TestContext;
let h: RouteHarness;
const nowSec = Math.floor(TEST_NOW / 1000);

beforeAll(async () => {
  tc = await buildTestContext();
  h = await routeHarness(tc, [registerOwnerTxRoutes]);
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  await h?.app.close();
  await tc?.close();
});

const trustline = (token: string) => h.app.inject({ method: "POST", url: "/v1/owner-tx/trustline", headers: bearer(token) });
const submit = (token: string, payload: unknown) => h.app.inject({ method: "POST", url: "/v1/owner-tx/submit", headers: bearer(token), payload: payload as object });

const sequenceOf = (owner: TestOwner): string => String(tc.chain.sequenceOf(owner.wallet.address));
const signed = (owner: TestOwner, xdr: string) => ({ xdr, signature: owner.sign(txHashHex(xdr)) });

describe("authentication and wallet", () => {
  it("needs a signed-in owner with a wallet", async () => {
    expect((await h.app.inject({ method: "POST", url: "/v1/owner-tx/trustline" })).statusCode).toBe(401);
    expect((await h.app.inject({ method: "POST", url: "/v1/owner-tx/submit", payload: { xdr: "AAAA", signature: "00" } })).statusCode).toBe(401);
    const u = newPrivyUser(tc);
    for (const res of [await trustline(u.identityToken), await submit(u.identityToken, { xdr: "AAAA", signature: "00" })]) {
      expect(res.statusCode).toBe(409);
      expect(errorOf(res).code).toBe("wallet_missing");
    }
  });
});

describe("POST /v1/owner-tx/trustline", () => {
  it("builds the USDC trustline transaction for the owner to sign", async () => {
    const owner = await tc.createOwner();
    const res = await trustline(owner.identityToken);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual({
      kind: "trustline",
      xdr: expect.any(String),
      hashHex: txHashHex(body.xdr),
      validUntil: new Date((nowSec + OWNER_TX_TIMEOUT_SEC) * 1000).toISOString(),
    });
    expect(inspectOwnerTx(body.xdr, { owner: owner.wallet.address, kind: "trustline", sequence: sequenceOf(owner), nowSec, hashHex: body.hashHex })).toMatchObject({
      ok: true,
    });
  });

  it("answers 409 wallet_not_funded before the account exists", async () => {
    const owner = await tc.createOwner({ fund: false });
    const res = await trustline(owner.identityToken);
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).code).toBe("wallet_not_funded");
  });
});

describe("POST /v1/owner-tx/submit", () => {
  it("submits the signed trustline transaction", async () => {
    const owner = await tc.createOwner();
    const { xdr, hashHex } = (await trustline(owner.identityToken)).json();
    const res = await submit(owner.identityToken, { xdr, signature: owner.sign(hashHex) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ kind: "trustline", status: "succeeded", hash: hashHex, ledger: expect.any(Number), explorer: stellarTxUrl(hashHex) });
    expect(tc.chain.trustlineOf(owner.wallet.address, "USDC")).toEqual({ balance: 0n, limit: expect.any(BigInt) });
  });

  it("accepts the signature as base64 too", async () => {
    const owner = await tc.createOwner();
    const { xdr, hashHex } = (await trustline(owner.identityToken)).json();
    const signature = Buffer.from(owner.sign(hashHex), "hex").toString("base64");
    expect((await submit(owner.identityToken, { xdr, signature })).json().status).toBe("succeeded");
  });

  it("submits a grant-clear transaction", async () => {
    const owner = await tc.createOwner();
    tc.chain.setData(owner.wallet.address, GRANT_DATA_NAME, Buffer.alloc(32, 7));
    const tx = buildGrantClearTx({ owner: owner.wallet.address, sequence: sequenceOf(owner), nowSec });
    const res = await submit(owner.identityToken, signed(owner, tx.xdr));
    expect(res.json()).toMatchObject({ kind: "grant_clear", status: "succeeded", hash: tx.hashHex });
    expect(tc.chain.data(owner.wallet.address, GRANT_DATA_NAME)).toBeNull();
  });

  it("submits both kill shapes: delete + bump, and bump only", async () => {
    const owner = await tc.createOwner();
    tc.chain.setData(owner.wallet.address, GRANT_DATA_NAME, Buffer.alloc(32, 7));
    const kill = buildKillTx({ owner: owner.wallet.address, sequence: sequenceOf(owner), nowSec, recordPresent: true });
    expect((await submit(owner.identityToken, signed(owner, kill.xdr))).json()).toMatchObject({ kind: "kill", status: "succeeded" });
    expect(tc.chain.data(owner.wallet.address, GRANT_DATA_NAME)).toBeNull();
    expect(sequenceOf(owner)).toBe(kill.bumpTo);

    const bumpOnly = buildKillTx({ owner: owner.wallet.address, sequence: sequenceOf(owner), nowSec, recordPresent: false });
    expect((await submit(owner.identityToken, signed(owner, bumpOnly.xdr))).json()).toMatchObject({ kind: "kill", status: "succeeded" });
    expect(BigInt(sequenceOf(owner))).toBe(BigInt(kill.bumpTo) + 1n + KILL_SEQUENCE_BUMP);
  });

  it("refuses a signature that does not verify over the testnet hash, and submits nothing", async () => {
    const owner = await tc.createOwner();
    const { xdr } = (await trustline(owner.identityToken)).json();
    const before = tc.chain.submissions.length;
    for (const signature of [owner.sign("ab".repeat(32)), "not-a-signature", "00".repeat(64)]) {
      const res = await submit(owner.identityToken, { xdr, signature });
      expect(res.statusCode).toBe(400);
      expect(errorOf(res).code).toBe("bad_signature");
    }
    // Another wallet's signature over the right hash does not verify for this owner either.
    const other = await tc.createOwner();
    const res = await submit(owner.identityToken, { xdr, signature: other.sign(txHashHex(xdr)) });
    expect(errorOf(res).code).toBe("bad_signature");
    expect(tc.chain.submissions.length).toBe(before);
  });

  it("refuses another owner's transaction", async () => {
    const owner = await tc.createOwner();
    const other = await tc.createOwner();
    const tx = buildTrustlineTx({ owner: other.wallet.address, sequence: sequenceOf(other), nowSec });
    const res = await submit(owner.identityToken, signed(other, tx.xdr));
    expect(res.statusCode).toBe(400);
    expect(errorOf(res).code).toBe("owner_tx_not_allowed");
  });

  it("refuses a transaction pera did not build, listing what each accepted shape found", async () => {
    const owner = await tc.createOwner();
    const payment = new TransactionBuilder(new Account(owner.wallet.address, sequenceOf(owner)), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.payment({ destination: (await tc.createOwner()).wallet.address, asset: Asset.native(), amount: "100" }))
      .setTimeout(300)
      .build();
    const res = await submit(owner.identityToken, signed(owner, payment.toXdr()));
    expect(res.statusCode).toBe(400);
    const error = errorOf(res) as { code: string; details: { problems: Record<string, string[]> } };
    expect(error.code).toBe("owner_tx_not_allowed");
    expect(Object.keys(error.details.problems).sort()).toEqual(["grant_clear", "kill", "kill_bump_only", "trustline"]);
    expect(error.details.problems.trustline?.join(" ")).toMatch(/op_type: expected changeTrust, got payment/);
  });

  it("sends grant record transactions to their own route", async () => {
    const owner = await tc.createOwner();
    const tx = buildGrantRecordTx({ owner: owner.wallet.address, sequence: sequenceOf(owner), nowSec, rulesHashHex: "cd".repeat(32) });
    const res = await submit(owner.identityToken, signed(owner, tx.xdr));
    expect(res.statusCode).toBe(400);
    expect(errorOf(res)).toMatchObject({ code: "owner_tx_not_allowed", message: expect.stringContaining("/v1/grants/:id/record") });
  });

  it("refuses a validity window that ends too far ahead, and a fee bump", async () => {
    const owner = await tc.createOwner();
    const late = buildTrustlineTx({ owner: owner.wallet.address, sequence: sequenceOf(owner), nowSec: nowSec + 3600 });
    expect(errorOf(await submit(owner.identityToken, signed(owner, late.xdr))).code).toBe("owner_tx_not_allowed");

    const inner = TransactionBuilder.fromXdr(buildTrustlineTx({ owner: owner.wallet.address, sequence: sequenceOf(owner), nowSec }).xdr, Networks.TESTNET);
    const bump = TransactionBuilder.buildFeeBumpTransaction(owner.wallet.address, "200", inner as never, Networks.TESTNET);
    expect(errorOf(await submit(owner.identityToken, signed(owner, bump.toXdr()))).code).toBe("owner_tx_not_allowed");
  });

  it("relays an expired transaction and reports the network's refusal", async () => {
    const owner = await tc.createOwner();
    const expired = buildTrustlineTx({ owner: owner.wallet.address, sequence: sequenceOf(owner), nowSec: nowSec - 1000 });
    const res = await submit(owner.identityToken, signed(owner, expired.xdr));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ kind: "trustline", status: "failed", hash: expired.hashHex, ledger: null, explorer: null, resultCode: "tx_too_late" });
  });

  it("reports applied failures with their operation codes", async () => {
    const owner = await tc.createOwner();
    const { xdr, hashHex } = (await trustline(owner.identityToken)).json();
    tc.chain.failNext({ resultCode: "tx_failed", operationCodes: ["op_low_reserve"] });
    const res = await submit(owner.identityToken, { xdr, signature: owner.sign(hashHex) });
    expect(res.json()).toMatchObject({ status: "failed", hash: hashHex, explorer: stellarTxUrl(hashHex), resultCode: "tx_failed", operationCodes: ["op_low_reserve"] });
  });

  it("reports an unknown outcome when the submission times out", async () => {
    const owner = await tc.createOwner();
    const { xdr, hashHex } = (await trustline(owner.identityToken)).json();
    tc.chain.timeoutNext({ applied: false });
    const res = await submit(owner.identityToken, { xdr, signature: owner.sign(hashHex) });
    expect(res.json()).toEqual({ kind: "trustline", status: "unknown", hash: hashHex, ledger: null, explorer: stellarTxUrl(hashHex) });
  });

  it("validates the body", async () => {
    const owner = await tc.createOwner();
    for (const payload of [{}, { xdr: "AAAA" }, { signature: "00" }, { xdr: "AAAA", signature: "00", hashHex: "00" }, { xdr: 1, signature: "00" }]) {
      const res = await submit(owner.identityToken, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorOf(res).code).toBe("invalid_request");
    }
    const notXdr = await submit(owner.identityToken, { xdr: "bm90IGFuIGVudmVsb3Bl", signature: "00" });
    expect(notXdr.statusCode).toBe(400);
    expect(errorOf(notXdr)).toMatchObject({ code: "owner_tx_not_allowed", details: { problems: { xdr: [expect.stringMatching(/^invalid_xdr: /)] } } });
  });
});

describe("recogniseOwnerTx", () => {
  it("names the kind and the testnet hash pera computed", async () => {
    const owner = await tc.createOwner();
    const tx = buildGrantClearTx({ owner: owner.wallet.address, sequence: sequenceOf(owner), nowSec });
    expect(recogniseOwnerTx(tx.xdr, owner.wallet.address, nowSec)).toEqual({ kind: "grant_clear", hashHex: tx.hashHex });
  });
});
