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

  it("stores NUL and unpaired surrogates in request, effects and result as U+FFFD instead of failing the write", async () => {
    // A paid resource's body reaches effects and result after the payment: that write must not fail on it.
    const { user } = await seedUser(db);
    const { operation } = await createOperation(db, { userId: user.id, tool: "pay", request: { url: "https://demo.example.com/\u0000" }, reason: "r", now: T0 });
    expect(operation.request).toEqual({ url: "https://demo.example.com/�" });
    const body = { untrusted: true, encoding: "utf8", data: "sunny\u0000 \ud800" };
    const updated = await updateOperation(db, { id: operation.id, userId: user.id, patch: { effects: { outcomes: [{ result: { body } }] }, result: { body } } });
    const stored = { ...body, data: "sunny� �" };
    expect(updated).toMatchObject({ effects: { outcomes: [{ result: { body: stored } }] }, result: { body: stored } });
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

  it("refuses a hand-made cursor whose timestamp or id Postgres could not take, before querying", async () => {
    const { user } = await seedUser(db);
    const { operation } = await createOperation(db, { userId: user.id, tool: "pay", request, reason: "r", now: T0 });
    const cursorOf = (ts: string, id = "00000000-0000-4000-8000-000000000000") => Buffer.from(JSON.stringify([ts, id])).toString("base64url");
    for (const ts of [
      "1", // Date.parse reads it (as 2001); Postgres does not
      "2026",
      "0000-01-01T00:00:00.000Z", // year 0: Postgres has none
      "-000001-12-31T23:59:59.999Z",
      "+010000-01-01T00:00:00.000Z",
      "2026-12-13T10:00:00Z",
      "2026-12-13T10:00:00.000+00:00",
      "2026-12-13 10:00:00.000Z",
      "2026-02-30T00:00:00.000Z",
    ]) {
      await expect(listOperations(db, { userId: user.id, cursor: cursorOf(ts) }), ts).rejects.toMatchObject({ code: "invalid_cursor" });
    }
    for (const id of ["", "op\u0000", "x".repeat(101), "a b"]) {
      await expect(listOperations(db, { userId: user.id, cursor: cursorOf(T0.toISOString(), id) }), JSON.stringify(id)).rejects.toMatchObject({ code: "invalid_cursor" });
    }
    // The ends of the range toISOString and Postgres share are fine.
    expect((await listOperations(db, { userId: user.id, cursor: cursorOf("0001-01-01T00:00:00.000Z") })).items).toEqual([]);
    expect((await listOperations(db, { userId: user.id, cursor: cursorOf("9999-12-31T23:59:59.999Z") })).items.map((o) => o.id)).toEqual([operation.id]);
  });

  it("answers invalid_cursor when Postgres still refuses the cursor's timestamp (22007, 22008)", async () => {
    const refusing = (code: string) =>
      ({
        kind: "pglite",
        inTransaction: false,
        query: async () => {
          throw Object.assign(new Error("date/time input refused"), { code });
        },
      }) as unknown as Db;
    const cursor = Buffer.from(JSON.stringify([T0.toISOString(), "op-1"])).toString("base64url");
    for (const code of ["22007", "22008"]) {
      await expect(listOperations(refusing(code), { userId: "u", cursor }), code).rejects.toMatchObject({ code: "invalid_cursor" });
    }
    // Without a cursor such an error is not the caller's: it passes through, as does any other error.
    await expect(listOperations(refusing("22008"), { userId: "u" })).rejects.toMatchObject({ code: "22008" });
    await expect(listOperations(refusing("57P01"), { userId: "u", cursor })).rejects.toMatchObject({ code: "57P01" });
  });
});
