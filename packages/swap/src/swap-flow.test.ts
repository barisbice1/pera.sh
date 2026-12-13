import { USDC, XLM_SAC } from "@pera/core";
import { Asset } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { STRANGER, aggregatorQuoteReply, fakeSoroswapFetch, routerSwap, strictSendBody, swapTx } from "../testing";
import { findStrictSendPaths } from "./classic-paths";
import { buildPathPaymentTx } from "./classic-tx";
import type { FetchFn } from "./http";
import { createRequestQueue } from "./queue";
import { computeDestMin } from "./slippage";
import { createSoroswapClient } from "./soroswap-client";
import { loadSoroswapContracts, resolveSoroswapToken } from "./soroswap-contracts";
import { validateClassicSwapXdr } from "./validate-classic";
import { validateSoroswapXdr } from "./validate-soroswap";

const KEY = "sk_test_flow";
// The account the recorded swaps were simulated for (public key only).
const OWNER = routerSwap().owner;

const setup = (opts: Parameters<typeof fakeSoroswapFetch>[0] = {}) => {
  const fake = fakeSoroswapFetch(opts);
  const client = createSoroswapClient({ apiKey: KEY, fetch: fake.fetch, queue: createRequestQueue({ minIntervalMs: 0 }) });
  return { fake, client };
};

describe("A path offline: contracts and token at deploy time, then quote → build → validate", () => {
  it.each([
    ["router", {}],
    ["aggregator", { quote: aggregatorQuoteReply() }],
  ] as const)("%s route", async (kind, opts) => {
    const { fake, client } = setup(opts);
    const env = await loadSoroswapContracts(client);
    const soroswapUsdc = await resolveSoroswapToken(client, "USDC");
    const quote = await client.quote({ assetIn: XLM_SAC, assetOut: soroswapUsdc.contract, amount: "10000000", slippageBps: 50 });
    const { xdr } = await client.build({ quote, from: OWNER });
    expect(validateSoroswapXdr(xdr, { owner: OWNER, routerId: env.router, aggregatorId: env.aggregator, quote })).toMatchObject({ ok: true, kind });
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/testnet/router", "GET /api/testnet/aggregator", "GET /api/tokens", "POST /quote", "POST /quote/build"]);
    expect(fake.calls.every((c) => c.network === "testnet" && c.authorization === `Bearer ${KEY}`)).toBe(true);
    expect(fake.calls.at(-1)?.body).toEqual({ quote: quote.raw, from: OWNER });
  });

  it("denies a built XDR that pays someone else, whatever the API says", async () => {
    const env = await loadSoroswapContracts(setup().client);
    const foreign = swapTx({ kind: "router", owner: OWNER, contract: env.router, tokenIn: XLM_SAC, recipient: STRANGER, amountIn: 10_000_000n, minOut: 1_220_231n });
    const { client } = setup({ build: { status: 201, body: { xdr: foreign } } });
    const quote = await client.quote({ assetIn: XLM_SAC, assetOut: "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F", amount: "10000000", slippageBps: 50 });
    const { xdr } = await client.build({ quote, from: OWNER });
    const r = validateSoroswapXdr(xdr, { owner: OWNER, routerId: env.router, aggregatorId: env.aggregator });
    expect(r.ok ? [] : r.problems.map((p) => p.code)).toEqual(["recipient_not_owner"]);
  });
});

describe("B path offline: strict-send → destMin → path payment → validate", () => {
  it("turns the recorded Horizon path into an owner-only path payment", async () => {
    const horizon: FetchFn = async () => new Response(JSON.stringify(strictSendBody()), { status: 200 });
    const circleUsdc = new Asset(USDC.code, USDC.issuer);
    const [best] = await findStrictSendPaths({ sourceAsset: Asset.native(), sourceAmount: "100000000", destAsset: circleUsdc, destination: OWNER, fetch: horizon });
    if (!best) throw new Error("expected a path");
    const destMin = computeDestMin(best.destinationAmount, 50);
    expect(destMin).toBe(236_337_133n);
    const tx = buildPathPaymentTx({ owner: OWNER, sequence: "26635162906247169", sendAsset: best.sourceAsset, sendAmount: best.sourceAmount, destAsset: best.destAsset, destMin, path: best.path, addTrustline: true, now: Date.parse("2026-12-13T12:00:00Z") });
    expect(validateClassicSwapXdr(tx.xdr, { owner: OWNER })).toEqual({ ok: true, hashHex: tx.hashHex, maxTime: tx.maxTime });
  });
});
