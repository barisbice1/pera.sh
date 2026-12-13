import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { randomCallArb, scenarioArb, type RandomCall } from "../testing/arbitraries";
import { LEDGER, NOW, OWNER, TOKEN_A, TOKEN_B, grantFor, registry } from "../testing/fixtures";
import { evaluate, type ChainState, type EffectsEvaluation, type GrantState, type RequestEvaluation } from "./evaluate";

const RUNS = { numRuns: 400 };

function effectsOf(c: RandomCall, grant: GrantState | null, chain: ChainState | null, caller = TOKEN_A): EffectsEvaluation {
  return { phase: "effects", tool: c.tool, facts: c.facts, steps: c.steps, owner: OWNER, policy: c.policy, grant, chain, caller, usage: c.usage, now: NOW, registry };
}

function requestOf(c: RandomCall, grant: GrantState | null, chain: ChainState | null): RequestEvaluation {
  return { phase: "request", tool: c.tool, facts: c.facts, owner: OWNER, policy: c.policy, grant, chain, caller: TOKEN_A, usage: c.usage, now: NOW, registry };
}

const anyCall = fc.oneof(scenarioArb, randomCallArb);

/** Grant states that must never change a deny: valid, tampered, inactive, expired, foreign caller. */
const grantVariantArb = fc.constantFrom("valid", "wrong_hash", "no_entry", "ended", "recorded", "expired", "other_caller", "no_chain");

function withVariant(c: RandomCall, variant: string): EffectsEvaluation {
  const { grant, chain } = grantFor(c.policy, variant === "expired" ? { createdAt: new Date(NOW - 7_200_000), expiresAt: new Date(NOW - 1) } : {});
  switch (variant) {
    case "wrong_hash":
      return effectsOf(c, grant, { ...chain, grantHash: "f".repeat(64) });
    case "no_entry":
      return effectsOf(c, grant, { grantHash: null, ledger: LEDGER });
    case "ended":
      return effectsOf(c, { ...grant, status: "ended", endReason: "kill_switch" }, chain);
    case "recorded":
      return effectsOf(c, { ...grant, status: "recorded" }, chain);
    case "other_caller":
      return effectsOf(c, grant, chain, TOKEN_B);
    case "no_chain":
      return effectsOf(c, grant, null);
    default:
      return effectsOf(c, grant, chain);
  }
}

describe("evaluate properties", () => {
  it("(1) without a grant nothing is ever allowed", () => {
    fc.assert(
      fc.property(anyCall, (c) => {
        expect(evaluate(effectsOf(c, null, null)).verdict).not.toBe("allow");
        expect(evaluate(requestOf(c, null, null)).verdict).not.toBe("allow");
      }),
      RUNS,
    );
  });

  it("(2) a deny and its code and reason are the same with or without an active grant", () => {
    fc.assert(
      fc.property(anyCall, grantVariantArb, (c, variant) => {
        const askFirst = evaluate(effectsOf(c, null, null));
        const withGrant = evaluate(withVariant(c, variant));
        if (askFirst.verdict === "deny" || withGrant.verdict === "deny") expect(withGrant).toEqual(askFirst);
      }),
      RUNS,
    );
  });

  it("(3) phase request only denies or continues, whatever the grant", () => {
    fc.assert(
      fc.property(anyCall, fc.boolean(), (c, granted) => {
        const g = granted ? grantFor(c.policy) : { grant: null, chain: null };
        const d = evaluate(requestOf(c, g.grant, g.chain));
        expect(["deny", "continue"]).toContain(d.verdict);
        if (d.verdict === "deny") expect(evaluate(requestOf(c, null, null))).toEqual(d);
      }),
      RUNS,
    );
  });

  it("(4) with a wrong on-chain hash or a caller outside the grant nothing is allowed", () => {
    fc.assert(
      fc.property(anyCall, fc.boolean(), fc.stringMatching(/^[0-9a-f]{64}$/), (c, wrongHash, hex) => {
        const { grant, chain } = grantFor(c.policy);
        fc.pre(!wrongHash || hex !== chain.grantHash);
        const input = wrongHash ? effectsOf(c, grant, { ...chain, grantHash: hex }) : effectsOf(c, grant, chain, TOKEN_B);
        expect(evaluate(input).verdict).not.toBe("allow");
      }),
      RUNS,
    );
  });

  it("deny never depends on the clock", () => {
    fc.assert(
      fc.property(anyCall, fc.integer({ min: -86_400_000, max: 40 * 86_400_000 }), (c, shift) => {
        const { grant, chain } = grantFor(c.policy);
        const base = evaluate(effectsOf(c, grant, chain));
        const later = evaluate({ ...effectsOf(c, grant, chain), now: NOW + shift });
        if (base.verdict === "deny" || later.verdict === "deny") expect(later).toEqual(base);
      }),
      RUNS,
    );
  });

  it("the scenario generator exercises allow, ask and deny (properties are not vacuous)", () => {
    const counts = { allow: 0, ask: 0, deny: 0 };
    for (const c of fc.sample(scenarioArb, { numRuns: 600, seed: 42 })) {
      const { grant, chain } = grantFor(c.policy);
      counts[evaluate(effectsOf(c, grant, chain)).verdict] += 1;
    }
    expect(counts.allow).toBeGreaterThan(60);
    expect(counts.ask).toBeGreaterThan(60);
    expect(counts.deny).toBeGreaterThan(60);
  });

  it("random calls reach every verdict", () => {
    const seen = new Set<string>();
    for (const c of fc.sample(randomCallArb, { numRuns: 3000, seed: 7 })) {
      const { grant, chain } = grantFor(c.policy);
      seen.add(evaluate(effectsOf(c, grant, chain)).verdict);
    }
    expect(seen).toEqual(new Set(["allow", "ask", "deny"]));
  });
});
