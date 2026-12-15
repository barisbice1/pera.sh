import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HORIZON_URL, isPeraError, PeraError, RPC_URL } from "@pera/core";
import type { Db } from "@pera/db";
import { openTestDb, TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import { FakePrivyGateway } from "@pera/privy/testing";
import { resetStellar, stellarEndpoints } from "@pera/stellar";
import { isGuardedFetch } from "@pera/x402";
import { StrKey } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeAppContext, createAppContext } from "./app-context";
import { systemClock, type AppContext } from "./context";
import { parseApiEnv } from "./env";

const ROUTER = StrKey.encodeContract(Buffer.alloc(32, 0x11));
const AGGREGATOR = StrKey.encodeContract(Buffer.alloc(32, 0x22));

const tempDirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pera-app-context-"));
  tempDirs.push(dir);
  return dir;
};

/** A Db whose every query fails, recording whether it was closed. */
function brokenDb(): Db & { closed: boolean } {
  const fail = async (): Promise<never> => {
    throw new PeraError("db_unavailable", "database unreachable");
  };
  const db = {
    closed: false,
    query: fail,
    exec: fail,
    transaction: fail,
    async close() {
      db.closed = true;
    },
  };
  return db as unknown as Db & { closed: boolean };
}

describe("createAppContext", () => {
  afterEach(() => {
    resetStellar();
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it(
    "builds the context from the environment over a migrated database",
    async () => {
      const db = await openTestDb();
      const env = parseApiEnv({ NODE_ENV: "test", LOG_LEVEL: "warn" });
      const privy = new FakePrivyGateway();
      const ctx = await createAppContext(env, { privy, db });
      try {
        expect(ctx.env).toBe(env);
        expect(ctx.db).toBe(db);
        expect(ctx.privy).toBe(privy);
        expect(ctx.clock).toBe(systemClock);
        expect(ctx.log.level).toBe("warn");
        expect(ctx.soroswap).toBeNull();
        expect(ctx.registry).toMatchObject({ soroswapRouter: null, soroswapAggregator: null });
        expect(isGuardedFetch(ctx.payFetch)).toBe(true);
        expect(ctx.x402Rpc).toEqual({ url: RPC_URL, horizonUrl: HORIZON_URL });
        expect(typeof ctx.stellar.submit).toBe("function");
        // migrate() ran: the schema is there.
        expect(await db.query("select count(*)::int as n from events")).toEqual([{ n: 0 }]);
      } finally {
        await closeAppContext(ctx);
      }
      await expect(db.query("select 1")).rejects.toThrow();
    },
    TEST_DB_TIMEOUT_MS,
  );

  it(
    "builds the Soroswap client and registry entries from the deploy-time ids",
    async () => {
      const env = parseApiEnv({ NODE_ENV: "test", SOROSWAP_API_KEY: "sk_test_key", SOROSWAP_ROUTER_ID: ROUTER, SOROSWAP_AGGREGATOR_ID: AGGREGATOR });
      const ctx = await createAppContext(env, { privy: new FakePrivyGateway(), db: await openTestDb() });
      try {
        expect(ctx.soroswap).not.toBeNull();
        expect(ctx.registry).toMatchObject({ soroswapRouter: ROUTER, soroswapAggregator: AGGREGATOR });
      } finally {
        await closeAppContext(ctx);
      }
    },
    TEST_DB_TIMEOUT_MS,
  );

  it(
    "points Stellar and x402 at configured endpoints, and leaves the testnet defaults otherwise",
    async () => {
      const env = parseApiEnv({ NODE_ENV: "test", STELLAR_RPC_URL: "http://127.0.0.1:8000/rpc", STELLAR_HORIZON_URL: "http://127.0.0.1:8001" });
      const ctx = await createAppContext(env, { privy: new FakePrivyGateway(), db: await openTestDb() });
      try {
        expect(ctx.x402Rpc).toEqual({ url: "http://127.0.0.1:8000/rpc", horizonUrl: "http://127.0.0.1:8001" });
        expect(stellarEndpoints()).toMatchObject({ rpcUrl: "http://127.0.0.1:8000/rpc", horizonUrl: "http://127.0.0.1:8001" });
      } finally {
        await closeAppContext(ctx);
      }

      resetStellar();
      const onlyRpc = await createAppContext(parseApiEnv({ NODE_ENV: "test", STELLAR_RPC_URL: "http://127.0.0.1:8000/rpc" }), {
        privy: new FakePrivyGateway(),
        db: await openTestDb(),
      });
      try {
        expect(onlyRpc.x402Rpc).toEqual({ url: "http://127.0.0.1:8000/rpc", horizonUrl: HORIZON_URL });
      } finally {
        await closeAppContext(onlyRpc);
      }
    },
    TEST_DB_TIMEOUT_MS,
  );

  it(
    "opens PGlite in the given directory when DATABASE_URL is unset",
    async () => {
      const dir = path.join(tempDir(), "pglite");
      const ctx = await createAppContext(parseApiEnv({ NODE_ENV: "test" }), { privy: new FakePrivyGateway(), pgliteDir: dir });
      try {
        expect(readdirSync(dir).length).toBeGreaterThan(0);
        expect(await ctx.db.query("select count(*)::int as n from users")).toEqual([{ n: 0 }]);
      } finally {
        await closeAppContext(ctx);
      }
    },
    TEST_DB_TIMEOUT_MS,
  );

  it("fails on missing Privy settings before it opens the database", async () => {
    vi.stubEnv("PRIVY_APP_ID", "");
    const dir = path.join(tempDir(), "pglite");
    let err: unknown;
    try {
      await createAppContext(parseApiEnv({ NODE_ENV: "test" }), { pgliteDir: dir });
    } catch (e) {
      err = e;
    }
    expect(isPeraError(err) && err.code).toBe("invalid_env");
    expect((err as Error).message).toContain("PRIVY_APP_ID");
    expect(existsSync(dir)).toBe(false);
  });

  it("closes the database when migration fails", async () => {
    const db = brokenDb();
    await expect(createAppContext(parseApiEnv({ NODE_ENV: "test" }), { privy: new FakePrivyGateway(), db })).rejects.toMatchObject({ code: "db_unavailable" });
    expect(db.closed).toBe(true);
  });
});

describe("closeAppContext", () => {
  it("closes the database even when the pay fetch fails to close", async () => {
    const db = brokenDb();
    const ctx = { db, payFetch: { close: async () => Promise.reject(new Error("pool stuck")) } } as unknown as AppContext;
    await expect(closeAppContext(ctx)).rejects.toThrow("pool stuck");
    expect(db.closed).toBe(true);
  });
});
