import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openTestDb, rejection, TEST_DB_TIMEOUT_MS } from "../testing";
import { closeDb, getDb, openDb, type Db } from "./client";
import { advisoryXactLock, inTransaction } from "./lock";
import { constraintName, isUniqueViolation, iso, jsonParam, sqlState, timeParam, amountParam } from "./rows";

let db: Db;
beforeAll(async () => {
  db = await openDb();
  await db.exec(`
    create table t (id text primary key, j jsonb, ts timestamptz(3), n numeric(39, 0), big bigint);
    create table u (id text primary key);
  `);
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => {
  await db.close();
});

describe("openDb (in-memory PGlite)", () => {
  it("runs parameterised queries and multi-statement scripts", async () => {
    expect(db.kind).toBe("pglite");
    expect(db.inTransaction).toBe(false);
    await db.exec("insert into u values ('a'); insert into u values ('b');");
    const rows = await db.query<{ id: string }>("select id from u where id = any($1::text[]) order by id", [["a", "b", "c"]]);
    expect(rows).toEqual([{ id: "a" }, { id: "b" }]);
  });

  it("commits a transaction that resolves and rolls back one that throws", async () => {
    const out = await db.transaction(async (tx) => {
      expect(tx.inTransaction).toBe(true);
      await tx.query("insert into u values ($1)", ["commit-me"]);
      return 42;
    });
    expect(out).toBe(42);
    await expect(
      db.transaction(async (tx) => {
        await tx.query("insert into u values ($1)", ["roll-me-back"]);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const ids = (await db.query<{ id: string }>("select id from u where id in ('commit-me', 'roll-me-back')")).map((r) => r.id);
    expect(ids).toEqual(["commit-me"]);
  });

  it("inTransaction reuses the caller's transaction instead of opening a new one", async () => {
    await expect(
      db.transaction(async (tx) => {
        await inTransaction(tx, (inner) => inner.query("insert into u values ('nested')"));
        throw new Error("outer fails");
      }),
    ).rejects.toThrow("outer fails");
    expect(await db.query("select 1 from u where id = 'nested'")).toHaveLength(0);
    await inTransaction(db, (tx) => tx.query("insert into u values ('own-tx')"));
    expect(await db.query("select 1 from u where id = 'own-tx'")).toHaveLength(1);
  });

  it("takes transaction-scoped advisory locks (re-entrant)", async () => {
    await db.transaction(async (tx) => {
      await advisoryXactLock(tx, "spend:someone");
      await advisoryXactLock(tx, "spend:someone");
      const held = await tx.query<{ n: number }>("select count(*)::int as n from pg_locks where locktype = 'advisory' and granted");
      expect(held[0]!.n).toBeGreaterThanOrEqual(1);
    });
    const after = await db.query<{ n: number }>("select count(*)::int as n from pg_locks where locktype = 'advisory'");
    expect(after[0]!.n).toBe(0);
  });
});

describe("value round trips", () => {
  it("stores JSON text as jsonb and reads objects back, whatever the top-level type", async () => {
    const values: unknown[] = [
      { a: 1, nested: { list: [true, "x", null] }, big: 12345678901234567890n },
      [true, false],
      [new Date("2026-12-13T10:00:00.000Z").toISOString()],
      "a top-level string",
      12.5,
    ];
    for (const [i, v] of values.entries()) {
      await db.query("insert into t (id, j) values ($1, $2::jsonb)", [`json-${i}`, jsonParam(v)]);
    }
    const rows = await db.query<{ id: string; j: unknown }>("select id, j from t where id like 'json-%' order by id");
    expect(rows.map((r) => r.j)).toEqual([
      { a: 1, nested: { list: [true, "x", null] }, big: "12345678901234567890" },
      [true, false],
      ["2026-12-13T10:00:00.000Z"],
      "a top-level string",
      12.5,
    ]);
    expect(jsonParam(undefined)).toBeNull();
    expect(jsonParam(null)).toBeNull();
  });

  it("keeps millisecond timestamps exact and i128-sized amounts as strings", async () => {
    const max = "170141183460469231731687303715884105727";
    await db.query("insert into t (id, ts, n, big) values ($1, $2, $3, $4)", ["vals", timeParam(new Date("2026-12-13T10:00:00.123Z")), amountParam(max), "42"]);
    const [row] = await db.query<{ ts: unknown; n: unknown; total: unknown }>("select ts, n, sum(n)::text as total from t where id = 'vals' group by ts, n");
    expect(row!.ts).toBeInstanceOf(Date);
    expect(iso(row!.ts)).toBe("2026-12-13T10:00:00.123Z");
    expect(row!.n).toBe(max);
    expect(row!.total).toBe(max);
  });

  it("rejects malformed timestamps and amounts before they reach SQL", () => {
    expect(() => timeParam("not a date")).toThrow(expect.objectContaining({ code: "invalid_timestamp" }));
    expect(() => amountParam("-1")).toThrow(expect.objectContaining({ code: "invalid_amount" }));
    expect(() => amountParam("1.5")).toThrow(expect.objectContaining({ code: "invalid_amount" }));
    expect(() => amountParam("01")).toThrow(expect.objectContaining({ code: "invalid_amount" }));
    expect(amountParam(10n)).toBe("10");
  });

  it("exposes SQLSTATE and constraint names of driver errors", async () => {
    await db.query("insert into u values ('dup')");
    const e = await rejection(db.query("insert into u values ('dup')"));
    expect(sqlState(e)).toBe("23505");
    expect(isUniqueViolation(e)).toBe(true);
    expect(constraintName(e)).toBe("u_pkey");
    expect(sqlState(new Error("plain"))).toBeUndefined();
    expect(sqlState(Object.assign(new Error("app error"), { code: "invalid_amount" }))).toBeUndefined();
  });
});

describe("persistent PGlite", { timeout: TEST_DB_TIMEOUT_MS }, () => {
  it("keeps data in its directory across reopen", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pera-db-"));
    try {
      const first = await openDb({ pglite: { dir: path.join(dir, "pg") } });
      await first.exec("create table kept (v text); insert into kept values ('still here');");
      await first.close();
      const second = await openDb({ pglite: { dir: path.join(dir, "pg") } });
      expect(await second.query("select v from kept")).toEqual([{ v: "still here" }]);
      await second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // PGlite itself lets two instances open one directory, and they silently diverge.
  it("refuses a second opener of the same directory until the first closes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pera-db-"));
    const pgDir = path.join(dir, "pg");
    try {
      const first = await openDb({ pglite: { dir: pgDir } });
      expect(readFileSync(`${pgDir}.lock`, "utf8")).toBe(String(process.pid));
      await expect(openDb({ pglite: { dir: pgDir } })).rejects.toMatchObject({ code: "db_locked", details: { pid: process.pid } });
      await expect(openDb({ pglite: { dir: `${pgDir}/` } })).rejects.toMatchObject({ code: "db_locked" });
      await first.close();
      expect(existsSync(`${pgDir}.lock`)).toBe(false);
      const second = await openDb({ pglite: { dir: pgDir } });
      await second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes over the lock of a process that is gone", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pera-db-"));
    const pgDir = path.join(dir, "pg");
    try {
      writeFileSync(`${pgDir}.lock`, "2147483646"); // no such pid
      const db = await openDb({ pglite: { dir: pgDir } });
      expect(readFileSync(`${pgDir}.lock`, "utf8")).toBe(String(process.pid));
      await db.close();
      writeFileSync(`${pgDir}.lock`, "not a pid");
      await (await openDb({ pglite: { dir: pgDir } })).close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("getDb", () => {
  const saved = process.env.DATABASE_URL;
  afterAll(() => {
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  });

  it("connects to DATABASE_URL, retries after a failure and never echoes credentials", async () => {
    process.env.DATABASE_URL = "postgres://pera:hunter2-not-real@127.0.0.1:1/pera"; // refused at once, no network
    const first = getDb();
    const e = await rejection(first);
    expect(e).toMatchObject({ code: "db_unavailable", message: "cannot connect to Postgres at 127.0.0.1:1" });
    expect(JSON.stringify({ message: (e as Error).message, details: (e as { details?: unknown }).details })).not.toContain("hunter2");
    const second = getDb();
    expect(second).not.toBe(first);
    await closeDb(); // the failed open needs no closing and does not throw
    await rejection(second);
    const third = getDb();
    expect(third).not.toBe(second);
    await rejection(third);
  });
});

describe("openTestDb", { timeout: TEST_DB_TIMEOUT_MS }, () => {
  it("returns a migrated database", async () => {
    const t = await openTestDb();
    try {
      const rows = await t.query<{ id: string }>("select id from schema_migrations order by id");
      expect(rows.map((r) => r.id)).toContain("0001_init");
    } finally {
      await t.close();
    }
  });
});
