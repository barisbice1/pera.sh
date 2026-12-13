import { describe, expect, it } from "vitest";
import { DEMO_CONTRACT, NOW, OWNER, TOKEN_A, TOKEN_B, makePolicy } from "../testing/fixtures";
import { buildGrantRules, verifyGrantRules } from "./grant";
import { canonicalHash, canonicalize, grantRulesHash } from "./hash";
import { DAY_MS, type Policy } from "./schema";

const policy = makePolicy();
const base = {
  policy,
  wallet: OWNER,
  signerId: "kq_test",
  agentTokenHashes: [TOKEN_B, TOKEN_A, TOKEN_B],
  createdAt: new Date(NOW),
  expiresAt: new Date(NOW + 7 * DAY_MS),
};

describe("buildGrantRules", () => {
  it("copies the policy fields and adds the grant fields, normalised", () => {
    const rules = buildGrantRules(base);
    expect(rules).toEqual({
      version: 1,
      autoTools: ["bridge", "pay", "sign", "swap", "write"],
      perCall: policy.perCall,
      daily: policy.daily,
      writeContracts: [DEMO_CONTRACT],
      payPayees: policy.payPayees,
      payDomains: policy.payDomains,
      bridgeDestination: policy.bridgeDestination,
      wallet: OWNER,
      signerId: "kq_test",
      network: "stellar:testnet",
      agentTokenHashes: [TOKEN_A, TOKEN_B],
      createdAt: "2026-12-13T10:00:00.000Z",
      expiresAt: "2026-12-20T10:00:00.000Z",
    });
  });

  it("ignores anything on the policy object that is not a policy field", () => {
    const rules = buildGrantRules({ ...base, policy: { ...policy, note: "x" } as Policy });
    expect(rules).not.toHaveProperty("note");
  });

  it("accepts exactly 30 days", () => {
    expect(() => buildGrantRules({ ...base, expiresAt: new Date(NOW + 30 * DAY_MS) })).not.toThrow();
  });

  it.each<[string, Partial<typeof base>]>([
    ["a grant longer than 30 days", { expiresAt: new Date(NOW + 30 * DAY_MS + 1) }],
    ["an expiry before the start", { expiresAt: new Date(NOW - 1) }],
    ["an invalid date", { createdAt: new Date(Number.NaN) }],
    ["no assistant", { agentTokenHashes: [] }],
    ["a token hash that is not lower-case sha256 hex", { agentTokenHashes: ["A".repeat(64)] }],
    ["a wallet that is not a G address", { wallet: DEMO_CONTRACT }],
    ["an empty signer id", { signerId: "" }],
  ])("rejects %s", (_name, override) => {
    expect(() => buildGrantRules({ ...base, ...override })).toThrow(expect.objectContaining({ code: "grant_rules_invalid" }));
  });

  it("never puts token hashes into the error message", () => {
    try {
      buildGrantRules({ ...base, agentTokenHashes: [TOKEN_A, "z".repeat(64)] });
      expect.unreachable();
    } catch (e) {
      expect(String((e as Error).message)).not.toContain(TOKEN_A);
    }
  });
});

describe("verifyGrantRules", () => {
  const rules = buildGrantRules(base);
  const hash = grantRulesHash(rules);

  it("accepts the published rules for the on-chain hash (object, JSON text, upper-case hash)", () => {
    expect(verifyGrantRules(rules, hash)).toEqual({ ok: true, rules, hash });
    expect(verifyGrantRules(JSON.stringify(rules), hash)).toEqual({ ok: true, rules, hash });
    expect(verifyGrantRules(JSON.parse(JSON.stringify(rules)), hash.toUpperCase())).toEqual({ ok: true, rules, hash });
  });

  it("rejects rules that do not hash to the on-chain value", () => {
    expect(verifyGrantRules(rules, "0".repeat(64))).toEqual({ ok: false, reason: "hash_mismatch" });
    const widened = { ...rules, perCall: { ...rules.perCall, [Object.keys(rules.perCall)[0]!]: "999999999999" } };
    expect(verifyGrantRules(widened, hash)).toEqual({ ok: false, reason: "hash_mismatch" });
  });

  it("rejects a malformed expected hash", () => {
    expect(verifyGrantRules(rules, "abc")).toEqual({ ok: false, reason: "invalid_expected_hash" });
    expect(verifyGrantRules(rules, `${hash}0`)).toEqual({ ok: false, reason: "invalid_expected_hash" });
  });

  it("rejects JSON text that does not parse", () => {
    expect(verifyGrantRules("{", hash)).toEqual({ ok: false, reason: "invalid_json" });
  });

  it("rejects values JCS cannot represent", () => {
    expect(verifyGrantRules({ ...rules, extra: undefined }, hash)).toMatchObject({ ok: false, reason: "not_canonicalizable" });
  });

  it("rejects JSON whose hash matches but which is not a grant rule set", () => {
    const other = { hello: "world" };
    expect(verifyGrantRules(other, canonicalHash(other))).toMatchObject({ ok: false, reason: "invalid_rules" });
  });

  it("hashes the input as given, never normalised first", () => {
    // The same rules with the agents in reverse order: the owner signed this exact JSON.
    const unsorted = { ...rules, agentTokenHashes: [TOKEN_B, TOKEN_A] };
    const signedHash = canonicalHash(unsorted);
    expect(signedHash).not.toBe(hash);
    // Hash matches (no normalisation before hashing), but the schema would rewrite the lists.
    expect(verifyGrantRules(unsorted, signedHash)).toEqual({ ok: false, reason: "not_normalized" });
    // Normalising first would have produced the other hash.
    expect(verifyGrantRules(unsorted, hash)).toEqual({ ok: false, reason: "hash_mismatch" });
  });

  it("refuses a mixed-case bridge destination even with a matching hash", () => {
    const mixed = { ...rules, bridgeDestination: `0x${"AB".repeat(20)}` };
    expect(verifyGrantRules(mixed, canonicalHash(mixed))).toEqual({ ok: false, reason: "not_normalized" });
  });

  it("returns rules that hash to the expected value", () => {
    const r = verifyGrantRules(JSON.stringify(rules), hash);
    expect(r.ok && canonicalize(r.rules) === canonicalize(rules) && grantRulesHash(r.rules) === hash).toBe(true);
  });
});
