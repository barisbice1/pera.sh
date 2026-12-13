import { ContractIdSchema, parseEnvWith } from "@pera/core";
import { z } from "zod";

/**
 * Soroswap settings of the API (plan 5.10). The router and aggregator ids are filled at deploy time
 * (and after a testnet reset) from loadSoroswapContracts; they are never hard-coded. Compose this
 * shape into the app's env schema, or read it alone with soroswapConfigFromEnv.
 */
export const SoroswapEnvShape = {
  SOROSWAP_API_KEY: z.string().regex(/^sk_\S+$/, { error: "expected a Soroswap API key (sk_…)" }),
  SOROSWAP_ROUTER_ID: ContractIdSchema,
  SOROSWAP_AGGREGATOR_ID: ContractIdSchema,
};

export const SoroswapEnvSchema = z.object(SoroswapEnvShape);

export interface SoroswapConfig {
  apiKey: string;
  routerId: string;
  aggregatorId: string;
}

/** Throws PeraError("invalid_env") naming the bad variables; values are never echoed. */
export function soroswapConfigFromEnv(env: Record<string, string | undefined> = process.env): SoroswapConfig {
  const e = parseEnvWith(SoroswapEnvSchema, env);
  return { apiKey: e.SOROSWAP_API_KEY, routerId: e.SOROSWAP_ROUTER_ID, aggregatorId: e.SOROSWAP_AGGREGATOR_ID };
}
