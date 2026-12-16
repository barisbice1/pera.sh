// Real Postgres through postgres.js: the advisory locks under true concurrency, and the same repository
// code as the PGlite tests. Runs only when TEST_DATABASE_URL is set (CI's Postgres service); each run
// works in its own schema and drops it afterwards.
import { createHash, randomUUID } from "node:crypto";
import { USDC, XLM_SAC } from "@pera/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomGAddress, rejection, seedAgentToken, seedOperation, seedUser, TEST_DB_TIMEOUT_MS } from "../testing";
import { openDb, type Db, type Tx } from "./client";
import { migrate } from "./migrate";
import { createApproval, MAX_PENDING_APPROVALS, transitionApproval } from "./repos/approvals";
import { createGrantDraft, getCurrentGrant, listGrants, markGrantRecorded } from "./repos/grants";
import { createOperation, listOperations, updateOperation } from "./repos/operations";
import { insertPolicy } from "./repos/policies";
import { reserveSpend, rollingUsage, settleSpend, SPEND_WINDOW_MS, usageSince, withSpendLock } from "./repos/spend-ledger";
import { bootstrapUser, ensureWallet } from "./repos/users";
import { insertEvent, listEvents } from "./repos/events";
import { createAgentToken, findAgentTokenBySecret, listAgentTokens, listAgentTokensByIds, revokeAgentToken } from "./repos/agent-tokens";
import { createApprovedOnlyTransfer, getBridgeTransfer, markTransferBurned, recordMintSent } from "./repos/bridge-transfers";
import { constraintName, jsonParam, sqlState } from "./rows";

const url = process.env.TEST_DATABASE_URL;

/** The same URL with search_path as a startup parameter, so every pooled connection works in `schema`. */
function inSchema(base: string, schema: string): string {
  const u = new URL(base);
  u.searchParams.set("search_path", schema);
  return u.toString();
}

const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const CAP = 5n * 10_000_000n; // 5 USDC daily
const AMOUNT = 10_000_000n; // 1 USDC per call

describe.skipIf(!url)("Postgres via postgres.js (TEST_DATABASE_URL)", () => {
  const schema = `pera_db_test_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  let admin: Db | undefined;
  let db: Db;

  beforeAll(async () => {
    admin = await openDb({ url: url! });
    await admin.exec(`create schema ${schema}`);
    db = await openDb({ url: inSchema(url!, schema) });
    await migrate(db);
    // Open the whole pool so the races below really run on separate connections.
    await Promise.all(Array.from({ length: 10 }, () => db.query("select pg_sleep(0.05)")));
  }, TEST_DB_TIMEOUT_MS);

  afterAll(async () => {
    await db?.close();
    if (admin) {
      await admin.exec(`drop schema if exists ${schema} cascade`);
      await admin.close();
    }
  }, TEST_DB_TIMEOUT_MS);

  /** One paid call: check the rolling usage against the cap, then reserve. */
  async function payWithinCap(userId: string, opts: { locked: boolean }): Promise<boolean> {
    const op = await seedOperation(db, { userId });
    const decide = async (tx: Tx, usage: Record<string, string>) => {
      await tx.query("select pg_sleep(0.2)"); // widen the window between the check and the reservation
      if (BigInt(usage[USDC.sac] ?? "0") + AMOUNT > CAP) return false;
      await reserveSpend(tx, { userId, operationId: op.id, rows: [{ asset: USDC.sac, amount: AMOUNT }] });
      return true;
    };
    if (opts.locked) return withSpendLock(db, { userId }, decide);
    // Control: usage read before any lock is taken (reserveSpend still locks, too late).
    return db.transaction(async (tx) => decide(tx, await rollingUsage(tx, userId)));
  }

  it("works in its own schema and migrates idempotently", async () => {
    expect(db.kind).toBe("postgres");
    expect((await db.query<{ s: string }>("select current_schema() as s"))[0]!.s).toBe(schema);
    expect(await migrate(db)).toEqual({ applied: [] });
  });

  it("10 concurrent reservations under the spend lock never exceed the daily cap", async () => {
    const { user } = await seedUser(db);
    const results = await Promise.all(Array.from({ length: 10 }, () => payWithinCap(user.id, { locked: true })));
    expect(results.filter(Boolean)).toHaveLength(5);
    const usage = await usageSince(db, user.id, new Date(Date.now() - SPEND_WINDOW_MS));
    expect(usage).toEqual({ [USDC.sac]: CAP.toString() });
  });

  it("the spend lock is per user: one user's critical sections never overlap, two users' do", async () => {
    const { user: a } = await seedUser(db);
    const { user: b } = await seedUser(db);
    const sections: Record<string, { start: number; end: number }[]> = { [a.id]: [], [b.id]: [] };
    await Promise.all(
      [a, a, b, b].map((u) =>
        withSpendLock(db, { userId: u.id }, async (tx) => {
          const start = Date.now();
          await tx.query("select pg_sleep(0.3)");
          sections[u.id]!.push({ start, end: Date.now() });
        }),
      ),
    );
    const overlap = (x: { start: number; end: number }, y: { start: number; end: number }) => x.start < y.end && y.start < x.end;
    const [a1, a2] = sections[a.id]!;
    const [b1, b2] = sections[b.id]!;
    expect(overlap(a1!, a2!) || overlap(b1!, b2!)).toBe(false);
    expect([a1, a2].some((x) => [b1, b2].some((y) => overlap(x!, y!)))).toBe(true);
  });

  it("control: checking usage before taking the lock overspends", async () => {
    const { user } = await seedUser(db);
    const results = await Promise.all(Array.from({ length: 10 }, () => payWithinCap(user.id, { locked: false })));
    expect(results.filter(Boolean).length).toBeGreaterThan(5);
  });

  it(`never opens more than ${MAX_PENDING_APPROVALS} approvals for concurrent requests`, async () => {
    const { user } = await seedUser(db);
    const ops = await Promise.all(Array.from({ length: 12 }, () => seedOperation(db, { userId: user.id })));
    const results = await Promise.allSettled(ops.map((op) => createApproval(db, { userId: user.id, operationId: op.id, card: { n: 1 } })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(MAX_PENDING_APPROVALS);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "too_many_pending" });
  });

  it("allocates distinct policy versions for concurrent saves", async () => {
    const { user } = await seedUser(db);
    const saved = await Promise.all(Array.from({ length: 6 }, (_, i) => insertPolicy(db, { userId: user.id, rules: { i } })));
    expect(saved.map((p) => p.version).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("leaves exactly one live grant when two drafts are recorded concurrently", async () => {
    const { user } = await seedUser(db);
    const drafts = await Promise.all(
      ["a", "b"].map((tag) =>
        createGrantDraft(db, { userId: user.id, rules: { tag }, rulesHash: hex(tag + user.id), signerId: "kq", expiresAt: new Date(Date.now() + 86_400_000) }),
      ),
    );
    const recorded = await Promise.all(drafts.map((d, i) => markGrantRecorded(db, { id: d.id, userId: user.id, manageDataTx: hex(`tx${i}${user.id}`) })));
    expect(recorded.every((r) => r !== null)).toBe(true);
    const grants = await listGrants(db, user.id);
    expect(grants.filter((g) => g.status === "recorded")).toHaveLength(1);
    expect(grants.filter((g) => g.status === "ended").map((g) => g.endReason)).toEqual(["replaced"]);
    expect((await getCurrentGrant(db, user.id))?.status).toBe("recorded");
  });

  it("records a sent mint once when the same hash is written from concurrent connections", async () => {
    const { user } = await seedUser(db);
    const op = await seedOperation(db, { userId: user.id, tool: "bridge", request: { amount: "1" } });
    await createApprovedOnlyTransfer(db, { userId: user.id, operationId: op.id, amount: 10_000_000n, approveTx: "a".repeat(64) });
    await markTransferBurned(db, { userId: user.id, operationId: op.id, burnTx: "b".repeat(64), mintRecipient: `0x${"0".repeat(24)}${"ab".repeat(20)}`, destDomain: 6 });
    const tx1 = `0x${"01".repeat(32)}`;
    const tx2 = `0x${"02".repeat(32)}`;
    const results = await Promise.all(Array.from({ length: 6 }, () => recordMintSent(db, { userId: user.id, operationId: op.id, txHash: tx1 })));
    expect(results.every((r) => r !== null)).toBe(true);
    expect((await recordMintSent(db, { userId: user.id, operationId: op.id, txHash: tx2 }))?.mintTxsSent).toEqual([tx1, tx2]);
    expect((await getBridgeTransfer(db, user.id, op.id))?.mintTxsSent).toEqual([tx1, tx2]);
  });

  it("creates one operation for concurrent repeats of a client_request_id", async () => {
    const { user } = await seedUser(db);
    const { token } = await seedAgentToken(db, user.id);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => createOperation(db, { userId: user.id, tokenId: token.id, clientRequestId: "same", tool: "pay", request: { a: 1 }, reason: "r" })),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.operation.id)).size).toBe(1);
  });

  describe("driver parity", () => {
    it("round-trips jsonb, timestamps, i128 amounts and arrays", async () => {
      const { user } = await seedUser(db);
      // text[] comes back as a string array (postgres.js parses the array types it fetches on connect).
      const [arrays] = await db.query<{ empty: unknown; two: unknown }>("select '{}'::text[] as empty, array['a', 'b,c']::text[] as two");
      expect(arrays).toEqual({ empty: [], two: ["a", "b,c"] });
      const ts = new Date("2026-12-13T10:00:00.123Z");
      const payload = { nested: { list: [true, false, null, "ş"] }, big: 2n ** 100n, n: 1.5 };
      await insertEvent(db, { userId: user.id, type: "parity", payload, ts });
      const [event] = await listEvents(db, { userId: user.id });
      expect(event).toMatchObject({ ts: ts.toISOString(), payload: { nested: { list: [true, false, null, "ş"] }, big: (2n ** 100n).toString(), n: 1.5 } });

      const [raw] = await db.query<{ j: unknown }>("select $1::jsonb as j", [jsonParam("a top-level string")]);
      expect(raw!.j).toBe("a top-level string");

      const op = await seedOperation(db, { userId: user.id });
      const big = 2n ** 126n;
      await db.transaction((tx) => reserveSpend(tx, { userId: user.id, operationId: op.id, rows: [{ asset: USDC.sac, amount: big }, { asset: XLM_SAC, amount: 1n }] }));
      expect(await usageSince(db, user.id, new Date(Date.now() - SPEND_WINDOW_MS))).toEqual({ [USDC.sac]: big.toString(), [XLM_SAC]: "1" });
      expect(await settleSpend(db, { userId: user.id, operationId: op.id, from: ["reserved"] })).toHaveLength(2);

      const a = await createAgentToken(db, { userId: user.id, name: "a" });
      const b = await createAgentToken(db, { userId: user.id, name: "b" });
      expect((await listAgentTokensByIds(db, user.id, [a.token.id, b.token.id])).map((t) => t.name).sort()).toEqual(["a", "b"]);
      expect(await listAgentTokensByIds(db, user.id, [])).toEqual([]);
      expect((await findAgentTokenBySecret(db, a.secret))?.id).toBe(a.token.id);
      await revokeAgentToken(db, { userId: user.id, id: b.token.id });
      expect((await listAgentTokens(db, user.id, { activeOnly: true })).map((t) => t.name)).toEqual(["a"]);
      expect(await listAgentTokens(db, user.id, { activeOnly: false })).toHaveLength(2);
    });

    it("pages operations with the keyset cursor and updates jsonb fields", async () => {
      const { user } = await seedUser(db);
      const base = new Date("2026-12-13T10:00:00.000Z").getTime();
      for (let i = 0; i < 5; i++) {
        const { operation } = await createOperation(db, { userId: user.id, tool: "pay", request: { i }, reason: "r", now: new Date(base + Math.floor(i / 2)) });
        await updateOperation(db, { id: operation.id, userId: user.id, patch: { verdict: "allow", effects: { outflows: [{ amount: 10n }] } } });
      }
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof listOperations>> = await listOperations(db, { userId: user.id, cursor, limit: 2 });
        seen.push(...page.items.map((o) => o.id));
        expect(page.items.every((o) => (o.effects as { outflows: { amount: string }[] }).outflows[0]!.amount === "10")).toBe(true);
        cursor = page.nextCursor;
      } while (cursor);
      expect(new Set(seen).size).toBe(5);
    });

    it("maps errors, rolls back failed transactions and keeps approvals compare-and-set", async () => {
      const { user } = await seedUser(db);
      const { user: other } = await seedUser(db);
      const address = randomGAddress();
      await bootstrapUser(db, { privyUserId: `did:privy:${randomUUID()}`, wallet: { address, privyWalletId: `w-${randomUUID()}` } });
      const { user: late } = await seedUser(db, { wallet: false });
      await expect(ensureWallet(db, { userId: late.id, address, privyWalletId: `w-${randomUUID()}` })).rejects.toMatchObject({
        code: "wallet_conflict",
        details: { constraint: "wallets_address_key" },
      });

      const dup = await rejection(db.query("insert into users (id, privy_user_id) values ($1, $2)", [user.id, "did:privy:dup"]));
      expect(sqlState(dup)).toBe("23505");
      expect(constraintName(dup)).toBe("users_pkey");
      expect(sqlState(await rejection(db.query("insert into users (id, privy_user_id) values ($1, '')", [randomUUID()])))).toBe("23514");
      const op = await seedOperation(db, { userId: user.id });
      expect(sqlState(await rejection(createApproval(db, { userId: other.id, operationId: op.id, card: {} })))).toBe("23503");

      await expect(
        db.transaction(async (tx) => {
          await insertPolicy(tx, { userId: user.id, rules: { rolled: "back" } });
          throw new Error("abort");
        }),
      ).rejects.toThrow("abort");
      expect(await db.query("select 1 from policies where user_id = $1", [user.id])).toHaveLength(0);

      const approval = await createApproval(db, { userId: user.id, operationId: op.id, card: { amount: "1" } });
      expect(await transitionApproval(db, { id: approval.id, userId: other.id, from: ["pending"], to: "rejected" })).toBeNull();
      const [x, y] = await Promise.all([
        transitionApproval(db, { id: approval.id, userId: user.id, from: ["pending"], to: "preparing" }),
        transitionApproval(db, { id: approval.id, userId: user.id, from: ["pending"], to: "rejected" }),
      ]);
      expect([x, y].filter((r) => r !== null)).toHaveLength(1);
    });

    it("runs multi-statement scripts with exec", async () => {
      // A regular table in the test schema: the next query may run on another pooled connection, where a
      // temporary table would not exist.
      await db.exec("create table parity_exec (v int); insert into parity_exec values (1), (2);");
      expect(await db.query("select count(*)::int as n from parity_exec")).toEqual([{ n: 2 }]);
    });
  });
});
