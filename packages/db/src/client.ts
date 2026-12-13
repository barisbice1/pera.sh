// Adapted from pera-wallet@09cf7f73:packages/db/src/client.ts
// Changed: transactions (Tx), exec() for migration scripts, explicit openDb() with in-memory PGlite, a lock
// on persistent PGlite directories, and identical jsonb parameter handling in both drivers.
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { PGlite, Transaction as PGliteTransaction } from "@electric-sql/pglite";
import postgres from "postgres";
import { childLogger, PeraError, repoRoot } from "@pera/core";
import { lockPgliteDir } from "./pglite-lock";
import { jsonParam } from "./rows";

const log = childLogger("db");

export type DbKind = "postgres" | "pglite";
export type Row = Record<string, unknown>;

/** What repositories use: `$1`-style parameters, rows as plain objects. */
export interface Queryable {
  readonly kind: DbKind;
  /** Runs one statement with `$n` parameters. */
  query<T = Row>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  /** Runs a parameterless script, which may hold several statements (migrations). */
  exec(sql: string): Promise<void>;
}

/** A connection inside BEGIN … COMMIT. The brand keeps a Db from being passed where a transaction is required. */
export interface Tx extends Queryable {
  readonly inTransaction: true;
}

export interface Db extends Queryable {
  readonly inTransaction: false;
  /**
   * Runs fn in one transaction: COMMIT when it resolves, ROLLBACK when it throws. Inside fn use only the
   * Tx: on PGlite (one connection) a query through the outer Db waits for the transaction and deadlocks.
   * A failed statement aborts the transaction even if fn catches the error.
   */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type DbOrTx = Db | Tx;

export interface OpenDbOptions {
  /** Postgres connection string. Unset: PGlite. */
  url?: string;
  /** PGlite data directory (locked to this instance while open); unset = in memory. Ignored when url is set. */
  pglite?: { dir?: string };
}

/**
 * postgres.js JSON.stringify()s every json/jsonb parameter, so JSON text would be stored as a JSON string,
 * while PGlite passes strings through as JSON text. Repositories send JSON text (jsonParam); this override
 * gives postgres.js PGlite's behaviour, so the same `$n::jsonb` code is correct on both.
 */
const JSON_TYPE = {
  to: 3802,
  from: [114, 3802],
  serialize: (value: unknown): string => (typeof value === "string" ? value : (jsonParam(value) ?? "null")),
  parse: (raw: string): unknown => JSON.parse(raw),
};

export async function openDb(opts: OpenDbOptions = {}): Promise<Db> {
  return opts.url ? openPostgres(opts.url) : openPglite(opts.pglite?.dir);
}

let shared: Promise<Db> | undefined;

/**
 * Process-wide database for the apps: `DATABASE_URL` → Postgres; otherwise PGlite under `<repo>/data/pglite`
 * so local development needs no daemon. Only one process can hold that directory (db_locked otherwise), so
 * a second process such as the relayer needs DATABASE_URL. The API runs migrate() once at startup; the
 * relayer's restricted role cannot.
 */
export function getDb(): Promise<Db> {
  if (!shared) {
    const url = process.env.DATABASE_URL;
    const opening = openDb(url ? { url } : { pglite: { dir: path.join(repoRoot(), "data", "pglite") } });
    shared = opening;
    // A failed open is not cached; the next call retries. Only clear our own promise, not a newer one.
    opening.catch(() => {
      if (shared === opening) shared = undefined;
    });
  }
  return shared;
}

/** Closes the getDb() database (graceful shutdown, tests). A database that failed to open needs no closing. */
export async function closeDb(): Promise<void> {
  const current = shared;
  shared = undefined;
  const db = current ? await current.catch(() => undefined) : undefined;
  if (db) await db.close();
}

type PostgresSession = postgres.Sql<{ json: unknown }> | postgres.TransactionSql<{ json: unknown }>;

function postgresQueryable(session: PostgresSession): Queryable {
  return {
    kind: "postgres",
    // unsafe() with parameters uses the extended protocol (one statement); spread drops the RowList extras.
    query: async <T = Row>(sql: string, params: readonly unknown[] = []) => [...(await session.unsafe(sql, params as never[]))] as T[],
    // Without parameters postgres.js uses the simple protocol, which accepts several statements.
    exec: async (sql: string) => {
      await session.unsafe(sql);
    },
  };
}

async function openPostgres(url: string): Promise<Db> {
  const sql = postgres(url, {
    max: 10,
    idle_timeout: 30,
    connect_timeout: 15,
    onnotice: () => undefined,
    types: { json: JSON_TYPE },
    // PGlite binds undefined as NULL; postgres.js would throw UNDEFINED_VALUE.
    transform: { undefined: null },
  });
  try {
    await sql.unsafe("select 1");
  } catch (e) {
    await sql.end({ timeout: 1 }).catch(() => undefined);
    throw new PeraError("db_unavailable", `cannot connect to Postgres at ${safeHost(url)}`, { cause: e });
  }
  log.info({ host: safeHost(url) }, "connected to postgres");
  return {
    ...postgresQueryable(sql),
    inTransaction: false,
    transaction: async <T>(fn: (tx: Tx) => Promise<T>) =>
      (await sql.begin((t) => fn({ ...postgresQueryable(t), inTransaction: true }))) as T,
    close: () => sql.end({ timeout: 5 }),
  };
}

function pgliteQueryable(session: PGlite | PGliteTransaction): Queryable {
  return {
    kind: "pglite",
    query: async <T = Row>(sql: string, params: readonly unknown[] = []) => (await session.query<T>(sql, [...params])).rows,
    exec: async (sql: string) => {
      await session.exec(sql);
    },
  };
}

async function openPglite(dir: string | undefined): Promise<Db> {
  // Loaded lazily so deployments on Postgres never load the WASM build.
  const { PGlite } = await import("@electric-sql/pglite");
  let unlock: (() => void) | undefined;
  if (dir) {
    mkdirSync(dir, { recursive: true });
    unlock = lockPgliteDir(dir);
  }
  const pg = dir ? new PGlite(dir) : new PGlite();
  try {
    await pg.waitReady;
  } catch (e) {
    unlock?.();
    throw e;
  }
  if (dir) log.info({ dir }, "using embedded PGlite (set DATABASE_URL for Postgres)");
  return {
    ...pgliteQueryable(pg),
    inTransaction: false,
    transaction: <T>(fn: (tx: Tx) => Promise<T>) => pg.transaction((t) => fn({ ...pgliteQueryable(t), inTransaction: true })),
    close: async () => {
      try {
        await pg.close();
      } finally {
        unlock?.();
      }
    },
  };
}

/** Host for logs; the URL itself carries credentials and is never logged. */
function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "?";
  }
}
