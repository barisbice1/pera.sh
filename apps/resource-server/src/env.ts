/**
 * Resource-server environment (plan 5.10). The merchant is a plain testnet address that receives the
 * payments; this server holds no key, creates no wallet and signs nothing.
 *
 * The port: RESOURCE_SERVER_PORT first, then PORT as the process environment sets it (what a host
 * such as Dokploy injects), then 4021. A PORT in the repo's shared .env is the API's and is ignored.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { GAddressSchema, X402, optionalEnv, parseEnvWith, repoRoot, toStroops } from "@pera/core";
import { z } from "zod";

export const DEFAULT_PORT = 4021;
/** Price of the weather endpoint when WEATHER_PRICE_USDC is unset. */
export const DEFAULT_PRICE_USDC = "0.001";

const isHttpUrl = (s: string): boolean => {
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
};

const port = z.coerce.number().int().min(1).max(65535);

const positiveStroops = (s: string): boolean => {
  try {
    return toStroops(s) > 0n;
  } catch {
    // Not a decimal at all: the format check reports it.
    return true;
  }
};

/** A USDC amount with at most 7 decimals (the SAC's precision), more than zero. */
const usdcAmount = z
  .string()
  .trim()
  .regex(/^(0|[1-9][0-9]{0,9})(\.[0-9]{1,7})?$/, { error: "expected a USDC amount with at most 7 decimals, e.g. 0.001" })
  .refine(positiveStroops, { error: "must be more than 0" });

/** Required; a dotenv-style `KEY=` counts as unset, so the message says what is missing. */
const merchant = z.preprocess(
  (v) => (typeof v === "string" ? v.trim() || undefined : v),
  z.string({ error: "required: the testnet account (G…) that receives the payments" }).pipe(GAddressSchema),
);

const resourceServerVars = z.object({
  NODE_ENV: optionalEnv(z.enum(["development", "test", "production"])).transform((v) => v ?? "development"),
  HOST: optionalEnv(z.string().min(1)).transform((v) => v ?? "0.0.0.0"),
  /** Receives every payment: a testnet account with a USDC trustline (settlement fails without one). */
  MERCHANT_STELLAR_ADDRESS: merchant,
  X402_FACILITATOR_URL: optionalEnv(z.string().refine(isHttpUrl, { error: "expected an absolute http(s) URL" })),
  RESOURCE_SERVER_PORT: optionalEnv(port),
  PORT: optionalEnv(port),
  WEATHER_PRICE_USDC: optionalEnv(usdcAmount),
  LOG_LEVEL: optionalEnv(z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])).transform((v) => v ?? "info"),
});

/** The variables the resource server reads; nothing else is taken from a .env file. */
export const RESOURCE_SERVER_ENV_KEYS = Object.keys(resourceServerVars.shape) as (keyof typeof resourceServerVars.shape)[];

/** Read from the process environment only: in the repo's shared .env, PORT is the API's. */
const PROCESS_ONLY_KEYS: ReadonlySet<string> = new Set(["PORT"]);

const ResourceServerEnvSchema = resourceServerVars
  .superRefine((env, ctx) => {
    // Every signed payment crosses this connection.
    if (env.NODE_ENV === "production" && env.X402_FACILITATOR_URL !== undefined && !env.X402_FACILITATOR_URL.startsWith("https:")) {
      ctx.addIssue({ code: "custom", path: ["X402_FACILITATOR_URL"], message: "must be https in production" });
    }
  })
  .transform((env) => {
    const priceUsdc = env.WEATHER_PRICE_USDC ?? DEFAULT_PRICE_USDC;
    return {
      nodeEnv: env.NODE_ENV,
      host: env.HOST,
      port: env.RESOURCE_SERVER_PORT ?? env.PORT ?? DEFAULT_PORT,
      merchant: env.MERCHANT_STELLAR_ADDRESS,
      facilitatorUrl: (env.X402_FACILITATOR_URL ?? X402.defaultFacilitator).replace(/\/+$/, ""),
      priceUsdc,
      /** The price in USDC stroops (7 decimals), as the 402 offer carries it. */
      priceStroops: toStroops(priceUsdc).toString(),
      logLevel: env.LOG_LEVEL,
    };
  });

export type ResourceServerConfig = z.output<typeof ResourceServerEnvSchema>;

/** Parses the variables; throws PeraError("invalid_env") naming variables, never values. */
export const parseResourceServerEnv = (env: Record<string, string | undefined> = process.env): ResourceServerConfig =>
  parseEnvWith(ResourceServerEnvSchema, env);

/**
 * The resource server's variables from the process environment, with `<repo>/.env` (or `dotEnvFile`)
 * filling what the environment leaves unset. Unlike loadDotEnv it takes only RESOURCE_SERVER_ENV_KEYS
 * and writes nothing to process.env: a .env shared with the API also holds the API's secrets, and
 * none of them has any business in this process.
 */
export function resourceServerEnvSource(
  processEnv: Record<string, string | undefined> = process.env,
  dotEnvFile: string = path.join(repoRoot(), ".env"),
): Record<string, string | undefined> {
  const file = existsSync(dotEnvFile) ? (parseEnv(readFileSync(dotEnvFile, "utf8")) as Record<string, string | undefined>) : {};
  const out: Record<string, string | undefined> = {};
  for (const key of RESOURCE_SERVER_ENV_KEYS) {
    const value = processEnv[key] ?? (PROCESS_ONLY_KEYS.has(key) ? undefined : file[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}
