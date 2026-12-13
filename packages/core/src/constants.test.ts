import { Asset, Networks, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { CCTP, NETWORK_PASSPHRASE, USDC, XLM_SAC } from "./constants";
import { ContractIdSchema, EvmAddressSchema, GAddressSchema, IsoTimestampSchema, StroopsSchema } from "./types";

describe("constants", () => {
  it("pins Stellar testnet", () => {
    expect(NETWORK_PASSPHRASE).toBe(Networks.TESTNET);
  });

  it("derives the SAC ids from the assets", () => {
    expect(Asset.native().contractId(Networks.TESTNET)).toBe(XLM_SAC);
    expect(new Asset(USDC.code, USDC.issuer).contractId(Networks.TESTNET)).toBe(USDC.sac);
  });

  it("holds valid contract ids", () => {
    for (const id of [XLM_SAC, USDC.sac, CCTP.tokenMessengerMinter, CCTP.messageTransmitter]) {
      expect(StrKey.isValidContract(id)).toBe(true);
    }
  });
});

describe("shared schemas", () => {
  it("validates Stellar ids with checksums", () => {
    expect(GAddressSchema.safeParse(USDC.issuer).success).toBe(true);
    expect(GAddressSchema.safeParse(USDC.issuer.slice(0, -1) + "B").success).toBe(false);
    expect(GAddressSchema.safeParse(XLM_SAC).success).toBe(false);
    expect(ContractIdSchema.safeParse(XLM_SAC).success).toBe(true);
    expect(ContractIdSchema.safeParse(USDC.issuer).success).toBe(false);
  });

  it("normalises EVM addresses to lower case", () => {
    expect(EvmAddressSchema.parse("0xAbCdEf0123456789aBcDeF0123456789AbCdEf01")).toBe("0xabcdef0123456789abcdef0123456789abcdef01");
    expect(EvmAddressSchema.safeParse("0x1234").success).toBe(false);
  });

  it("accepts only canonical amounts and timestamps", () => {
    expect(StroopsSchema.safeParse("0").success).toBe(true);
    expect(StroopsSchema.safeParse("10000000").success).toBe(true);
    expect(StroopsSchema.safeParse("01").success).toBe(false);
    expect(StroopsSchema.safeParse("-1").success).toBe(false);
    expect(StroopsSchema.safeParse("1.5").success).toBe(false);
    expect(IsoTimestampSchema.safeParse("2026-12-13T10:00:00.000Z").success).toBe(true);
    expect(IsoTimestampSchema.safeParse("2026-12-13T10:00:00Z").success).toBe(false);
    expect(IsoTimestampSchema.safeParse("2026-02-30T10:00:00.000Z").success).toBe(false);
  });
});
