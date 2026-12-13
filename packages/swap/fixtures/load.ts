import { readFileSync } from "node:fs";

/** Fixture files, parsed. Their sources are listed in provenance.json. */
const load = <T>(name: string): T => JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8")) as T;

/** An unsigned swap tx simulated on testnet (recording auth) and assembled; never signed or sent. */
export interface SimulatedSwap {
  network: string;
  source: string;
  createdAt: string;
  owner: string;
  xlm: string;
  soroswapUsdc: string;
  pair: string;
  amountIn: string;
  amountOut: string;
  minOut: string;
  slippageBps: number;
  contract: string;
  function: string;
  xdr: string;
  maxTime: number;
}

export interface ContractSpecFixture {
  source: string;
  rpc: string;
  fetchedAt: string;
  contracts: Record<"router" | "aggregator", { id: string; functions: { name: string; inputs: { name: string; type: string }[]; output: string }[] }>;
}

export const routerSwap = (): SimulatedSwap => load("soroswap-router-swap.testnet.json");
export const aggregatorSwap = (): SimulatedSwap => load("soroswap-aggregator-swap.testnet.json");
export const quoteRouterBody = (): Record<string, unknown> => load("soroswap-quote.router.json");
export const quoteAggregatorBody = (): Record<string, unknown> => load("soroswap-quote.aggregator.json");
export const tokensBody = (): unknown => load("soroswap-tokens.testnet.json");
export const contractsBody = (): Record<"router" | "aggregator" | "factory", { address: string }> => load("soroswap-contracts.testnet.json");
export const error401Body = (): Record<string, unknown> => load("soroswap-error-401.json");
export const contractSpecs = (): ContractSpecFixture => load("soroswap-contract-specs.testnet.json");
export const strictSendBody = (): { _embedded: { records: Record<string, unknown>[] } } => load("horizon-strict-send.xlm-usdc.json");
export const openApiExcerpt = (): Record<string, unknown> => load("soroswap-openapi-excerpt.json");
