// Adapted from pera-wallet@09cf7f73:apps/api/src/index.ts
// Changed: no autopilot loop; the jobs' startup pass (grant expiry, approval reconciliation) runs
// before the server listens, signals shut down jobs, server and database in order, and nothing runs
// on import, so tests and the cannot-do suite can import this module.
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage, isPeraError, loadDotEnv, logger } from "@pera/core";
import type { FastifyInstance } from "fastify";
import { closeAppContext, createAppContext } from "./app-context";
import type { AppContext } from "./context";
import { parseApiEnv, type ApiEnv } from "./env";
import { createAuthenticators } from "./http/auth";
import type { Authenticators, RouteDeps } from "./http/types";
import { createJobs, type Jobs } from "./jobs";
import { buildServer } from "./server";
import { createServices } from "./services";
import type { Services } from "./services/types";

export { closeAppContext, createAppContext, type AppContextOverrides } from "./app-context";
export { parseApiEnv, type ApiEnv } from "./env";
export { createAuthenticators, requireWallet } from "./http/auth";
export { createJobs, type Jobs } from "./jobs";
export { buildServer } from "./server";
export { createServices } from "./services";

/** How long a shutdown may take before the process gives up on a clean exit. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

/** The pieces startApi wires together; tests replace some. */
export interface ApiFactories {
  createContext: (env: ApiEnv) => Promise<AppContext>;
  closeContext: (ctx: AppContext) => Promise<void>;
  createServices: (ctx: AppContext) => Services;
  createJobs: (ctx: AppContext, services: Services) => Jobs;
  createAuthenticators: (ctx: AppContext) => Authenticators;
  buildServer: (deps: RouteDeps) => Promise<FastifyInstance>;
}

const DEFAULT_FACTORIES: ApiFactories = {
  createContext: (env) => createAppContext(env),
  closeContext: closeAppContext,
  createServices: (ctx) => createServices(ctx),
  createJobs: (ctx, services) => createJobs(ctx, services),
  createAuthenticators,
  buildServer,
};

export interface RunningApi {
  app: FastifyInstance;
  ctx: AppContext;
  services: Services;
  jobs: Jobs;
  /** Stops the jobs, closes the server (open streams end), then the database. Idempotent. */
  stop(): Promise<void>;
}

/**
 * Plan 5.5, 5.6: context (database migrated) → services → jobs.startup() → listen → jobs.start().
 * The startup pass runs before the first request can arrive, and a failure there stops the process:
 * it must not serve with grants that should have ended or approvals left mid-flight.
 */
export async function startApi(env: ApiEnv, factories: Partial<ApiFactories> = {}): Promise<RunningApi> {
  const f: ApiFactories = { ...DEFAULT_FACTORIES, ...factories };
  const ctx = await f.createContext(env);
  let app: FastifyInstance | undefined;
  try {
    const services = f.createServices(ctx);
    const jobs = f.createJobs(ctx, services);
    await jobs.startup();
    app = await f.buildServer({ ctx, services, auth: f.createAuthenticators(ctx) });
    await app.listen({ host: env.HOST, port: env.PORT });
    jobs.start();
    ctx.log.info({ host: env.HOST, port: env.PORT, network: "stellar:testnet" }, "pera api listening");

    const server = app;
    let stopping: Promise<void> | undefined;
    // Each step runs even if the one before it failed; the first error is the one reported.
    const stop = (): Promise<void> => {
      stopping ??= runAll([() => jobs.stop(), () => server.close(), () => f.closeContext(ctx)]);
      return stopping;
    };
    return { app: server, ctx, services, jobs, stop };
  } catch (e) {
    await app?.close().catch(() => undefined);
    await f.closeContext(ctx).catch(() => undefined);
    throw e;
  }
}

/** Runs every step in order whatever happens to the others, then rethrows the first failure. */
async function runAll(steps: ReadonlyArray<() => Promise<unknown>>): Promise<void> {
  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (e) {
      failures.push(e);
    }
  }
  if (failures.length > 0) throw failures[0];
}

/**
 * True when `moduleUrl` is the script node was started with (process.argv[1]), through symlinks and
 * with or without the extension, so importing this module never starts a server.
 */
export function isEntryPoint(moduleUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  // A path that does not exist as given (node started without the extension) still gets its
  // directory resolved, so symlinked directories such as macOS's /var compare equal.
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      try {
        return path.join(realpathSync(path.dirname(p)), path.basename(p));
      } catch {
        return p;
      }
    }
  };
  const stripExt = (p: string): string => p.replace(/\.[cm]?[jt]s$/, "");
  const modulePath = real(fileURLToPath(moduleUrl));
  const script = real(path.resolve(argv1));
  return script === modulePath || script === stripExt(modulePath);
}

export interface ShutdownOptions {
  /** Default process.exit. */
  exit?: (code: number) => void;
  /** Default SHUTDOWN_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Where the signals arrive; default process (tests pass an EventEmitter). */
  signals?: { once(signal: NodeJS.Signals, listener: () => void): unknown };
}

/**
 * SIGTERM / SIGINT → stop jobs, server and database, then exit 0; exit 1 when that fails or takes
 * longer than the timeout. One shutdown per process: a second signal does not start another.
 */
export function exitOnSignals(api: Pick<RunningApi, "ctx" | "stop">, opts: ShutdownOptions = {}): void {
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const timeoutMs = opts.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  const source = opts.signals ?? process;
  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    api.ctx.log.info({ signal }, "shutting down");
    const force = setTimeout(() => {
      api.ctx.log.error({ timeoutMs }, "shutdown timed out");
      exit(1);
    }, timeoutMs);
    force.unref?.();
    api.stop().then(
      () => {
        clearTimeout(force);
        exit(0);
      },
      (e: unknown) => {
        clearTimeout(force);
        api.ctx.log.error({ code: isPeraError(e) ? e.code : undefined, err: errorMessage(e) }, "shutdown failed");
        exit(1);
      },
    );
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) source.once(signal, () => shutdown(signal));
}

/** The process: env → API → exit on SIGTERM / SIGINT. */
export async function main(): Promise<void> {
  // A shared local .env also holds the relayer's gas key, database URL and Base Sepolia RPC URL (which
  // may carry a provider key): the API uses none of them, so they stay out of this process.
  loadDotEnv(undefined, { skip: (key) => key.startsWith("RELAYER_") || key === "BASE_SEPOLIA_RPC_URL" });
  const env = parseApiEnv();
  const api = await startApi(env);
  exitOnSignals(api);
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main().catch((e: unknown) => {
    // invalid_env lists variable names only; nothing here prints a value.
    logger.fatal({ code: isPeraError(e) ? e.code : undefined, err: errorMessage(e) }, "pera api failed to start");
    process.exit(1);
  });
}
