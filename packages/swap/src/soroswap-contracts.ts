import { PeraError, isContractId } from "@pera/core";
import type { SoroswapClient, SoroswapToken } from "./soroswap-client";

export interface SoroswapContracts {
  router: string;
  aggregator: string;
}

/**
 * Router and aggregator ids from GET /api/testnet/{router,aggregator}. Run at deploy time and after a
 * testnet reset to fill SOROSWAP_ROUTER_ID / SOROSWAP_AGGREGATOR_ID; request handling reads env and
 * never trusts the API for these ids. With `expect`, a different answer throws
 * soroswap_contracts_changed (the env is stale, or the API now routes elsewhere).
 */
export async function loadSoroswapContracts(
  client: Pick<SoroswapClient, "contractAddress">,
  opts: { expect?: SoroswapContracts } = {},
): Promise<SoroswapContracts> {
  const router = await client.contractAddress("router");
  const aggregator = await client.contractAddress("aggregator");
  const actual = { router, aggregator };
  if (opts.expect && (opts.expect.router !== router || opts.expect.aggregator !== aggregator)) {
    throw new PeraError("soroswap_contracts_changed", "Soroswap reports other router/aggregator ids than the configured ones", {
      details: { expected: opts.expect, actual },
    });
  }
  return actual;
}

/**
 * A token from Soroswap's testnet list by code (case-insensitive), for deploy-time env loading.
 * Careful: the list's "USDC" (CB3TLW74…OV2F) is Soroswap's own SEP-41 test token, not Circle's
 * testnet USDC, which the list does not carry. In pera, "USDC" always means Circle's SAC.
 */
export async function resolveSoroswapToken(client: Pick<SoroswapClient, "tokens">, code: string): Promise<SoroswapToken> {
  const wanted = code.trim().toUpperCase();
  const matches = (await client.tokens()).filter((t) => t.code.toUpperCase() === wanted);
  if (matches.length === 0) throw new PeraError("soroswap_token_not_found", `Soroswap's testnet list has no ${wanted}`, { details: { code: wanted } });
  if (matches.length > 1) {
    throw new PeraError("soroswap_token_ambiguous", `Soroswap's testnet list has ${matches.length} tokens named ${wanted}`, {
      details: { code: wanted, contracts: matches.map((t) => t.contract) },
    });
  }
  const token = matches[0] as SoroswapToken;
  if (!isContractId(token.contract)) {
    throw new PeraError("soroswap_bad_response", `Soroswap lists ${wanted} with an invalid contract id`, { details: { code: wanted } });
  }
  return token;
}
