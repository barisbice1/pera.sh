import { HORIZON_URL, USDC } from "@pera/core";
import { Asset } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { strictSendBody } from "../fixtures/load";
import { OWNER, gAddress } from "../testing/xdr";
import { findStrictSendPaths } from "./classic-paths";
import type { FetchFn } from "./http";

const USDC_ASSET = new Asset(USDC.code, USDC.issuer);
const OTHER = new Asset("EURC", gAddress(9));

function horizon(status: number, body: unknown) {
  const urls: URL[] = [];
  const fetch: FetchFn = async (url) => {
    urls.push(new URL(url));
    const text = JSON.stringify(body);
    return { status, headers: new Headers(), text: async () => text } as unknown as Response;
  };
  return { fetch, urls };
}

const record = (destination: string, path: Array<Record<string, string>> = [], overrides: Record<string, unknown> = {}) => ({
  source_asset_type: "native",
  source_amount: "10.0000000",
  destination_asset_type: "credit_alphanum4",
  destination_asset_code: "USDC",
  destination_asset_issuer: USDC.issuer,
  destination_amount: destination,
  path,
  ...overrides,
});

describe("findStrictSendPaths", () => {
  it("queries /paths/strict-send by destination asset and parses the testnet response", async () => {
    const h = horizon(200, strictSendBody());
    const paths = await findStrictSendPaths({ sourceAsset: Asset.native(), sourceAmount: "100000000", destAsset: USDC_ASSET, destination: OWNER, fetch: h.fetch });
    const url = h.urls[0];
    expect(url?.origin + (url?.pathname ?? "")).toBe(`${HORIZON_URL}/paths/strict-send`);
    expect(Object.fromEntries(url?.searchParams ?? [])).toEqual({
      source_asset_type: "native",
      source_amount: "10",
      destination_assets: `USDC:${USDC.issuer}`,
    });
    // Horizon refuses destination_account together with destination_assets.
    expect(url?.searchParams.has("destination_account")).toBe(false);
    expect(paths).toHaveLength(1);
    expect(paths[0]?.sourceAmount).toBe("100000000");
    expect(paths[0]?.destinationAmount).toBe("237524757");
    expect(paths[0]?.path).toEqual([]);
    expect(paths[0]?.sourceAsset.isNative()).toBe(true);
    expect(paths[0]?.destAsset.equals(USDC_ASSET)).toBe(true);
  });

  it("sends credit source assets with code and issuer", async () => {
    const h = horizon(200, { _embedded: { records: [] } });
    await findStrictSendPaths({ sourceAsset: USDC_ASSET, sourceAmount: 12_345_678n, destAsset: Asset.native(), fetch: h.fetch, horizonUrl: "https://horizon.example/" });
    expect(h.urls[0]?.origin).toBe("https://horizon.example");
    expect(Object.fromEntries(h.urls[0]?.searchParams ?? [])).toEqual({
      source_asset_type: "credit_alphanum4",
      source_asset_code: "USDC",
      source_asset_issuer: USDC.issuer,
      source_amount: "1.2345678",
      destination_assets: "native",
    });
  });

  it("orders by output, then shorter path, and keeps intermediate assets", async () => {
    const hop = { asset_type: "credit_alphanum4", asset_code: "EURC", asset_issuer: gAddress(9) };
    const h = horizon(200, { _embedded: { records: [record("20.0000000"), record("23.5000000", [hop]), record("23.5000000")] } });
    const paths = await findStrictSendPaths({ sourceAsset: Asset.native(), sourceAmount: "100000000", destAsset: USDC_ASSET, fetch: h.fetch });
    expect(paths.map((p) => [p.destinationAmount, p.path.length])).toEqual([
      ["235000000", 0],
      ["235000000", 1],
      ["200000000", 0],
    ]);
    expect(paths[1]?.path[0]?.equals(OTHER)).toBe(true);
  });

  it("skips records that do not answer the question asked", async () => {
    const records = [
      record("1.0000000", [], { destination_asset_code: "EURC", destination_asset_issuer: gAddress(9) }),
      record("1.0000000", [], { source_amount: "9.0000000" }),
      record("0.0000000"),
      record("1.00000001"),
      record("1.0000000", [{ asset_type: "liquidity_pool_shares" }]),
      record("1.0000000", Array.from({ length: 6 }, () => ({ asset_type: "native" }))),
      record("2.0000000"),
    ];
    const h = horizon(200, { _embedded: { records } });
    const paths = await findStrictSendPaths({ sourceAsset: Asset.native(), sourceAmount: "100000000", destAsset: USDC_ASSET, fetch: h.fetch });
    expect(paths.map((p) => p.destinationAmount)).toEqual(["20000000"]);
  });

  it("maps Horizon errors and unexpected bodies", async () => {
    const bad = horizon(400, { title: "Bad Request", detail: "Both fields cannot be present." });
    await expect(findStrictSendPaths({ sourceAsset: Asset.native(), sourceAmount: "1", destAsset: USDC_ASSET, fetch: bad.fetch })).rejects.toMatchObject({
      code: "horizon_paths_failed",
      details: { status: 400, detail: "Both fields cannot be present." },
    });
    const odd = horizon(200, { records: [] });
    await expect(findStrictSendPaths({ sourceAsset: Asset.native(), sourceAmount: "1", destAsset: USDC_ASSET, fetch: odd.fetch })).rejects.toMatchObject({ code: "horizon_bad_response" });
  });

  it("rejects bad input before any request", async () => {
    const h = horizon(200, strictSendBody());
    await expect(findStrictSendPaths({ sourceAsset: Asset.native(), sourceAmount: "0", destAsset: USDC_ASSET, fetch: h.fetch })).rejects.toMatchObject({ code: "swap_invalid_amount" });
    await expect(findStrictSendPaths({ sourceAsset: Asset.native(), sourceAmount: "1.5", destAsset: USDC_ASSET, fetch: h.fetch })).rejects.toMatchObject({ code: "swap_invalid_amount" });
    await expect(findStrictSendPaths({ sourceAsset: USDC_ASSET, sourceAmount: "1", destAsset: USDC_ASSET, fetch: h.fetch })).rejects.toMatchObject({ code: "swap_same_asset" });
    expect(h.urls).toHaveLength(0);
  });
});
