import { BASE_SEPOLIA_CAIP2, STELLAR_NETWORK } from "@pera/core/constants";
import { baseTxUrl, stellarTxUrl } from "@pera/core/explorer";
import { recordChainTx, updateOperation, type Operation } from "@pera/db";
import { seedOperation, TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTestContext, TEST_NOW, type TestContext, type TestOwner } from "../testing";
import { registerOperationsRoutes, summariseResult } from "./operations";
import { bearer, errorOf, routeHarness, type RouteHarness } from "./test-support";

let tc: TestContext;
let h: RouteHarness;
let owner: TestOwner;
let denied: Operation;
let paid: Operation;
let pending: Operation;
let bridged: Operation;

const at = (minutes: number) => new Date(TEST_NOW + minutes * 60_000);
const STELLAR_HASH = "a1".repeat(32);
const MINT_HASH = `0x${"b2".repeat(32)}`;
const BURN_HASH = "c3".repeat(32);

beforeAll(async () => {
  tc = await buildTestContext();
  h = await routeHarness(tc, [registerOperationsRoutes]);
  owner = await tc.createOwner();
  const userId = owner.userId;

  denied = await seedOperation(tc.db, { userId, reason: "buy the weather", status: "denied", verdict: "deny", rule: "pay.domain", now: at(1) });
  await updateOperation(tc.db, {
    id: denied.id,
    userId,
    patch: { result: { status: "denied", operation_id: denied.id, tool: "pay", rule: "pay.domain", reason: "evil.example is not an allowed pay domain" } },
  });

  paid = await seedOperation(tc.db, { userId, reason: "pay the demo", status: "succeeded", verdict: "allow", rule: "grant", mode: "auto", now: at(2) });
  await updateOperation(tc.db, {
    id: paid.id,
    userId,
    patch: { result: { status: "succeeded", operation_id: paid.id, tool: "pay", mode: "auto", tx_hashes: [STELLAR_HASH], explorer: [stellarTxUrl(STELLAR_HASH)], result: { body: "sunny", headers: { "x-secret": "1" } } } },
  });
  await recordChainTx(tc.db, { userId, operationId: paid.id, network: STELLAR_NETWORK, hash: STELLAR_HASH, kind: "payment", status: "succeeded", now: at(2) });

  pending = await seedOperation(tc.db, { userId, tool: "swap", request: { amount: "1" }, reason: "swap 1 XLM", status: "pending_approval", verdict: "ask", rule: "no_grant", mode: "ask", now: at(3) });
  await updateOperation(tc.db, {
    id: pending.id,
    userId,
    patch: { result: { status: "pending_approval", operation_id: pending.id, tool: "swap", approval_id: "ap-1", approve_url: "http://x/approvals/ap-1", expires_at: at(13).toISOString(), rule: "no_grant", reason: "No active grant: the owner approves." } },
  });

  bridged = await seedOperation(tc.db, { userId, tool: "bridge", request: { amount: "5" }, reason: "bridge 5 USDC", status: "running", verdict: "allow", mode: "auto", now: at(4) });
  await recordChainTx(tc.db, { userId, operationId: bridged.id, network: STELLAR_NETWORK, hash: BURN_HASH, kind: "burn", status: "succeeded", now: at(4) });
  await recordChainTx(tc.db, { userId, operationId: bridged.id, network: BASE_SEPOLIA_CAIP2, hash: MINT_HASH, kind: "mint", status: "submitted", now: at(5) });
}, TEST_DB_TIMEOUT_MS);

afterAll(async () => {
  await h?.app.close();
  await tc?.close();
});

const history = (query = "", token = owner.identityToken) => h.app.inject({ method: "GET", url: `/v1/operations${query}`, headers: bearer(token) });

describe("GET /v1/operations", () => {
  it("needs a signed-in owner", async () => {
    expect((await h.app.inject({ method: "GET", url: "/v1/operations" })).statusCode).toBe(401);
    expect((await history("", "pat_x")).statusCode).toBe(403);
  });

  it("lists every operation newest first, deny included, with transactions and a result summary", async () => {
    const res = await history();
    expect(res.statusCode).toBe(200);
    const { items, nextCursor } = res.json();
    expect(nextCursor).toBeNull();
    expect(items.map((o: { id: string }) => o.id)).toEqual([bridged.id, pending.id, paid.id, denied.id]);
    expect(items[0]).toEqual({
      id: bridged.id,
      tool: "bridge",
      title: null,
      reason: "bridge 5 USDC",
      verdict: "allow",
      rule: null,
      mode: "auto",
      status: "running",
      createdAt: at(4).toISOString(),
      txHashes: [
        { hash: BURN_HASH, kind: "burn", status: "succeeded", network: STELLAR_NETWORK, explorer: stellarTxUrl(BURN_HASH) },
        { hash: MINT_HASH, kind: "mint", status: "submitted", network: BASE_SEPOLIA_CAIP2, explorer: baseTxUrl(MINT_HASH) },
      ],
      result: null,
    });
    expect(items[1].result).toEqual({ status: "pending_approval", ruleText: "No active grant: the owner approves.", approvalId: "ap-1" });
    expect(items[2]).toMatchObject({ status: "succeeded", mode: "auto", txHashes: [{ hash: STELLAR_HASH, explorer: stellarTxUrl(STELLAR_HASH) }], result: { status: "succeeded" } });
    expect(items[3]).toMatchObject({
      verdict: "deny",
      rule: "pay.domain",
      txHashes: [],
      result: { status: "denied", ruleText: "evil.example is not an allowed pay domain" },
    });
  });

  it("names what a call was, auto calls without a card included, and leaves an unreadable one unnamed", async () => {
    const other = await tc.createOwner();
    const swap = { route: "classic", amount: "1", labelIn: "XLM", labelOut: "USDC" };
    const auto = await seedOperation(tc.db, { userId: other.userId, tool: "swap", request: {}, reason: "rebalance", status: "succeeded", verdict: "allow", mode: "auto", now: at(7) });
    await updateOperation(tc.db, { id: auto.id, userId: other.userId, patch: { effects: { intent: swap, steps: [], outcomes: [] } } });
    const broken = await seedOperation(tc.db, { userId: other.userId, tool: "pay", request: {}, reason: "old", status: "succeeded", verdict: "allow", mode: "auto", now: at(8) });
    await updateOperation(tc.db, { id: broken.id, userId: other.userId, patch: { effects: { intent: { url: "https://x" }, steps: [], outcomes: [] } } });
    const { items } = (await history("", other.identityToken)).json();
    expect(items.map((o: { title: string | null }) => o.title)).toEqual([null, "Swap 1 XLM for USDC (classic)"]);
  });

  it("never passes tool output or the request through", async () => {
    const res = await history();
    expect(res.body).not.toContain("sunny");
    expect(res.body).not.toContain("x-secret");
    expect(res.json().items.every((o: object) => !("request" in o) && !("effects" in o))).toBe(true);
  });

  it("filters by verdict", async () => {
    expect((await history("?verdict=deny")).json().items.map((o: { id: string }) => o.id)).toEqual([denied.id]);
    expect((await history("?verdict=ask")).json().items.map((o: { id: string }) => o.id)).toEqual([pending.id]);
    expect((await history("?verdict=")).json().items).toHaveLength(4);
  });

  it("pages with the cursor", async () => {
    const first = (await history("?limit=3")).json();
    expect(first.items.map((o: { id: string }) => o.id)).toEqual([bridged.id, pending.id, paid.id]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = (await history(`?limit=3&cursor=${encodeURIComponent(first.nextCursor)}`)).json();
    expect(second).toEqual({ items: [expect.objectContaining({ id: denied.id })], nextCursor: null });
  });

  it("refuses a bad cursor, verdict or limit", async () => {
    const cursor = await history("?cursor=not-a-cursor");
    expect(cursor.statusCode).toBe(400);
    expect(errorOf(cursor).code).toBe("invalid_cursor");
    for (const q of ["?verdict=maybe", "?limit=0", "?limit=201", "?limit=x"]) {
      const res = await history(q);
      expect(res.statusCode, q).toBe(400);
      expect(errorOf(res).code).toBe("invalid_request");
    }
  });

  it("shows each user only their own operations and transactions", async () => {
    const other = await tc.createOwner();
    expect((await history("", other.identityToken)).json()).toEqual({ items: [], nextCursor: null });
    const own = await seedOperation(tc.db, { userId: other.userId, reason: "mine", now: at(6) });
    const items = (await history("", other.identityToken)).json().items;
    expect(items.map((o: { id: string }) => o.id)).toEqual([own.id]);
    expect(items[0].txHashes).toEqual([]);
  });
});

describe("summariseResult", () => {
  it("keeps the outcome, rule text, error, message and approval id only", () => {
    expect(summariseResult({ status: "failed", operation_id: "o", tool: "pay", error: { code: "pay_failed", message: "402 twice" }, tx_hashes: [], approval_id: "a" })).toEqual({
      status: "failed",
      error: { code: "pay_failed", message: "402 twice" },
      approvalId: "a",
    });
    expect(summariseResult({ status: "unknown", operation_id: "o", tool: "pay", message: "may have gone through", tx_hashes: ["h"] })).toEqual({
      status: "unknown",
      message: "may have gone through",
    });
    expect(summariseResult({ status: "succeeded", result: { anything: true }, reason: "not a rule text here" })).toEqual({ status: "succeeded" });
  });

  it("is null without a usable result", () => {
    for (const r of [null, undefined, "succeeded", 1, [], {}, { status: 1 }, { status: "failed", error: "boom" }]) expect(summariseResult(r), JSON.stringify(r)).toBeNull();
  });
});
