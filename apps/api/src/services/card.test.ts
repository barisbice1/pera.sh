import { NETWORK_PASSPHRASE, USDC, XLM_SAC } from "@pera/core";
import { defaultRegistry, type DecodedEffects, type RequestFacts } from "@pera/policy";
import { ALICE, BOB, OWNER, buildTx, contract, decode } from "@pera/stellar/testing";
import { Asset, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { buildCard, cardMovedValue, cardRecipients, compareCards, type CardInput } from "./card";

const registry = defaultRegistry();
const SPENDER = contract(21);
const NOW = Date.parse("2026-12-14T12:00:00Z");

/** Effects with every field at its quiet default; tests set what they look at. */
function effects(over: Partial<DecodedEffects> = {}): DecodedEffects {
  return {
    kind: "transaction",
    network: "stellar:testnet",
    source: OWNER,
    feeSource: OWNER,
    ops: [],
    soroban: false,
    hostFunction: null,
    declaredFee: null,
    simulatedFee: null,
    timeBounds: { minTime: 0, maxTime: 2_000_000_000 },
    preconditions: [],
    simulated: false,
    outflows: [],
    inflows: [],
    allowances: [],
    calls: [],
    authExpirations: [],
    dataWrites: [],
    message: null,
    contracts: [],
    fullyDecoded: true,
    notes: [],
    ...over,
  };
}

const paymentEffects = (destination: string, xlm: string, maxTime = 2_000_000_000) =>
  decode(buildTx(OWNER, [Operation.payment({ destination, asset: Asset.native(), amount: xlm })], { timeBounds: [0, maxTime] }), null, OWNER);

const signFacts = (e: DecodedEffects): RequestFacts => ({ tool: "sign", kind: "transaction", effects: e });

const def = {
  name: "sign" as const,
  cardTitle: (intent: unknown) => `Pay ${(intent as { amount: string }).amount} XLM`,
  steps: () => ["payment"],
};

function input(over: Partial<CardInput> = {}): CardInput {
  const e = paymentEffects(ALICE, "1");
  return {
    def,
    intent: { amount: "1" },
    facts: signFacts(e),
    steps: [{ effects: e, summary: [{ label: "To", value: ALICE }], warnings: ["Check the recipient."] }],
    decision: { rule: "no_grant", reason: "No auto grant is active: the owner decides." },
    reason: "pay Alice back",
    now: NOW,
    owner: OWNER,
    registry,
    ...over,
  };
}

describe("buildCard", () => {
  it("fills every field from the tool, the steps and the decision", () => {
    const card = buildCard(input());
    expect(card).toEqual({
      tool: "sign",
      title: "Pay 1 XLM",
      reason: "pay Alice back",
      network: "stellar:testnet",
      rule: "no_grant",
      ruleText: "No auto grant is active: the owner decides.",
      steps: ["payment"],
      items: [
        { label: "To", value: ALICE },
        { label: "Network", value: "Stellar testnet" },
        { label: "Network fee (at most)", value: "0.00001 XLM" },
      ],
      warnings: ["Check the recipient."],
      effects: [input().steps[0]!.effects],
      facts: input().facts,
      // 1 XLM plus the 100-stroop fee the owner pays (callOutflows counts fees as XLM).
      outflows: { [XLM_SAC]: "10000100" },
      recipients: [ALICE],
      createdAt: "2026-12-14T12:00:00.000Z",
    });
  });

  it("collects recipients from outflows, allowances and payment destinations, without the owner", () => {
    const multi = effects({
      outflows: [
        { asset: USDC.sac, amount: "5", counterparty: BOB, source: "sac_event", verifiedSac: true },
        { asset: USDC.sac, amount: "1", counterparty: OWNER, source: "sac_event", verifiedSac: true },
      ],
      allowances: [{ asset: USDC.sac, spender: SPENDER, amount: "7", expirationLedger: 10, source: "sac_event", verifiedSac: true }],
      ops: [
        { index: 0, type: "createAccount", source: null, details: { destination: ALICE } },
        { index: 1, type: "manageData", source: null, details: { name: "x" } },
      ],
    });
    expect(cardRecipients([multi], OWNER)).toEqual([ALICE, BOB, SPENDER].sort());
  });

  it("sums outflows and fees over every step built so far", () => {
    const first = effects({ declaredFee: "200", allowances: [{ asset: USDC.sac, spender: SPENDER, amount: "30", expirationLedger: 5, source: "sac_event", verifiedSac: true }] });
    const second = effects({ declaredFee: "300", feeSource: BOB, outflows: [{ asset: USDC.sac, amount: "20", counterparty: SPENDER, source: "sac_event", verifiedSac: true }] });
    const card = buildCard(input({ def: { ...def, name: "write", steps: () => ["approve", "use"] }, facts: { tool: "write", contract: SPENDER, fn: "use" }, steps: [{ effects: first }, { effects: second }] }));
    // Only the fee the owner pays counts; BOB pays the second step's fee.
    expect(card.outflows).toEqual({ [USDC.sac]: "50", [XLM_SAC]: "200" });
    expect(card.items).toContainEqual({ label: "Network fee (at most)", value: "0.00002 XLM" });
    expect(card.steps).toEqual(["approve", "use"]);
    expect(card.effects).toEqual([first, second]);
  });

  it("warns about what kept the call out of auto, once each", () => {
    const noExpiry = paymentEffects(ALICE, "1", 0);
    const undecoded = effects({ soroban: true, simulated: false, fullyDecoded: false, notes: ["Not simulated."] });
    const card = buildCard(
      input({
        def: { ...def, steps: () => ["a", "b"] },
        steps: [
          { effects: noExpiry, warnings: ["dup", "dup"] },
          { effects: undecoded, warnings: ["dup"] },
        ],
      }),
    );
    expect(card.warnings).toEqual([
      "dup",
      "This transaction never expires (no maxTime) (step 1).",
      "The transaction could not be simulated (step 2); its effects are not known.",
      "Some effects could not be decoded with certainty (step 2). Not simulated.",
    ]);
  });

  it("shows and counts a fee bump's inner fee as the owner's: the signed inner transaction can be submitted on its own", () => {
    const inner = buildTx(OWNER, [Operation.payment({ destination: ALICE, asset: Asset.native(), amount: "1" })], { fee: "5000", timeBounds: [0, 2_000_000_000] });
    const sponsored = decode(TransactionBuilder.buildFeeBumpTransaction(BOB, "5000", inner, NETWORK_PASSPHRASE).toXDR(), null, OWNER);
    const card = buildCard(input({ facts: signFacts(sponsored), steps: [{ effects: sponsored }] }));
    expect(card.items).toContainEqual({ label: "Network fee (at most)", value: "0.0005 XLM" });
    expect(card.outflows).toEqual({ [XLM_SAC]: "10005000" });

    // The owner pays the bump too: the larger of both fees (10 000 for the bump), never their sum.
    const own = decode(TransactionBuilder.buildFeeBumpTransaction(OWNER, "5000", inner, NETWORK_PASSPHRASE).toXDR(), null, OWNER);
    const ownCard = buildCard(input({ facts: signFacts(own), steps: [{ effects: own }] }));
    expect(ownCard.items).toContainEqual({ label: "Network fee (at most)", value: "0.001 XLM" });
    expect(ownCard.outflows).toEqual({ [XLM_SAC]: "10010000" });
  });

  it("leaves the fee line out when the owner pays none", () => {
    const card = buildCard(input({ steps: [{ effects: effects({ kind: "message", source: null, feeSource: null, timeBounds: null, message: "hi" }) }], facts: { tool: "sign", kind: "message", message: "hi" } }));
    expect(card.items).toEqual([{ label: "Network", value: "Stellar testnet" }]);
    expect(card.outflows).toEqual({});
    expect(card.recipients).toEqual([]);
  });
});

describe("compareCards", () => {
  const base = { outflows: { [XLM_SAC]: "100", [USDC.sac]: "5" }, recipients: [ALICE] };

  it("finds nothing when the fresh card moves the same or less", () => {
    expect(compareCards(base, base)).toEqual({ increased: [], newRecipients: [], worseQuote: false });
    const less = compareCards(base, { outflows: { [XLM_SAC]: "99" }, recipients: [] });
    expect(less).toEqual({ increased: [], newRecipients: [], worseQuote: false });
    expect(cardMovedValue(less)).toBe(false);
  });

  it("reports a larger amount and an asset the card did not show", () => {
    const d = compareCards(base, { outflows: { [XLM_SAC]: "101", [USDC.sac]: "5", [SPENDER]: "1" }, recipients: [ALICE] });
    expect(d).toEqual({ increased: [XLM_SAC, SPENDER].sort(), newRecipients: [], worseQuote: false });
    expect(cardMovedValue(d)).toBe(true);
  });

  it("reports a recipient the card did not name", () => {
    const d = compareCards(base, { outflows: base.outflows, recipients: [ALICE, BOB] });
    expect(d).toEqual({ increased: [], newRecipients: [BOB], worseQuote: false });
    expect(cardMovedValue(d)).toBe(true);
  });

  it("treats an unreadable stored card as showing nothing", () => {
    const broken = { outflows: { [XLM_SAC]: "lots" }, recipients: "nobody" } as unknown as typeof base;
    expect(compareCards(broken, base)).toEqual({ increased: [XLM_SAC, USDC.sac].sort(), newRecipients: [ALICE], worseQuote: false });
    expect(compareCards({} as typeof base, { outflows: {}, recipients: [] })).toEqual({ increased: [], newRecipients: [], worseQuote: false });
  });

  describe("swap quotes (plan 5.4)", () => {
    const swap = (route: "soroswap" | "classic", minOut: string) => ({
      ...base,
      facts: { tool: "swap", assetIn: XLM_SAC, assetOut: USDC.sac, amountIn: "100", slippageBps: 50, quote: { route, amountIn: "100", minOut } },
    });

    it("refreshes the card when the fresh quote promises less", () => {
      const d = compareCards(swap("soroswap", "500"), swap("soroswap", "499"));
      expect(d.worseQuote).toBe(true);
      expect(cardMovedValue(d)).toBe(true);
    });

    it("refreshes the card when the route changes, even with a better minimum", () => {
      expect(compareCards(swap("soroswap", "500"), swap("classic", "600")).worseQuote).toBe(true);
    });

    it("keeps the card for the same or a better quote on the same route", () => {
      expect(cardMovedValue(compareCards(swap("classic", "500"), swap("classic", "500")))).toBe(false);
      expect(cardMovedValue(compareCards(swap("classic", "500"), swap("classic", "501")))).toBe(false);
    });

    it("lets the new card win over an unreadable stored quote, and ignores cards that are not swaps", () => {
      expect(compareCards({ ...base, facts: { tool: "swap", quote: null } }, swap("classic", "1")).worseQuote).toBe(true);
      expect(compareCards({ ...base, facts: { tool: "pay" } }, { ...base, facts: { tool: "pay" } }).worseQuote).toBe(false);
    });
  });
});

describe("buildCard swap floor", () => {
  it("shows the lowest minimum any built step promises, not only the resolved quote", () => {
    const facts = { tool: "swap" as const, assetIn: XLM_SAC, assetOut: USDC.sac, amountIn: "100", slippageBps: 50, quote: { route: "soroswap" as const, amountIn: "100", minOut: "500" } };
    const swapDef = { name: "swap" as const, cardTitle: () => "Swap 0.00001 XLM", steps: () => ["swap"] };
    const steps = [{ effects: effects({}), minOut: { asset: USDC.sac, amount: "480" } }];
    const card = buildCard(input({ def: swapDef, intent: {}, facts, steps }));
    expect(card.facts).toEqual({ ...facts, quote: { ...facts.quote, minOut: "480" } });
    const higher = buildCard(input({ def: swapDef, intent: {}, facts, steps: [{ effects: effects({}), minOut: { asset: USDC.sac, amount: "520" } }] }));
    expect(higher.facts).toEqual(facts);
  });
});
