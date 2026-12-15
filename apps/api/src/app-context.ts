/**
 * The production AppContext from the environment (plan 3, 5.10): Postgres or PGlite (migrated), the
 * Privy gateway (@pera/privy reads and validates its own variables, so pera's authorization key never
 * passes through this app), the real Stellar gateway, the contract registry, the Soroswap client (null
 * without a key), Iris, and the SSRF-guarded pay fetch.
 */
import path from "node:path";
import { logger, repoRoot } from "@pera/core";
import { createIrisClient } from "@pera/cctp";
import { migrate, openDb, type Db } from "@pera/db";
import { defaultRegistry } from "@pera/policy";
import { createPrivyGatewayFromEnv, type PrivyGateway } from "@pera/privy";
import { configureStellar, stellarEndpoints } from "@pera/stellar";
import { createSoroswapClient } from "@pera/swap";
import { createGuardedFetch } from "@pera/x402";
import { createStellarGateway, systemClock, type AppContext } from "./context";
import type { ApiEnv } from "./env";

/** 402 reads (plan 5.4 pay): 5 s and 64 KB. The paid request passes its own, longer timeout. */
export const PAY_FETCH_TIMEOUT_MS = 5_000;
export const PAY_FETCH_MAX_BODY_BYTES = 65_536;

/** Stand-ins for tests and tools; production passes none. */
export interface AppContextOverrides {
  /** Used instead of createPrivyGatewayFromEnv(). */
  privy?: PrivyGateway;
  /** An open database to migrate and use instead of opening one from DATABASE_URL. */
  db?: Db;
  /** PGlite directory when DATABASE_URL is unset (default <repo>/data/pglite). */
  pgliteDir?: string;
}

/**
 * Builds the context. Privy comes first, so a missing PRIVY_* variable fails before the database is
 * touched; anything that fails after the database opened closes it again.
 *
 * The logger is @pera/core's: its redaction (REDACT_PATHS) covers the Authorization header, Privy's
 * authorization context and key fields and any JWT handed to Privy, and child loggers inherit it.
 */
export async function createAppContext(env: ApiEnv, overrides: AppContextOverrides = {}): Promise<AppContext> {
  const log = logger.child({ name: "api" }, env.LOG_LEVEL ? { level: env.LOG_LEVEL } : {});
  const privy = overrides.privy ?? createPrivyGatewayFromEnv();

  // Only when asked: otherwise @pera/stellar keeps its public testnet endpoints.
  if (env.STELLAR_RPC_URL !== undefined || env.STELLAR_HORIZON_URL !== undefined) {
    configureStellar({
      ...(env.STELLAR_RPC_URL !== undefined ? { rpcUrl: env.STELLAR_RPC_URL } : {}),
      ...(env.STELLAR_HORIZON_URL !== undefined ? { horizonUrl: env.STELLAR_HORIZON_URL } : {}),
    });
  }

  const db =
    overrides.db ??
    (await openDb(env.DATABASE_URL ? { url: env.DATABASE_URL } : { pglite: { dir: overrides.pgliteDir ?? path.join(repoRoot(), "data", "pglite") } }));
  try {
    await migrate(db);
    const endpoints = stellarEndpoints();
    return {
      env,
      db,
      privy,
      stellar: createStellarGateway(),
      // Soroswap ids only from env (loaded at deploy time, plan 5.4); @pera/swap hard-codes none, so
      // without them the registry knows no Soroswap contract.
      registry: defaultRegistry({ soroswapRouter: env.SOROSWAP_ROUTER_ID ?? null, soroswapAggregator: env.SOROSWAP_AGGREGATOR_ID ?? null }),
      clock: systemClock,
      log,
      soroswap: env.SOROSWAP_API_KEY ? createSoroswapClient({ apiKey: env.SOROSWAP_API_KEY }) : null,
      iris: createIrisClient(),
      payFetch: createGuardedFetch({ timeoutMs: PAY_FETCH_TIMEOUT_MS, maxBodyBytes: PAY_FETCH_MAX_BODY_BYTES, allowHttpHost: env.payHttpHost }),
      x402Rpc: { url: endpoints.rpcUrl, horizonUrl: endpoints.horizonUrl },
    };
  } catch (e) {
    await db.close().catch(() => undefined);
    throw e;
  }
}

/** Releases what createAppContext opened: the pay fetch's connection pools, then the database. */
export async function closeAppContext(ctx: AppContext): Promise<void> {
  try {
    await ctx.payFetch.close();
  } finally {
    await ctx.db.close();
  }
}
