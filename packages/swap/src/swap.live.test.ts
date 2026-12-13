import { USDC, XLM_SAC } from "@pera/core";
import { Asset } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { contractsBody, routerSwap } from "../fixtures/load";
import { findStrictSendPaths } from "./classic-paths";
import { buildPathPaymentTx } from "./classic-tx";
import { computeDestMin } from "./slippage";
import { createSoroswapClient } from "./soroswap-client";
import { loadSoroswapContracts, resolveSoroswapToken } from "./soroswap-contracts";
import { validateClassicSwapXdr } from "./validate-classic";
import { validateSoroswapXdr } from "./validate-soroswap";

// A funded testnet account known only by its public key: nothing here is signed or submitted.
const OWNER = routerSwap().owner;
const KEY = process.env.SOROSWAP_API_KEY;
const CIRCLE_USDC = new Asset(USDC.code, USDC.issuer);

describe("Horizon strict-send (testnet)", () => {
  it("finds XLM → Circle USDC paths and turns the best one into a valid unsigned path payment", async () => {
    const paths = await findStrictSendPaths({ sourceAsset: Asset.native(), sourceAmount: "100000000", destAsset: CIRCLE_USDC, destination: OWNER });
    for (const p of paths) {
      expect(p.destAsset.equals(CIRCLE_USDC)).toBe(true);
      expect(p.sourceAmount).toBe("100000000");
    }
    const best = paths[0];
    console.info(`strict-send 10 XLM → USDC: ${paths.length} path(s), best ${best?.destinationAmount ?? "none"} stroops`);
    if (!best) return;
    const tx = buildPathPaymentTx({
      owner: OWNER,
      sequence: "1",
      sendAsset: best.sourceAsset,
      sendAmount: best.sourceAmount,
      destAsset: best.destAsset,
      destMin: computeDestMin(best.destinationAmount, 50),
      path: best.path,
      addTrustline: true,
    });
    expect(validateClassicSwapXdr(tx.xdr, { owner: OWNER })).toMatchObject({ ok: true, hashHex: tx.hashHex });
  });
});

describe("Soroswap public routes (testnet)", () => {
  // These routes answer without a valid key; a placeholder keeps the client's Bearer contract.
  const client = createSoroswapClient({ apiKey: KEY ?? "sk_placeholder_public_routes" });

  it("still serves the router and aggregator recorded in fixtures", async () => {
    const recorded = contractsBody();
    expect(await loadSoroswapContracts(client)).toEqual({ router: recorded.router.address, aggregator: recorded.aggregator.address });
  });

  it("lists Soroswap's own test USDC, not Circle's", async () => {
    const usdc = await resolveSoroswapToken(client, "USDC");
    expect(usdc.contract).toBe("CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F");
    expect(usdc.contract).not.toBe(USDC.sac);
  });
});

describe.skipIf(!KEY)("Soroswap quote and build (testnet, needs SOROSWAP_API_KEY)", () => {
  it("quotes XLM → Soroswap USDC, builds for the owner and passes validation", async () => {
    const client = createSoroswapClient({ apiKey: KEY ?? "" });
    const contracts = await loadSoroswapContracts(client);
    const usdc = await resolveSoroswapToken(client, "USDC");
    const quote = await client.quote({ assetIn: XLM_SAC, assetOut: usdc.contract, amount: "10000000", slippageBps: 50 });
    const { xdr } = await client.build({ quote, from: OWNER });
    const r = validateSoroswapXdr(xdr, { owner: OWNER, routerId: contracts.router, aggregatorId: contracts.aggregator, quote });
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
  });
});
