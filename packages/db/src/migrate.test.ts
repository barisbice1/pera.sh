import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { rejection, seedOperation, seedUser, TEST_DB_TIMEOUT_MS } from "../testing";
import { openDb, type Db } from "./client";
import { migrate, MIGRATIONS_DIR, readMigrations } from "./migrate";
import { getBridgeTransfer } from "./repos/bridge-transfers";
import { sqlState } from "./rows";

const MIGRATIONS = ["0001_init", "0002_bridge_mint_txs_sent"];

const TABLES = [
  "agent_tokens",
  "approvals",
  "bridge_destinations",
  "bridge_transfers",
  "chain_txs",
  "events",
  "grants",
  "operations",
  "policies",
  "schema_migrations",
  "settings",
  "spend_ledger",
  "users",
  "wallets",
];

const opened: Db[] = [];
const dirs: string[] = [];
async function freshDb(): Promise<Db> {
  const db = await openDb();
  opened.push(db);
  return db;
}
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "pera-migrations-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(opened.splice(0).map((db) => db.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Every test opens a fresh database, so each one gets the start-up allowance.
describe("migrate", { timeout: TEST_DB_TIMEOUT_MS }, () => {
  it("creates every table of plan 5.9 and records the migrations", async () => {
    const db = await freshDb();
    expect(await migrate(db)).toEqual({ applied: MIGRATIONS });
    const tables = await db.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' order by table_name",
    );
    expect(tables.map((t) => t.table_name)).toEqual(TABLES);
    const recorded = await db.query<{ id: string; checksum: string }>("select id, checksum from schema_migrations order by id");
    expect(recorded).toEqual(readMigrations().map((m) => ({ id: m.id, checksum: m.checksum })));
    expect(recorded.map((r) => r.id)).toEqual(MIGRATIONS);
  });

  it("is idempotent", async () => {
    const db = await freshDb();
    await migrate(db);
    expect(await migrate(db)).toEqual({ applied: [] });
    expect(await db.query("select id from schema_migrations")).toHaveLength(MIGRATIONS.length);
  });

  it("adds mint_txs_sent, empty, to transfers written before 0002", async () => {
    const dir = tempDir();
    copyFileSync(path.join(MIGRATIONS_DIR, "0001_init.sql"), path.join(dir, "0001_init.sql"));
    const db = await freshDb();
    await migrate(db, { dir });
    const { user } = await seedUser(db);
    const op = await seedOperation(db, { userId: user.id, tool: "bridge" });
    // Raw SQL: the repository already reads the 0002 column.
    await db.query("insert into bridge_transfers (operation_id, user_id, amount, approve_tx) values ($1, $2, 1, $3)", [op.id, user.id, "a".repeat(64)]);
    copyFileSync(path.join(MIGRATIONS_DIR, "0002_bridge_mint_txs_sent.sql"), path.join(dir, "0002_bridge_mint_txs_sent.sql"));
    expect(await migrate(db, { dir })).toEqual({ applied: ["0002_bridge_mint_txs_sent"] });
    expect(await getBridgeTransfer(db, user.id, op.id)).toMatchObject({ status: "approved_only", mintTxsSent: [] });
  });

  it("stores no key material: no secret, private, seed or *_enc column", async () => {
    const db = await freshDb();
    await migrate(db);
    const columns = await db.query<{ column_name: string }>("select column_name from information_schema.columns where table_schema = 'public'");
    const bad = columns.map((c) => c.column_name).filter((c) => /secret|private|seed|_enc$/i.test(c));
    expect(bad).toEqual([]);
  });

  it("applies files in numeric order and only the new ones", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "0002_second.sql"), "create table second (id int primary key references first (id));");
    writeFileSync(path.join(dir, "0001_first.sql"), "create table first (id int primary key);");
    writeFileSync(path.join(dir, "notes.md"), "not a migration");
    expect(readMigrations(dir).map((m) => m.id)).toEqual(["0001_first", "0002_second"]);
    const db = await freshDb();
    expect(await migrate(db, { dir })).toEqual({ applied: ["0001_first", "0002_second"] });
    writeFileSync(path.join(dir, "0003_third.sql"), "alter table second add column note text;");
    expect(await migrate(db, { dir })).toEqual({ applied: ["0003_third"] });
  });

  it("rolls back a failing migration completely and does not record it", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "0001_ok.sql"), "create table ok (id int);");
    writeFileSync(path.join(dir, "0002_bad.sql"), "create table half (id int); select * from does_not_exist;");
    const db = await freshDb();
    const e = await rejection(migrate(db, { dir }));
    expect(sqlState(e)).toBe("42P01");
    expect((await db.query<{ id: string }>("select id from schema_migrations")).map((r) => r.id)).toEqual(["0001_ok"]);
    expect(await db.query("select 1 from information_schema.tables where table_name = 'half'")).toHaveLength(0);
  });

  it("refuses to continue when an applied migration was edited", async () => {
    const dir = tempDir();
    copyFileSync(path.join(MIGRATIONS_DIR, "0001_init.sql"), path.join(dir, "0001_init.sql"));
    const db = await freshDb();
    await migrate(db, { dir });
    writeFileSync(path.join(dir, "0001_init.sql"), `${readFileSync(path.join(dir, "0001_init.sql"), "utf8")}\n-- edited\n`);
    await expect(migrate(db, { dir })).rejects.toMatchObject({ code: "migration_changed" });
  });

  it("treats CRLF line endings as the same file", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "0001_a.sql"), "create table a (id int);\ncreate table b (id int);\n");
    const lf = readMigrations(dir)[0]!.checksum;
    writeFileSync(path.join(dir, "0001_a.sql"), "create table a (id int);\r\ncreate table b (id int);\r\n");
    expect(readMigrations(dir)[0]!.checksum).toBe(lf);
  });
});
