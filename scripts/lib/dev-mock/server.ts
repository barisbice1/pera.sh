/**
 * The dev mock: the real API on the offline kit, seeded (seed.ts), with the /__dev routes, the API's
 * jobs, a fake relayer and the kit clock under control, listening on 127.0.0.1 only. pnpm dev:mock
 * runs it (scripts/dev-mock.ts); tests start it on port 0.
 */
import { errorMessage, type Logger } from "@pera/core";
import { controlClock, type ClockControl, type ClockMode } from "./clock";
import { registerDevRoutes, type DevRuntime, type JobsPass } from "./dev-routes";
import { notifyBridgeTransfers } from "./internals";
import { createFakeRelayer, DEFAULT_MINT_DELAY_MS } from "./relayer";
import { seedWorld, type Seeded } from "./seed";
import { createMockWorld, DEFAULT_DASHBOARD_ORIGIN, type MockWorld } from "./world";

/** Loopback only: the mock hands out a working owner signature to anyone who asks. */
export const DEV_MOCK_HOST = "127.0.0.1";
export const DEFAULT_DEV_MOCK_PORT = 8787;
/** Live mode seeds this far in the past, so the history is a minute old and the clock then joins the wall clock. */
const SEED_HEAD_START_MS = 60_000;
/** How often the fake relayer looks for burns to mint in live mode. */
const RELAYER_TICK_MS = 1_000;

export interface DevMockOptions {
  /** Default 8787; 0 picks a free port. */
  port?: number;
  /** DASHBOARD_ORIGINS: CORS and the /mcp Origin check. Default http://localhost:5173. */
  dashboardOrigins?: readonly string[];
  /** live (default): the kit clock follows the wall clock. frozen: only POST /__dev/clock moves it. */
  clock?: ClockMode;
  /** Kit time from burn to the fake mint. Default 30 s. */
  mintDelayMs?: number;
  /** Request and job log; default silent. */
  log?: Logger;
}

export interface DevMock {
  /** http://127.0.0.1:<port> */
  url: string;
  port: number;
  world: MockWorld;
  seeded: Seeded;
  clock: ClockControl;
  runJobs(): Promise<JobsPass>;
  close(): Promise<void>;
}

export async function startDevMock(opts: DevMockOptions = {}): Promise<DevMock> {
  const mode = opts.clock ?? "live";
  const port = opts.port ?? DEFAULT_DEV_MOCK_PORT;
  let runtime: DevRuntime | null = null;
  const world = await createMockWorld({
    now: Date.now() - (mode === "live" ? SEED_HEAD_START_MS : 0),
    dashboardOrigins: opts.dashboardOrigins ?? [DEFAULT_DASHBOARD_ORIGIN],
    ...(port === 0 ? {} : { publicApiUrl: `http://${DEV_MOCK_HOST}:${port}` }),
    ...(opts.log ? { log: opts.log } : {}),
    registerRoutes: (app) => registerDevRoutes(app, () => runtime),
  });
  const log = world.tc.ctx.log;
  let clock: ClockControl | undefined;
  let relayerTimer: ReturnType<typeof setInterval> | undefined;
  let closing: Promise<void> | undefined;

  const close = (): Promise<void> => {
    closing ??= (async () => {
      clock?.stop();
      if (relayerTimer !== undefined) clearInterval(relayerTimer);
      await world.close();
    })();
    return closing;
  };

  try {
    const seeded = await seedWorld(world);
    const relayer = createFakeRelayer(world, opts.mintDelayMs ?? DEFAULT_MINT_DELAY_MS);
    const { services } = world;
    const runJobs = async (): Promise<JobsPass> => {
      const grantsEnded = await services.grants.expire();
      const approvalsChanged = await services.approvals.expire();
      const unknownResolved = await services.approvals.resolveUnknown();
      const minted = await relayer.tick();
      const notified = await notifyBridgeTransfers(world.tc.ctx, services);
      return { grantsEnded, approvalsChanged, unknownResolved, minted, notified };
    };
    clock = controlClock(world.tc.clock, { mode, onMove: world.syncLedgers });

    // As startApi: the startup pass, listen, then the timers.
    await world.jobs.startup();
    await world.app.listen({ host: DEV_MOCK_HOST, port });
    const address = world.app.server.address();
    if (typeof address !== "object" || address === null) throw new Error("dev mock: the server is not listening on a TCP port");
    const actualPort = address.port;
    // From the socket, not the constant: a bind beyond loopback shows in the printed URL.
    const url = `http://${address.address}:${actualPort}`;
    // Connection commands of tokens minted from now on name the port the mock got.
    if (port === 0) world.tc.ctx.env.PUBLIC_API_URL = url;
    world.jobs.start();
    if (mode === "live") {
      relayerTimer = setInterval(() => {
        relayer
          .tick()
          .then((minted) => (minted > 0 ? notifyBridgeTransfers(world.tc.ctx, services) : 0))
          .catch((e: unknown) => log.error({ err: errorMessage(e) }, "fake relayer failed"));
      }, RELAYER_TICK_MS);
      relayerTimer.unref?.();
    }

    runtime = { world, seeded, clock, mode, url, runJobs };
    return { url, port: actualPort, world, seeded, clock, runJobs, close };
  } catch (e) {
    await close();
    throw e;
  }
}
