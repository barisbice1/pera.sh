/**
 * API environment (plan 5.10). Privy credentials are not part of this schema: @pera/privy reads and
 * validates its own variables (createPrivyGatewayFromEnv), so pera's authorization key is never read
 * outside packages/privy. No variable here may carry a Stellar secret.
 *
 * Error messages name variables and never echo URL values: DATABASE_URL carries a password.
 */
import { csv, optionalEnv, parseEnvWith } from "@pera/core";
import { isContractId } from "@pera/core/types";
import { DomainSchema } from "@pera/policy";
import { z } from "zod";

const flag = optionalEnv(z.enum(["0", "1", "true", "false"])).transform((v) => v === "1" || v === "true");

function parseUrl(s: string): URL | null {
  try {
    return new URL(s);
  } catch {
    return null;
  }
}

const hasProtocol = (s: string, protocols: readonly string[]): boolean => {
  const u = parseUrl(s);
  return u !== null && protocols.includes(u.protocol);
};

/** An absolute http(s) URL (a javascript:, file: or ftp: URL is a configuration mistake). */
const httpUrl = z.string().refine((s) => hasProtocol(s, ["http:", "https:"]), { error: "expected an absolute http(s) URL" });
const isHttps = (s: string): boolean => hasProtocol(s, ["https:"]);

/**
 * A browser origin as the Origin header carries it: scheme://host[:port], lower-case, default port
 * dropped. Paths, queries, credentials and wildcards are refused: CORS compares origins exactly, so
 * such an entry would never match and only hide a typo.
 */
function toOrigin(raw: string): string | null {
  if (raw.includes("*")) return null;
  const u = parseUrl(raw);
  if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) return null;
  if (u.username || u.password || u.search || u.hash || u.pathname !== "/") return null;
  return u.origin;
}

const originList = optionalEnv(z.string()).transform((value, ctx) => {
  const origins: string[] = [];
  for (const raw of csv(value ?? "http://localhost:5173")) {
    const origin = toOrigin(raw);
    if (origin === null) ctx.addIssue({ code: "custom", message: `not an origin (scheme://host[:port], no path or wildcard): ${raw}` });
    else if (!origins.includes(origin)) origins.push(origin);
  }
  return origins;
});

const ApiEnvSchema = z
  .object({
    NODE_ENV: optionalEnv(z.enum(["development", "test", "production"])).transform((v) => v ?? "development"),
    HOST: optionalEnv(z.string().min(1)).transform((v) => v ?? "0.0.0.0"),
    PORT: optionalEnv(z.coerce.number().int().min(1).max(65535)).transform((v) => v ?? 3000),
    LOG_LEVEL: optionalEnv(z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])),
    /** Postgres URL; unset → embedded PGlite under <repo>/data/pglite. */
    DATABASE_URL: optionalEnv(z.string().refine((s) => hasProtocol(s, ["postgres:", "postgresql:"]), { error: "expected a postgres:// or postgresql:// URL" })),
    /** Public base URL of this API (connection commands, public grant links). */
    PUBLIC_API_URL: optionalEnv(httpUrl).transform((v) => (v ?? "http://localhost:3000").replace(/\/+$/, "")),
    /** Browser origins allowed for /v1/* (CORS) and /mcp (Origin check). Comma-separated. */
    DASHBOARD_ORIGINS: originList,
    /** Where approve_url points; defaults to the first dashboard origin. */
    DASHBOARD_URL: optionalEnv(httpUrl),
    SOROSWAP_API_KEY: optionalEnv(z.string().regex(/^sk_\S+$/, { error: "expected a Soroswap API key (sk_…)" })),
    SOROSWAP_ROUTER_ID: optionalEnv(z.string().refine(isContractId, "not a contract id")),
    SOROSWAP_AGGREGATOR_ID: optionalEnv(z.string().refine(isContractId, "not a contract id")),
    /** Soroswap's SEP-41 test USDC (not Circle's), shown on the wallet screen; loaded at deploy time like the ids above. */
    SOROSWAP_USDC_ID: optionalEnv(z.string().refine(isContractId, "not a contract id")),
    /** pera's demo x402 resource (its host is in the default payDomains). */
    DEMO_RESOURCE_URL: optionalEnv(httpUrl),
    /** pera's demo Soroban contract (in the default writeContracts). */
    DEMO_CONTRACT_ID: optionalEnv(z.string().refine(isContractId, "not a contract id")),
    /** Local and test only: grants measured in seconds, at least this long. */
    GRANT_MIN_SECONDS: optionalEnv(z.coerce.number().int().min(1)),
    /** Local and test only: http and loopback for exactly the DEMO_RESOURCE_URL host. */
    ALLOW_HTTP_PAY: flag,
    /** Stellar endpoint overrides (tests, private RPC). Testnet only. */
    STELLAR_RPC_URL: optionalEnv(httpUrl),
    STELLAR_HORIZON_URL: optionalEnv(httpUrl),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === "production") {
      if (env.GRANT_MIN_SECONDS !== undefined) ctx.addIssue({ code: "custom", path: ["GRANT_MIN_SECONDS"], message: "not allowed in production" });
      if (env.ALLOW_HTTP_PAY) ctx.addIssue({ code: "custom", path: ["ALLOW_HTTP_PAY"], message: "not allowed in production" });
      // Identity tokens and pat_ tokens cross these: plain http would hand them to anyone on the path.
      for (const o of env.DASHBOARD_ORIGINS) {
        if (!isHttps(o)) ctx.addIssue({ code: "custom", path: ["DASHBOARD_ORIGINS"], message: `must be https in production: ${o}` });
      }
      if (!isHttps(env.PUBLIC_API_URL)) ctx.addIssue({ code: "custom", path: ["PUBLIC_API_URL"], message: "must be https in production" });
      if (env.DASHBOARD_URL !== undefined && !isHttps(env.DASHBOARD_URL)) ctx.addIssue({ code: "custom", path: ["DASHBOARD_URL"], message: "must be https in production" });
      // pay fetches https only once ALLOW_HTTP_PAY is gone, so an http demo resource could never be paid.
      if (env.DEMO_RESOURCE_URL !== undefined && !isHttps(env.DEMO_RESOURCE_URL)) ctx.addIssue({ code: "custom", path: ["DEMO_RESOURCE_URL"], message: "must be https in production" });
    }
    // Its host goes into the default payDomains, which takes DNS names only (no IP literal, no "localhost").
    // Field refinements are continuable, so this runs for an unparsable value too: parseUrl, never new URL().
    const demo = env.DEMO_RESOURCE_URL === undefined ? null : parseUrl(env.DEMO_RESOURCE_URL);
    if (demo && !DomainSchema.safeParse(demo.hostname).success) {
      ctx.addIssue({ code: "custom", path: ["DEMO_RESOURCE_URL"], message: "the host must be a DNS name, not an IP address or bare localhost (locally use demo.localhost, which resolves to loopback)" });
    }
    if (env.ALLOW_HTTP_PAY && env.DEMO_RESOURCE_URL === undefined) {
      ctx.addIssue({ code: "custom", path: ["ALLOW_HTTP_PAY"], message: "needs DEMO_RESOURCE_URL (it opens http for that host only)" });
    }
    // The A path validates every Soroswap XDR against these ids; they are loaded into env at deploy time
    // (loadSoroswapContracts), never taken from the API at request time (plan 5.4).
    if (env.SOROSWAP_API_KEY !== undefined) {
      for (const name of ["SOROSWAP_ROUTER_ID", "SOROSWAP_AGGREGATOR_ID"] as const) {
        if (env[name] === undefined) ctx.addIssue({ code: "custom", path: [name], message: "required with SOROSWAP_API_KEY (load it with loadSoroswapContracts at deploy time)" });
      }
    }
    if (env.DASHBOARD_ORIGINS.length === 0) ctx.addIssue({ code: "custom", path: ["DASHBOARD_ORIGINS"], message: "at least one origin" });
  })
  .transform((env) => ({
    ...env,
    // The fallback only keeps the type total: superRefine already refused an empty origin list.
    DASHBOARD_URL: (env.DASHBOARD_URL ?? env.DASHBOARD_ORIGINS[0] ?? "http://localhost:5173").replace(/\/+$/, ""),
    /** Host whose http/loopback URLs pay may fetch (ALLOW_HTTP_PAY), else null. */
    payHttpHost: env.ALLOW_HTTP_PAY && env.DEMO_RESOURCE_URL ? (parseUrl(env.DEMO_RESOURCE_URL)?.host ?? null) : null,
  }));

export type ApiEnv = z.output<typeof ApiEnvSchema>;

/** Parses the API environment; throws PeraError("invalid_env") naming variables, never values. */
export const parseApiEnv = (env: Record<string, string | undefined> = process.env): ApiEnv => parseEnvWith(ApiEnvSchema, env);
