import { USDC, XLM_SAC } from "@pera/core/constants";
import { describe, expect, it } from "vitest";
import { DEMO_CONTRACT, NOW, OWNER, PAYEE, TOKEN_A, basePolicyInput } from "../testing/fixtures";
import { defaultPolicy } from "./defaults";
import { DAY_MS, DomainSchema, GrantRulesSchema, PolicySchema, normalizeDomain } from "./schema";

describe("normalizeDomain", () => {
  it.each([
    ["api.example.com", "api.example.com"],
    ["  API.Example.COM ", "api.example.com"],
    ["Bücher.Example", "xn--bcher-kva.example"],
    ["münchen.de", "xn--mnchen-3ya.de"],
    ["xn--bcher-kva.example", "xn--bcher-kva.example"],
    ["example。com", "example.com"],
    ["*.Example.COM", "*.example.com"],
    ["*.bücher.example", "*.xn--bcher-kva.example"],
    ["a.b.example.com", "a.b.example.com"],
    ["1.2.3.4.example", "1.2.3.4.example"],
  ])("normalises %j to %j", (input, expected) => {
    expect(normalizeDomain(input)).toBe(expected);
  });

  it.each([
    ["an IPv4 literal", "1.2.3.4"],
    ["a loopback IPv4 literal", "127.0.0.1"],
    ["a hex IPv4 literal", "0x7f.1"],
    ["a short IPv4 literal", "127.1"],
    ["a bracketed IPv6 literal", "[::1]"],
    ["a bare IPv6 literal", "::1"],
    ["a wildcard IP", "*.1.2.3.4"],
    ["a single label", "localhost"],
    ["a wildcard over a TLD", "*.com"],
    ["a nested wildcard", "*.*.example.com"],
    ["a wildcard inside a label", "a*.example.com"],
    ["a port", "example.com:443"],
    ["a scheme", "https://example.com"],
    ["a path", "example.com/pay"],
    ["credentials", "user@example.com"],
    ["a query", "example.com?x=1"],
    ["an empty label", "a..example.com"],
    ["a trailing dot", "example.com."],
    ["a label starting with a hyphen", "-a.example.com"],
    ["an empty string", ""],
    ["a bare wildcard", "*."],
  ])("rejects %s (%j)", (_name, input) => {
    expect(normalizeDomain(input)).toBeNull();
  });

  it("is what DomainSchema applies", () => {
    expect(DomainSchema.parse("*.Bücher.Example")).toBe("*.xn--bcher-kva.example");
    expect(DomainSchema.safeParse("10.0.0.1").success).toBe(false);
  });
});

describe("PolicySchema", () => {
  it("normalises lists (sorted, unique), domains and the EVM address", () => {
    const p = PolicySchema.parse({
      ...basePolicyInput(),
      autoTools: ["write", "pay", "write"],
      payPayees: [PAYEE, OWNER, PAYEE],
      payDomains: ["Pay.Demo.Example", "*.Bücher.Example"],
      bridgeDestination: `0x${"AB".repeat(20)}`,
    });
    expect(p.autoTools).toEqual(["pay", "write"]);
    expect(p.payPayees).toEqual([OWNER, PAYEE].sort());
    expect(p.payDomains).toEqual(["*.xn--bcher-kva.example", "pay.demo.example"]);
    expect(p.bridgeDestination).toBe(`0x${"ab".repeat(20)}`);
  });

  it("requires perCall and daily to cap the same assets", () => {
    const r = PolicySchema.safeParse({ ...basePolicyInput(), perCall: { [USDC.sac]: "1" }, daily: { [XLM_SAC]: "1" } });
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.message)).toContain("perCall and daily must cap the same assets");
  });

  it("rejects a daily cap below the per-call cap", () => {
    const r = PolicySchema.safeParse({ ...basePolicyInput(), perCall: { [USDC.sac]: "10" }, daily: { [USDC.sac]: "9" } });
    expect(r.error?.issues).toEqual([expect.objectContaining({ path: ["daily", USDC.sac], message: "the daily cap is below the per-call cap" })]);
  });

  it("allows an empty cap set (then nothing can be allowed without asking)", () => {
    expect(PolicySchema.safeParse({ ...basePolicyInput(), perCall: {}, daily: {} }).success).toBe(true);
  });

  it("reports a malformed cap amount as an issue instead of throwing", () => {
    const r = PolicySchema.safeParse({ ...basePolicyInput(), perCall: { [USDC.sac]: "abc" }, daily: { [USDC.sac]: "5" } });
    expect(r.success).toBe(false);
    const r2 = PolicySchema.safeParse({ ...basePolicyInput(), perCall: { [USDC.sac]: "1" }, daily: { [USDC.sac]: "-5" } });
    expect(r2.success).toBe(false);
  });

  it("rejects unknown fields, keys that are not contract ids, and payees that are not G addresses", () => {
    expect(PolicySchema.safeParse({ ...basePolicyInput(), swapRecipient: OWNER }).success).toBe(false);
    expect(PolicySchema.safeParse({ ...basePolicyInput(), perCall: { XLM: "1" }, daily: { XLM: "1" } }).success).toBe(false);
    expect(PolicySchema.safeParse({ ...basePolicyInput(), payPayees: [DEMO_CONTRACT] }).success).toBe(false);
  });
});

describe("defaultPolicy", () => {
  it("is valid, asks for everything, and caps USDC 1/5 and XLM 10/100", () => {
    const p = defaultPolicy({ demoContractId: DEMO_CONTRACT, demoResourceHost: "Demo.Bücher.Example" });
    expect(p.autoTools).toEqual([]);
    expect(p.perCall).toEqual({ [USDC.sac]: "10000000", [XLM_SAC]: "100000000" });
    expect(p.daily).toEqual({ [USDC.sac]: "50000000", [XLM_SAC]: "1000000000" });
    expect(p.writeContracts).toEqual([DEMO_CONTRACT]);
    expect(p.payDomains).toEqual(["demo.xn--bcher-kva.example"]);
    expect(p.payPayees).toEqual([]);
    expect(p.bridgeDestination).toBeNull();
  });

  it("has empty allowlists without demo settings", () => {
    const p = defaultPolicy();
    expect(p.writeContracts).toEqual([]);
    expect(p.payDomains).toEqual([]);
  });
});

describe("GrantRulesSchema", () => {
  const rules = {
    ...basePolicyInput(),
    wallet: OWNER,
    signerId: "kq_test",
    network: "stellar:testnet",
    agentTokenHashes: [TOKEN_A],
    createdAt: new Date(NOW).toISOString(),
    expiresAt: new Date(NOW + 7 * DAY_MS).toISOString(),
  };

  it("accepts a 7-day grant", () => {
    expect(GrantRulesSchema.safeParse(rules).success).toBe(true);
  });

  it("rejects more than 30 days, a non-positive window, other networks and non-canonical timestamps", () => {
    expect(GrantRulesSchema.safeParse({ ...rules, expiresAt: new Date(NOW + 30 * DAY_MS + 1).toISOString() }).success).toBe(false);
    expect(GrantRulesSchema.safeParse({ ...rules, expiresAt: rules.createdAt }).success).toBe(false);
    expect(GrantRulesSchema.safeParse({ ...rules, network: "stellar:pubnet" }).success).toBe(false);
    expect(GrantRulesSchema.safeParse({ ...rules, createdAt: "2026-12-13T10:00:00Z" }).success).toBe(false);
  });

  it("reports malformed timestamps once, without a spurious window issue", () => {
    const r = GrantRulesSchema.safeParse({ ...rules, createdAt: "yesterday" });
    expect(r.error?.issues.every((i) => i.path[0] === "createdAt")).toBe(true);
  });
});
