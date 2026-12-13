import { Keypair, MuxedAccount, Account, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { XLM_SAC } from "@pera/core/constants";
import { assertAccountId, assertContractId, assertLedger, nowSeconds, parseSequence, resolveNow } from "./validate";

const G = Keypair.random().publicKey();
const INT64_MAX = (1n << 63n) - 1n;

describe("validate", () => {
  it("accepts plain G… accounts only", () => {
    expect(() => assertAccountId(G, "owner")).not.toThrow();
    const muxed = new MuxedAccount(new Account(G, "0"), "7").accountId();
    expect(StrKey.isValidMed25519PublicKey(muxed)).toBe(true);
    for (const bad of [muxed, XLM_SAC, G.toLowerCase(), "", 42, null]) {
      expect(() => assertAccountId(bad, "owner")).toThrow(expect.objectContaining({ code: "invalid_address", details: { field: "owner" } }));
    }
  });

  it("accepts C… contracts only", () => {
    expect(() => assertContractId(XLM_SAC, "contract")).not.toThrow();
    for (const bad of [G, XLM_SAC.slice(1), undefined]) {
      expect(() => assertContractId(bad, "contract")).toThrow(expect.objectContaining({ code: "invalid_contract" }));
    }
  });

  it("parses int64 sequences and leaves room for what the transaction adds", () => {
    expect(parseSequence("0")).toBe(0n);
    expect(parseSequence("123456789012345")).toBe(123456789012345n);
    expect(parseSequence((INT64_MAX - 1n).toString())).toBe(INT64_MAX - 1n);
    const bump = 1n + (1n << 32n);
    expect(parseSequence((INT64_MAX - bump).toString(), bump)).toBe(INT64_MAX - bump);
    expect(() => parseSequence((INT64_MAX - bump + 1n).toString(), bump)).toThrow(expect.objectContaining({ code: "invalid_sequence" }));
    for (const bad of [INT64_MAX.toString(), "-1", "01", "1.5", "1e3", " 1", "", "99999999999999999999", 5]) {
      expect(() => parseSequence(bad)).toThrow(expect.objectContaining({ code: "invalid_sequence" }));
    }
  });

  it("accepts uint32 ledgers above zero", () => {
    expect(() => assertLedger(1, "until")).not.toThrow();
    expect(() => assertLedger(0xffffffff, "until")).not.toThrow();
    for (const bad of [0, -1, 1.5, 0x100000000, Number.NaN, "5"]) {
      expect(() => assertLedger(bad, "until")).toThrow(expect.objectContaining({ code: "invalid_ledger" }));
    }
  });

  it("resolves the time a builder starts from", () => {
    expect(resolveNow(1_800_000_000)).toBe(1_800_000_000);
    const before = nowSeconds();
    expect(resolveNow(undefined)).toBeGreaterThanOrEqual(before);
    for (const bad of [0, -5, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => resolveNow(bad)).toThrow(expect.objectContaining({ code: "invalid_time" }));
    }
  });
});
