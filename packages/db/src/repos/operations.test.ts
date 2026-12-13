import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB_TIMEOUT_MS, openTestDb, rejection, seedAgentToken, seedUser } from "../../testing";
import type { Db } from "../client";
import { sqlState } from "../rows";
import { createOperation, findOperationByClientRequestId, getOperation, listOperations, listOperationsByStatus, updateOperation } from "./operations";

let db: Db;
beforeAll(async () => {
  db = await openTestDb();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => {
  await db.close();
});

const T0 = new Date("2026-12-13T10:00:00.000Z");
const request = { url: "https://demo.example.com/weather?city=Ankara", nested: { list: [1, true] } };

describe("operations", () => {
  it("opens a row with the request as jsonb and status received", async () => {
    const { user } = await seedUser(db);
    const { token } = await seedAgentToken(db, user.id);
    const { operation, created } = await createOperation(db, { userId: user.id, tokenId: token.id, tool: "pay", request, reason: "check the weather", now: T0 });
    expect(created).toBe(true);
    expect(operation).toEqual({
      id: expect.any(String),
      userId: user.id,
      tokenId: token.id,
      clientRequestId: null,
      tool: "pay",
      request,
      reason: "check the weather",
      verdict: null,
      rule: null,
      mode: null,
      status: "received",
      effects: null,
      result: null,
      createdAt: T0.toISOString(),
      updatedAt: T0.toISOString(),
    });
    expect(await getOperation(db, user.id, operation.id)).toEqual(operation);
  });

  it("returns the existing operation for a repeated client_request_id of the same token", async () => {
    const { user } = await seedUser(db);
    const { token } = await seedAgentToken(db, user.id);
    const { token: other } = await seedAgentToken(db, user.id, "second assistant");
    const base = { userId: user.id, tool: "sign" as const, request: { kind: "message" }, reason: "r" };
    const first = await createOperation(db, { ...base, tokenId: token.id, clientRequestId: "req-1" });
    const again = await createOperation(db, { ...base, tokenId: token.id, clientRequestId: "req-1", reason: "different" });
    expect(again).toEqual({ operation: first.operation, created: false });
    expect((await createOperation(db, { ...base, tokenId: other.id, clientRequestId: "req-1" })).created).toBe(true);
    expect((await createOperation(db, { ...base, tokenId: token.id })).created).toBe(true);
    expect((await createOperation(db, { ...base, tokenId: token.id })).created).toBe(true);
    expect(await findOperationByClientRequestId(db, { userId: user.id, tokenId: token.id, clientRequestId: "req-1" })).toEqual(first.operation);
  });

  it("scopes lookups and updates by user, and rejects another user's token", async () => {
    const { user: owner } = await seedUser(db);
    const { user: other } = await seedUser(db);
    const { token } = await seedAgentToken(db, owner.id);
    const { operation } = await createOperation(db, { userId: owner.id, tokenId: token.id, clientRequestId: "x", tool: "pay", request, reason: "r" });
    expect(await getOperation(db, other.id, operation.id)).toBeNull();
    expect(await findOperationByClientRequestId(db, { userId: other.id, tokenId: token.id, clientRequestId: "x" })).toBeNull();
    expect(await updateOperation(db, { id: operation.id, userId: other.id, patch: { status: "denied" } })).toBeNull();
    expect(sqlState(await rejection(createOperation(db, { userId: other.id, tokenId: token.id, tool: "pay", request, reason: "r" })))).toBe("23503");
  });

  it("updates fields with an optional status guard", async () => {
    const { user } = await seedUser(db);
    const { operation } = await createOperation(db, { userId: user.id, tool: "write", request: { contract_id: "C…" }, reason: "r", now: T0 });
    const later = new Date(T0.getTime() + 1000);
    const updated = await updateOperation(db, {
      id: operation.id,
      userId: user.id,
      from: ["received"],
      patch: { verdict: "ask", rule: "no_grant", mode: "ask", status: "pending_approval", effects: { outflows: [{ amount: 5n }] } },
      now: later,
    });
    expect(updated).toMatchObject({
      verdict: "ask",
      rule: "no_grant",
      mode: "ask",
      status: "pending_approval",
      effects: { outflows: [{ amount: "5" }] },
      updatedAt: later.toISOString(),
      createdAt: T0.toISOString(),
    });
    expect(await updateOperation(db, { id: operation.id, userId: user.id, from: ["received"], patch: { status: "running" } })).toBeNull();
    const cleared = await updateOperation(db, { id: operation.id, userId: user.id, patch: { effects: null, result: { txHash: "abc" }, rule: null } });
    expect(cleared).toMatchObject({ effects: null, result: { txHash: "abc" }, rule: null, status: "pending_approval" });
    await expect(updateOperation(db, { id: operation.id, userId: user.id, patch: { status: "bogus" as never } })).rejects.toMatchObject({
      code: "invalid_operation_status",
    });
  });

  it("enforces reason length, known tools and token-bound client_request_id", async () => {
    const { user } = await seedUser(db);
    expect(sqlState(await rejection(createOperation(db, { userId: user.id, tool: "pay", request, reason: "" })))).toBe("23514");
    expect(sqlState(await rejection(createOperation(db, { userId: user.id, tool: "pay", request, reason: "x".repeat(281) })))).toBe("23514");
    expect(sqlState(await rejection(createOperation(db, { userId: user.id, tool: "pay", request, reason: "r", clientRequestId: "c" })))).toBe("23514");
    await expect(createOperation(db, { userId: user.id, tool: "teleport" as never, request, reason: "r" })).rejects.toMatchObject({ code: "invalid_tool" });
  });
});

describe("listOperationsByStatus", () => {
  it("finds unfinished operations across users, oldest update first, optionally only stale ones", async () => {
    const { user } = await seedUser(db);
    const { user: other } = await seedUser(db);
    const make = async (userId: string, status: "running" | "succeeded" | "unknown", ms: number) => {
      const { operation } = await createOperation(db, { userId, tool: "pay", request, reason: "r", now: new Date(T0.getTime() - 3_600_000) });
      return updateOperation(db, { id: operation.id, userId, patch: { status }, now: new Date(T0.getTime() + ms) });
    };
    const runningOld = await make(user.id, "running", 1);
    const unknownOther = await make(other.id, "unknown", 2);
    const runningNew = await make(other.id, "running", 5000);
    const done = await make(user.id, "succeeded", 3);

    const mine = (ops: { id: string }[]) => ops.map((o) => o.id).filter((id) => [runningOld, unknownOther, runningNew, done].some((x) => x?.id === id));
    expect(mine(await listOperationsByStatus(db, { statuses: ["running", "unknown"] }))).toEqual([runningOld!.id, unknownOther!.id, runningNew!.id]);
    expect(mine(await listOperationsByStatus(db, { statuses: ["running"], updatedBefore: new Date(T0.getTime() + 1000) }))).toEqual([runningOld!.id]);
    await expect(listOperationsByStatus(db, { statuses: ["stuck" as never] })).rejects.toMatchObject({ code: "invalid_operation_status" });
  });
});

describe("listOperations", () => {
  it("pages newest first with a keyset cursor, ties included, and filters by verdict", async () => {
    const { user } = await seedUser(db);
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      // Pairs share a millisecond so the cursor must break ties on id.
      const now = new Date(T0.getTime() + Math.floor(i / 2) * 1000);
      const { operation } = await createOperation(db, { userId: user.id, tool: "pay", request: { i }, reason: `call ${i}`, now });
      await updateOperation(db, { id: operation.id, userId: user.id, patch: { verdict: i % 3 === 0 ? "deny" : "ask" }, now });
      ids.push(operation.id);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: Awaited<ReturnType<typeof listOperations>> = await listOperations(db, { userId: user.id, cursor, limit: 3 });
      seen.push(...page.items.map((o) => o.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(7);
    expect(seen.sort()).toEqual([...ids].sort());

    const all = (await listOperations(db, { userId: user.id, limit: 50 })).items;
    for (let i = 1; i < all.length; i++) {
      const prev = all[i - 1]!;
      const cur = all[i]!;
      expect(prev.createdAt > cur.createdAt || (prev.createdAt === cur.createdAt && prev.id > cur.id)).toBe(true);
    }

    const denied = await listOperations(db, { userId: user.id, verdict: "deny" });
    expect(denied.items.map((o) => o.verdict)).toEqual(["deny", "deny", "deny"]);
    expect(denied.nextCursor).toBeNull();
  });

  it("never lists another user's operations and rejects a malformed cursor", async () => {
    const { user } = await seedUser(db);
    const { user: other } = await seedUser(db);
    await createOperation(db, { userId: other.id, tool: "pay", request, reason: "r" });
    expect((await listOperations(db, { userId: user.id })).items).toEqual([]);
    await expect(listOperations(db, { userId: user.id, cursor: "not-a-cursor" })).rejects.toMatchObject({ code: "invalid_cursor" });
    const forged = Buffer.from(JSON.stringify(["yesterday", 1])).toString("base64url");
    await expect(listOperations(db, { userId: user.id, cursor: forged })).rejects.toMatchObject({ code: "invalid_cursor" });
  });
});
