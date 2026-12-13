import { USDC } from "@pera/core";
import { describe, expect, it } from "vitest";
import { fakeSoroswapFetch } from "../testing";
import type { FetchFn } from "./http";
import { createRequestQueue } from "./queue";
import { type SoroswapToken, createSoroswapClient } from "./soroswap-client";
import { loadSoroswapContracts, resolveSoroswapToken } from "./soroswap-contracts";

const ROUTER = "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD";
const AGGREGATOR = "CAFVGNF7WOVWGNGHHKDH2V7BR7FNPTHI46DNYVN4MGLZB4CS7QTRMXZ2";

/** A client whose fetch serves the recorded public responses by path. */
function recordedClient() {
  const fake = fakeSoroswapFetch();
  return { client: createSoroswapClient({ apiKey: "sk_test_x", fetch: fake.fetch, queue: createRequestQueue({ minIntervalMs: 0 }) }), calls: fake.calls };
}

describe("loadSoroswapContracts", () => {
  it("reads the router and aggregator ids from the API", async () => {
    const { client, calls } = recordedClient();
    expect(await loadSoroswapContracts(client)).toEqual({ router: ROUTER, aggregator: AGGREGATOR });
    expect(calls.map((c) => c.path)).toEqual(["/api/testnet/router", "/api/testnet/aggregator"]);
  });

  it("checks them against the configured ids when asked", async () => {
    const { client } = recordedClient();
    await expect(loadSoroswapContracts(client, { expect: { router: ROUTER, aggregator: AGGREGATOR } })).resolves.toEqual({ router: ROUTER, aggregator: AGGREGATOR });
    await expect(loadSoroswapContracts(client, { expect: { router: AGGREGATOR, aggregator: ROUTER } })).rejects.toMatchObject({
      code: "soroswap_contracts_changed",
      details: { actual: { router: ROUTER, aggregator: AGGREGATOR } },
    });
  });
});

describe("resolveSoroswapToken", () => {
  it("finds a token by code, case-insensitively", async () => {
    const { client } = recordedClient();
    const usdc = await resolveSoroswapToken(client, " usdc ");
    expect(usdc).toEqual({ code: "USDC", contract: "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F", name: "USDCoin", decimals: 7, issuer: null });
    // Soroswap's test USDC is a separate SEP-41 token, not Circle's testnet USDC.
    expect(usdc.contract).not.toBe(USDC.sac);
    expect((await resolveSoroswapToken(client, "XLM")).contract).toBe("CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC");
  });

  it("fails on unknown, ambiguous or malformed entries", async () => {
    const { client } = recordedClient();
    await expect(resolveSoroswapToken(client, "DOGE")).rejects.toMatchObject({ code: "soroswap_token_not_found" });
    const token = (contract: string): SoroswapToken => ({ code: "TWIN", contract, name: null, decimals: 7, issuer: null });
    const twins = { tokens: async () => [token(ROUTER), token(AGGREGATOR)] };
    await expect(resolveSoroswapToken(twins, "twin")).rejects.toMatchObject({ code: "soroswap_token_ambiguous", details: { contracts: [ROUTER, AGGREGATOR] } });
    await expect(resolveSoroswapToken({ tokens: async () => [token("CNOTACONTRACT")] }, "TWIN")).rejects.toMatchObject({ code: "soroswap_bad_response" });
  });

  it("fails when the list has no testnet entry", async () => {
    const fetch: FetchFn = async () => ({ status: 200, headers: new Headers(), text: async () => JSON.stringify([{ network: "mainnet", assets: [] }]) }) as unknown as Response;
    const client = createSoroswapClient({ apiKey: "sk_test_x", fetch, queue: createRequestQueue({ minIntervalMs: 0 }) });
    await expect(resolveSoroswapToken(client, "USDC")).rejects.toMatchObject({ code: "soroswap_bad_response" });
  });
});
