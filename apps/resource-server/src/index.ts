/**
 * Demo x402 resource server (plan D2.7), Stellar testnet only:
 *   GET /api/stellar/weather  WEATHER_PRICE_USDC (default 0.001 USDC), exact, stellar:testnet, Circle's
 *                             USDC SAC, maxTimeoutSeconds 300, paid to MERCHANT_STELLAR_ADDRESS
 *   GET /health
 * The facilitator (X402_FACILITATOR_URL, default x402.org) submits each payment and pays its fee.
 * This server holds no key and signs nothing. It reads only its own variables (the repo .env fills
 * what the process environment leaves unset; the rest of that file never enters this process).
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { childLogger, errorMessage, logger } from "@pera/core";
import { createApp, WEATHER_ROUTE, type ResourceServerDeps } from "./app";
import { parseResourceServerEnv, resourceServerEnvSource, type ResourceServerConfig } from "./env";
import { checkMerchantTrustline, type MerchantTrustline } from "./merchant";

export { createApp, weatherOffer, OFFER_MAX_TIMEOUT_SECONDS, SERVICE_NAME, WEATHER_ROUTE, type ResourceServerDeps } from "./app";
export { DEFAULT_PORT, DEFAULT_PRICE_USDC, RESOURCE_SERVER_ENV_KEYS, parseResourceServerEnv, resourceServerEnvSource, type ResourceServerConfig } from "./env";
export { checkMerchantTrustline, type MerchantTrustline } from "./merchant";
export { describeWeatherCode, fetchIstanbulWeather, type Weather } from "./weather";

const log = childLogger("resource-server");

export interface MainOptions {
  /** The variables to read. Default: resourceServerEnvSource() (process environment, then <repo>/.env). */
  env?: Record<string, string | undefined>;
  /** Passed to createApp. */
  deps?: ResourceServerDeps;
  /** Fetch for the start-up trustline check. Default: the global fetch. */
  fetch?: typeof fetch;
  /** Listen here instead of the configured port (0: any free port). */
  port?: number;
}

export interface RunningResourceServer {
  server: Server;
  config: ResourceServerConfig;
  /** The port actually bound. */
  port: number;
  /** Settles once the merchant's trustline has been checked and logged; never rejects. */
  trustline: Promise<MerchantTrustline>;
}

/** Starts listening, then checks (without waiting for it) that the merchant can receive testnet USDC. */
export async function main(opts: MainOptions = {}): Promise<RunningResourceServer> {
  const config = parseResourceServerEnv(opts.env ?? resourceServerEnvSource());
  // pino children copy the level when they are made: set both, like the relayer.
  logger.level = config.logLevel;
  log.level = config.logLevel;
  const app = createApp(config, { log, ...opts.deps });
  const server = await new Promise<Server>((resolve, reject) => {
    const s = app.listen(opts.port ?? config.port, config.host, (err?: Error) => (err ? reject(err) : resolve(s)));
  });
  const port = (server.address() as AddressInfo).port;
  log.info({ port, payTo: config.merchant, priceUsdc: config.priceUsdc, facilitator: config.facilitatorUrl, route: WEATHER_ROUTE }, "resource server listening");
  const trustline = checkMerchantTrustline(config.merchant, { fetch: opts.fetch }).then((state) => {
    if (state === "ok") log.info({ payTo: config.merchant }, "merchant holds a USDC trustline");
    else if (state === "unknown") log.warn({ payTo: config.merchant }, "could not check the merchant's USDC trustline");
    else log.error({ payTo: config.merchant, state }, "the merchant cannot receive testnet USDC: every settlement fails until it has a USDC trustline");
    return state;
  });
  return { server, config, port, trustline };
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main().catch((e: unknown) => {
    log.fatal({ err: errorMessage(e) }, "resource server failed to start");
    process.exit(1);
  });
}
