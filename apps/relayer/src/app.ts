/**
 * Wires a relayer from its environment: the gas account from RELAYER_EVM_PRIVATE_KEY (the only place
 * pera turns an EVM key into an account, plan 5.7 / G3; the key stays inside viem's account closure),
 * the Base Sepolia minter, the Iris client and the database. Logs carry the gas account's address and
 * hosts only: never the key, the database URL (password) or the RPC URL (it may hold an API key).
 */
import { createBaseMinter, createIrisClient } from "@pera/cctp";
import { openDb, type Db } from "@pera/db";
import type { Hex, Transport } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { RelayerEnv } from "./env";
import { createRelayer, type Relayer, type RelayerLog, type RelayerOptions } from "./relayer";

export interface StartRelayerOptions {
  env: RelayerEnv;
  log: RelayerLog;
  /** Default true: start the loop at once. */
  autoStart?: boolean;
  /** Loop tuning beyond the environment (attempts, backoff, gas threshold). */
  tuning?: Pick<RelayerOptions, "fastAttempts" | "maxBackoffMs" | "maxAttempts" | "gasWarnWei" | "gasCheckMs" | "batchSize">;
  // Test hooks.
  /** An open database to use instead of DATABASE_URL (left open on close). */
  db?: Db;
  /** Base Sepolia JSON-RPC transport instead of HTTP to BASE_SEPOLIA_RPC_URL. */
  transport?: Transport;
  /** fetch for Iris. */
  fetch?: typeof fetch;
  now?: () => number;
}

export interface RunningRelayer {
  relayer: Relayer;
  /** Lower-case address of the gas account. */
  gasAccount: string;
  /** Graceful stop: the row in progress finishes, then the database this call opened is closed. */
  close(): Promise<void>;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "?";
  }
}

export async function startRelayer(opts: StartRelayerOptions): Promise<RunningRelayer> {
  const { env, log } = opts;
  const account = privateKeyToAccount(env.RELAYER_EVM_PRIVATE_KEY as Hex);
  const minter = createBaseMinter({ account, rpcUrl: env.BASE_SEPOLIA_RPC_URL, ...(opts.transport ? { transport: opts.transport } : {}) });
  const iris = createIrisClient({ baseUrl: env.IRIS_URL, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
  const db = opts.db ?? (await openDb({ url: env.DATABASE_URL }));
  const relayer = createRelayer({ db, iris, minter, log, pollMs: env.POLL_MS, ...opts.tuning, ...(opts.now ? { now: opts.now } : {}) });
  log.info({ gasAccount: minter.address, pollMs: env.POLL_MS, iris: hostOf(env.IRIS_URL), baseRpc: hostOf(env.BASE_SEPOLIA_RPC_URL) }, "relayer starting");
  if (opts.autoStart !== false) relayer.start();
  return {
    relayer,
    gasAccount: minter.address,
    async close() {
      await relayer.stop();
      if (!opts.db) await db.close();
      log.info({ gasAccount: minter.address }, "relayer stopped");
    },
  };
}
