/**
 * Relayer environment (plan 5.7, 5.10). Its only secret is RELAYER_EVM_PRIVATE_KEY: the Base Sepolia
 * gas key, a second key next to the owners' Privy wallets (G3) that holds testnet ETH for gas and
 * never user funds. Parse errors name the variable and the rule and never echo a value: the key and
 * the database URL (its password) must not reach a log.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { CCTP, optionalEnv, parseEnvWith, repoRoot } from "@pera/core";
import { z } from "zod";

export const DEFAULT_BASE_SEPOLIA_RPC_URL = "https://sepolia.base.org";
export const DEFAULT_POLL_MS = 5_000;

function hasProtocol(s: string, protocols: readonly string[]): boolean {
  try {
    return protocols.includes(new URL(s).protocol);
  } catch {
    return false;
  }
}

const postgresUrl = z.string().refine((s) => hasProtocol(s, ["postgres:", "postgresql:"]), {
  error: "expected a postgres:// or postgresql:// URL (the relayer cannot share the API's embedded PGlite)",
});
const httpUrl = z.string().refine((s) => hasProtocol(s, ["http:", "https:"]), { error: "expected an absolute http(s) URL" });

const relayerVars = z.object({
  /** Postgres URL of the restricted pera_relayer role (packages/db/sql/relayer-role.sql). */
  DATABASE_URL: optionalEnv(postgresUrl),
  /** Same as DATABASE_URL and preferred when set, so one shared .env can also hold the API's DATABASE_URL. */
  RELAYER_DATABASE_URL: optionalEnv(postgresUrl),
  RELAYER_EVM_PRIVATE_KEY: z
    .string({ error: "required: the Base Sepolia gas key, 0x followed by 64 hex characters" })
    .regex(/^0x[0-9a-fA-F]{64}$/, { error: "expected 0x followed by 64 hex characters" }),
  BASE_SEPOLIA_RPC_URL: optionalEnv(httpUrl).transform((v) => v ?? DEFAULT_BASE_SEPOLIA_RPC_URL),
  /** Loop interval in ms, also the base of the retry backoff. */
  POLL_MS: optionalEnv(z.coerce.number().int().min(500).max(60_000)).transform((v) => v ?? DEFAULT_POLL_MS),
  IRIS_URL: optionalEnv(httpUrl).transform((v) => (v ?? CCTP.irisUrl).replace(/\/+$/, "")),
  LOG_LEVEL: optionalEnv(z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])).transform((v) => v ?? "info"),
});

/** The variables the relayer reads; nothing else is taken from a .env file. */
export const RELAYER_ENV_KEYS = Object.keys(relayerVars.shape) as (keyof typeof relayerVars.shape)[];

export const RelayerEnvSchema = relayerVars
  .superRefine((env, ctx) => {
    if (env.RELAYER_DATABASE_URL === undefined && env.DATABASE_URL === undefined) {
      ctx.addIssue({ code: "custom", path: ["DATABASE_URL"], message: "required: the Postgres URL of the relayer's database role" });
    }
  })
  .transform(({ RELAYER_DATABASE_URL, DATABASE_URL, ...rest }) => ({ ...rest, DATABASE_URL: (RELAYER_DATABASE_URL ?? DATABASE_URL) as string }));

export type RelayerEnv = z.output<typeof RelayerEnvSchema>;

/** Validates the relayer's variables; throws PeraError("invalid_env") listing problems by name only. */
export const parseRelayerEnv = (env: Record<string, string | undefined> = process.env): RelayerEnv => parseEnvWith(RelayerEnvSchema, env);

/**
 * The relayer's variables from the process environment, with `<repo>/.env` (or `dotEnvFile`) filling
 * what the environment leaves unset, like loadDotEnv. Unlike loadDotEnv it takes only RELAYER_ENV_KEYS
 * and writes nothing to process.env: a .env shared with the API also holds the API's secrets, and the
 * relayer's only secret is its gas key.
 */
export function relayerEnvSource(
  processEnv: Record<string, string | undefined> = process.env,
  dotEnvFile: string = path.join(repoRoot(), ".env"),
): Record<string, string | undefined> {
  const file = existsSync(dotEnvFile) ? (parseEnv(readFileSync(dotEnvFile, "utf8")) as Record<string, string | undefined>) : {};
  const out: Record<string, string | undefined> = {};
  for (const key of RELAYER_ENV_KEYS) {
    const value = processEnv[key] ?? file[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}
