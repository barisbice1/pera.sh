// Adapted from pera-wallet@09cf7f73:apps/resource-server/src/index.ts
// Kept: the @x402/express paywall over ExactStellarScheme, the live weather route, /health.
// Removed: Base Sepolia routes and the EVM scheme, the app-owned Privy wallet and the derived-key and
// sponsor fallbacks for the merchant (pera holds no key), the second facilitator.
// Changed: explicit USDC SAC price (default 0.001 USDC) and maxTimeoutSeconds 300, injectable
// facilitator and upstream for offline tests.
import { STELLAR_NETWORK, USDC, childLogger, errorMessage, type Logger } from "@pera/core";
import { HTTPFacilitatorClient, type FacilitatorClient, type RouteConfig } from "@x402/core/server";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { ExactStellarScheme } from "@x402/stellar/exact/server";
import express, { type Express } from "express";
import type { ResourceServerConfig } from "./env";
import { fetchIstanbulWeather, type Weather } from "./weather";

export const SERVICE_NAME = "pera-resource-server";
export const WEATHER_ROUTE = "/api/stellar/weather";
/** The longest authorization window pera pays (policy rule 1); offers with more are refused. */
export const OFFER_MAX_TIMEOUT_SECONDS = 300;

export interface ResourceServerDeps {
  /** Default: HTTPFacilitatorClient on config.facilitatorUrl. */
  facilitator?: FacilitatorClient;
  /** The paid content. Default: live Istanbul weather from Open-Meteo. */
  weather?: () => Promise<Weather>;
  /** Epoch ms for servedAt. Default: Date.now. */
  now?: () => number;
  /** Default: the "resource-server" child of @pera/core's logger. */
  log?: Logger;
}

type PaymentOption = Extract<RouteConfig["accepts"], readonly unknown[]>[number];

/**
 * The weather endpoint's one offer: exact, stellar:testnet, the price in Circle's testnet USDC SAC
 * (given as an asset amount, so no money parser picks the asset), paid to the merchant, with the
 * longest window pera accepts.
 */
export function weatherOffer(config: Pick<ResourceServerConfig, "merchant" | "priceStroops">): PaymentOption {
  return {
    scheme: "exact",
    network: STELLAR_NETWORK,
    payTo: config.merchant,
    price: { amount: config.priceStroops, asset: USDC.sac },
    maxTimeoutSeconds: OFFER_MAX_TIMEOUT_SECONDS,
  };
}

/**
 * The demo resource (plan D2.7): GET /api/stellar/weather behind the x402 paywall, GET /health open.
 * The middleware asks the facilitator for its supported kinds as soon as it is created; a facilitator
 * without exact on stellar:testnet stops the process (@x402/core treats it as a fatal start-up error).
 */
export function createApp(config: ResourceServerConfig, deps: ResourceServerDeps = {}): Express {
  const facilitator = deps.facilitator ?? new HTTPFacilitatorClient({ url: config.facilitatorUrl });
  const weather = deps.weather ?? (() => fetchIstanbulWeather());
  const now = deps.now ?? Date.now;
  const log = deps.log ?? childLogger("resource-server");
  const server = new x402ResourceServer(facilitator).register(STELLAR_NETWORK, new ExactStellarScheme());
  const routes: Record<string, RouteConfig> = {
    [`GET ${WEATHER_ROUTE}`]: {
      accepts: [weatherOffer(config)],
      description: "Live Istanbul weather (Open-Meteo), paid in testnet USDC on Stellar",
      mimeType: "application/json",
    },
  };

  const app = express();
  app.disable("x-powered-by");
  // The offer names this resource by its URL. TLS ends at the proxy in front, which says so in X-Forwarded-Proto.
  app.set("trust proxy", 1);
  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      service: SERVICE_NAME,
      network: STELLAR_NETWORK,
      payTo: config.merchant,
      asset: USDC.sac,
      priceUsdc: config.priceUsdc,
      maxTimeoutSeconds: OFFER_MAX_TIMEOUT_SECONDS,
      facilitator: config.facilitatorUrl,
      routes: Object.keys(routes),
    });
  });

  app.use(paymentMiddleware(routes, server));

  // Reached only with a verified payment. A status of 400 or more cancels the settlement: nothing is charged.
  app.get(WEATHER_ROUTE, async (_req, res) => {
    try {
      res.json({ city: "Istanbul", ...(await weather()), paidWith: STELLAR_NETWORK, servedAt: new Date(now()).toISOString() });
    } catch (e) {
      log.warn({ err: errorMessage(e) }, "weather upstream failed");
      res.status(502).json({ error: "weather upstream failed" });
    }
  });
  return app;
}
