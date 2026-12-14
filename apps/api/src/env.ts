/**
 * API environment (plan 5.10). Privy credentials are not part of this schema: @pera/privy reads and
 * validates its own variables (createPrivyGatewayFromEnv), so pera's authorization key is never read
 * outside packages/privy. No variable here may carry a Stellar secret.
 */
import { csv, optionalEnv, parseEnvWith } from "@pera/core";
import { isContractId } from "@pera/core/types";
import { DomainSchema } from "@pera/policy";
import { z } from "zod";

const flag = optionalEnv(z.enum(["0", "1", "true", "false"])).transform((v) => v === "1" || v === "true");

const ApiEnvSchema = z
  .object({
    NODE_ENV: optionalEnv(z.enum(["development", "test", "production"])).transform((v) => v ?? "development"),
    HOST: optionalEnv(z.string().min(1)).transform((v) => v ?? "0.0.0.0"),
    PORT: optionalEnv(z.coerce.number().int().min(1).max(65535)).transform((v) => v ?? 3000),
    LOG_LEVEL: optionalEnv(z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])),
    /** Postgres URL; unset → embedded PGlite under <repo>/data/pglite. */
    DATABASE_URL: optionalEnv(z.string().url()),
    /** Public base URL of this API (connection commands, public grant links). */
    PUBLIC_API_URL: optionalEnv(z.string().url()).transform((v) => (v ?? "http://localhost:3000").replace(/\/+$/, "")),
    /** Browser origins allowed for /v1/* (CORS) and /mcp (Origin check). Comma-separated. */
    DASHBOARD_ORIGINS: optionalEnv(z.string()).transform((v) => csv(v ?? "http://localhost:5173").map((o) => o.replace(/\/+$/, ""))),
    /** Where approve_url points; defaults to the first dashboard origin. */
    DASHBOARD_URL: optionalEnv(z.string().url()),
    SOROSWAP_API_KEY: optionalEnv(z.string().startsWith("sk_")),
    SOROSWAP_ROUTER_ID: optionalEnv(z.string().refine(isContractId, "not a contract id")),
    SOROSWAP_AGGREGATOR_ID: optionalEnv(z.string().refine(isContractId, "not a contract id")),
    /** pera's demo x402 resource (its host is in the default payDomains). */
    DEMO_RESOURCE_URL: optionalEnv(z.string().url()),
    /** pera's demo Soroban contract (in the default writeContracts). */
    DEMO_CONTRACT_ID: optionalEnv(z.string().refine(isContractId, "not a contract id")),
    /** Local and test only: grants measured in seconds, at least this long. */
    GRANT_MIN_SECONDS: optionalEnv(z.coerce.number().int().min(1)),
    /** Local and test only: http and loopback for exactly the DEMO_RESOURCE_URL host. */
    ALLOW_HTTP_PAY: flag,
    /** Stellar endpoint overrides (tests, private RPC). Testnet only. */
    STELLAR_RPC_URL: optionalEnv(z.string().url()),
    STELLAR_HORIZON_URL: optionalEnv(z.string().url()),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === "production") {
      if (env.GRANT_MIN_SECONDS !== undefined) ctx.addIssue({ code: "custom", path: ["GRANT_MIN_SECONDS"], message: "not allowed in production" });
      if (env.ALLOW_HTTP_PAY) ctx.addIssue({ code: "custom", path: ["ALLOW_HTTP_PAY"], message: "not allowed in production" });
    }
    // Its host goes into the default payDomains, which takes DNS names only (no IP literal, no "localhost").
    if (env.DEMO_RESOURCE_URL !== undefined && !DomainSchema.safeParse(new URL(env.DEMO_RESOURCE_URL).hostname).success) {
      ctx.addIssue({ code: "custom", path: ["DEMO_RESOURCE_URL"], message: "the host must be a DNS name, not an IP address or bare localhost (locally use demo.localhost, which resolves to loopback)" });
    }
    if (env.ALLOW_HTTP_PAY && env.DEMO_RESOURCE_URL === undefined) {
      ctx.addIssue({ code: "custom", path: ["ALLOW_HTTP_PAY"], message: "needs DEMO_RESOURCE_URL (it opens http for that host only)" });
    }
    if (env.DASHBOARD_ORIGINS.length === 0) ctx.addIssue({ code: "custom", path: ["DASHBOARD_ORIGINS"], message: "at least one origin" });
    for (const o of env.DASHBOARD_ORIGINS) {
      if (!/^https?:\/\/[^/]+$/.test(o)) ctx.addIssue({ code: "custom", path: ["DASHBOARD_ORIGINS"], message: `not an origin: ${o}` });
    }
  })
  .transform((env) => ({
    ...env,
    DASHBOARD_URL: (env.DASHBOARD_URL ?? env.DASHBOARD_ORIGINS[0]!).replace(/\/+$/, ""),
    /** Host whose http/loopback URLs pay may fetch (ALLOW_HTTP_PAY), else null. */
    payHttpHost: env.ALLOW_HTTP_PAY && env.DEMO_RESOURCE_URL ? new URL(env.DEMO_RESOURCE_URL).host : null,
  }));

export type ApiEnv = z.output<typeof ApiEnvSchema>;

/** Parses the API environment; throws PeraError("invalid_env") naming variables, never values. */
export const parseApiEnv = (env: Record<string, string | undefined> = process.env): ApiEnv => parseEnvWith(ApiEnvSchema, env);
