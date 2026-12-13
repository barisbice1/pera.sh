import { USDC, XLM_SAC } from "@pera/core";
import { Asset } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { gAddress } from "../testing/xdr";
import { assetContractId, horizonAssetName, resolveSwapAsset, toClassicAsset } from "./assets";

const SOROSWAP_USDC = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";

describe("resolveSwapAsset", () => {
  it("maps XLM and USDC (Circle's) to their SACs and classic forms", () => {
    for (const input of ["XLM", "xlm", XLM_SAC]) {
      const a = resolveSwapAsset(input);
      expect(a.contractId).toBe(XLM_SAC);
      expect(a.classic?.isNative()).toBe(true);
    }
    for (const input of ["USDC", " usdc ", USDC.sac]) {
      const a = resolveSwapAsset(input);
      expect(a.contractId).toBe(USDC.sac);
      expect(a.classic?.equals(new Asset(USDC.code, USDC.issuer))).toBe(true);
    }
  });

  it("keeps other contracts without a classic form unless a verified SAC mapping names one", () => {
    expect(resolveSwapAsset(SOROSWAP_USDC)).toEqual({ contractId: SOROSWAP_USDC, classic: null });
    const eurc = new Asset("EURC", gAddress(9));
    const sac = assetContractId(eurc);
    expect(resolveSwapAsset(sac, { [sac]: `EURC:${gAddress(9)}` }).classic?.equals(eurc)).toBe(true);
    expect(() => resolveSwapAsset(sac, { [sac]: `EURC:${gAddress(8)}` })).toThrow(expect.objectContaining({ code: "swap_invalid_asset" }));
  });

  it("rejects anything that is not XLM, USDC or a contract id", () => {
    for (const input of ["BTC", gAddress(3), "", "USDC:GBBD"]) {
      expect(() => resolveSwapAsset(input), input).toThrow(expect.objectContaining({ code: "swap_invalid_asset" }));
    }
  });
});

describe("classic asset helpers", () => {
  it("round-trips Horizon notation and matches the core SAC ids", () => {
    expect(toClassicAsset("native").isNative()).toBe(true);
    const usdc = toClassicAsset(`USDC:${USDC.issuer}`);
    expect(horizonAssetName(usdc)).toBe(`USDC:${USDC.issuer}`);
    expect(horizonAssetName(Asset.native())).toBe("native");
    expect(assetContractId(usdc)).toBe(USDC.sac);
    expect(assetContractId(Asset.native())).toBe(XLM_SAC);
    for (const bad of ["USDC", "USDC:nope", "TOOLONGASSETCODE:" + USDC.issuer]) {
      expect(() => toClassicAsset(bad), bad).toThrow(expect.objectContaining({ code: "swap_invalid_asset" }));
    }
  });
});
