/**
 * The mock world: the real API (createServices, createAuthenticators, buildServer, createJobs) over
 * the offline test kit (@pera/api/testing): PGlite, FakePrivyGateway, FakeChain, fake Iris and
 * Soroswap, plus @pera/x402/testing's fake x402 resource, facilitator and RPC behind pera's demo URL.
 * The OpenAPI generator and the dev mock both build on it; nothing in it reaches a network beyond
 * 127.0.0.1, and nothing holds a Stellar key (owners sign through the fake Privy gateway).
 */
import { logger, type Logger } from "@pera/core";
import { buildServer, createAuthenticators, createJobs, createServices, type Jobs } from "@pera/api";
import { buildTestContext, TEST_DEMO_CONTRACT_ID, TEST_PAY_HTTP_HOST, type PayTransport, type TestContext } from "@pera/api/testing";
import type { GuardedFetch } from "@pera/x402";
import { startFakeX402, type FakeX402Server } from "@pera/x402/testing";
import { Config } from "@stellar/stellar-sdk";
import { MockClient, type ApiApp, type Recorder } from "./client";
import { installCctp, installDemoContract } from "./contracts";
import type { Services } from "./internals";

export const DEFAULT_DASHBOARD_ORIGIN = "http://localhost:5173";

export interface MockWorldOptions {
  /** Start of the kit clock, epoch ms. Default: now. */
  now?: number;
  /** CORS and the /mcp Origin check (DASHBOARD_ORIGINS). */
  dashboardOrigins?: readonly string[];
  /** PUBLIC_API_URL: the base of the connection commands. */
  publicApiUrl?: string;
  /** Request log; default silent. */
  log?: Logger;
  /** Registers extra routes (the dev routes) on the API's Fastify instance before anything is sent to it. */
  registerRoutes?: (app: ApiApp) => void | Promise<void>;
  /** Records every exchange the seed and capture steps label. */
  recorder?: Recorder;
}

export interface MockWorld {
  tc: TestContext;
  services: Services;
  app: ApiApp;
  jobs: Jobs;
  /** The fake x402 resource, facilitator and RPC pera's demo URL leads to. */
  x402: FakeX402Server;
  client: MockClient;
  /** Moves the fake x402 RPC's ledger to the FakeChain's (both follow the kit clock). */
  syncLedgers(): void;
  close(): Promise<void>;
}

/**
 * The demo URL (TEST_DEMO_RESOURCE_URL, http://demo.pera.test:4021) is answered by the fake x402 server
 * on its own loopback port: the guarded pay fetch keeps its URL rules and body caps, and the URLs on
 * cards stay the same whatever port the fake got.
 */
function forwardTo(base: string): PayTransport {
  return async (url, init) => {
    const headers = new Headers(init.headers);
    headers.delete("host");
    return fetch(`${base}${url.pathname}${url.search}`, { method: init.method, headers, signal: init.signal, redirect: "manual" });
  };
}

/** Worlds open in this process: the SDK's allow-http flag is global, so the last one to close resets it. */
let openWorlds = 0;

function allowHttpRpc(): void {
  openWorlds += 1;
  // @x402/stellar builds payments with AssembledTransaction, which reads only the SDK's global flag for
  // plain-http RPC; the fake RPC is http on loopback.
  Config.setAllowHttp(true);
}

function releaseHttpRpc(): void {
  openWorlds = Math.max(0, openWorlds - 1);
  if (openWorlds === 0) Config.setDefault();
}

export async function createMockWorld(opts: MockWorldOptions = {}): Promise<MockWorld> {
  const origins = opts.dashboardOrigins ?? [DEFAULT_DASHBOARD_ORIGIN];
  const tc = await buildTestContext({
    now: opts.now ?? Date.now(),
    env: {
      DASHBOARD_ORIGINS: origins.join(","),
      ...(opts.publicApiUrl ? { PUBLIC_API_URL: opts.publicApiUrl } : {}),
    },
  });
  let x402: FakeX402Server | undefined;
  let payFetch: GuardedFetch | undefined;
  let app: ApiApp | undefined;
  allowHttpRpc();
  try {
    tc.ctx.log = opts.log ?? logger.child({ name: "mock" }, { level: "silent" });
    installCctp(tc.chain);
    installDemoContract(tc.chain, TEST_DEMO_CONTRACT_ID);

    // 300 s as real Stellar offers give (plan 2): the owner signs by maxTimeoutSeconds − 60 s.
    x402 = await startFakeX402({ latestLedger: tc.chain.currentLedger().sequence, maxTimeoutSeconds: 300 });
    payFetch = tc.usePayFetch({ allowHttpHost: TEST_PAY_HTTP_HOST, transport: forwardTo(x402.base) });
    tc.ctx.x402Rpc = x402.rpcConfig;

    const services = createServices(tc.ctx);
    const jobs = createJobs(tc.ctx, services);
    app = await buildServer({ ctx: tc.ctx, services, auth: createAuthenticators(tc.ctx) });
    await opts.registerRoutes?.(app);

    const fake = x402;
    const server = app;
    const pool = payFetch;
    let closed = false;
    return {
      tc,
      services,
      app: server,
      jobs,
      x402: fake,
      client: new MockClient(server, opts.recorder),
      syncLedgers: () => {
        fake.config.latestLedger = tc.chain.currentLedger().sequence;
      },
      async close() {
        if (closed) return;
        closed = true;
        await jobs.stop().catch(() => undefined);
        await server.close().catch(() => undefined);
        await Promise.allSettled([fake.close(), pool.close()]);
        await tc.close().finally(releaseHttpRpc);
      },
    };
  } catch (e) {
    await app?.close().catch(() => undefined);
    await x402?.close().catch(() => undefined);
    await payFetch?.close().catch(() => undefined);
    await tc.close().catch(() => undefined);
    releaseHttpRpc();
    throw e;
  }
}
