// fast-check arbitraries for evaluate(): realistic DecodedEffects, facts, policies and scenarios.
import { STELLAR_NETWORK } from "@pera/core/constants";
import { TOOLS, type Tool } from "@pera/core/types";
import fc from "fast-check";
import type { Allowance, DecodedCall, DecodedEffects, DecodedOp, Flow, FlowSource, JsonValue } from "../src/effects";
import type { StepEffects } from "../src/evaluate";
import type { RequestFacts, X402Offer } from "../src/facts";
import { PolicySchema, type Policy } from "../src/schema";
import {
  DEMO_CONTRACT,
  DEMO_HOST,
  EVM,
  LEDGER,
  MERCHANT,
  NOW_S,
  OTHER_CONTRACT,
  OTHER_EVM,
  OWNER,
  PAYEE,
  SOROSWAP_AGGREGATOR,
  SOROSWAP_PAIR,
  SOROSWAP_ROUTER,
  SOROSWAP_TOKEN,
  STRANGER,
  TMM,
  USDC_SAC,
  XLM,
  ZERO32,
  basePolicyInput,
  bridgeBurn,
  bytes32Of,
  call,
  op,
  payX402,
  signMessage,
  signPayment,
  stroops,
  swapAggregator,
  swapClassic,
  writeTip,
  type Scenario,
} from "./fixtures";

const weighted = <T>(common: fc.Arbitrary<T>, rare: fc.Arbitrary<T>, ratio = 5): fc.Arbitrary<T> =>
  fc.oneof({ weight: ratio, arbitrary: common }, { weight: 1, arbitrary: rare });
const mostly = (p = 6): fc.Arbitrary<boolean> => weighted(fc.constant(true), fc.constant(false), p);

export const assetArb = weighted(fc.constantFrom(XLM, USDC_SAC), fc.constantFrom(SOROSWAP_TOKEN, OTHER_CONTRACT), 4);
export const partyArb = weighted(fc.constantFrom(PAYEE, DEMO_CONTRACT, MERCHANT, TMM, SOROSWAP_PAIR), fc.constantFrom(STRANGER, OTHER_CONTRACT, OWNER, "burn"), 3);
export const amountArb = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom("0", "1", "100000", "1000000", "5000000", "10000000", "60000000", "100000000") },
  { weight: 2, arbitrary: fc.bigInt({ min: 0n, max: 2_000_000_000n }).map(String) },
);
const flowSourceArb = fc.constantFrom<FlowSource>("sac_event", "sep41_event", "classic_op", "auth_tree");
const toArb = weighted(fc.constant(OWNER), fc.constantFrom(STRANGER, OTHER_CONTRACT), 4);
const evmArb = weighted(fc.constant(EVM), fc.constantFrom(OTHER_EVM, EVM.toUpperCase().replace("0X", "0x")), 3);
const ledgerArb = fc.oneof(fc.integer({ min: LEDGER - 5, max: LEDGER + 130 }), fc.integer({ min: LEDGER + 130, max: LEDGER + 20_000 }));

export const flowArb: fc.Arbitrary<Flow> = fc.record({ asset: assetArb, amount: amountArb, counterparty: partyArb, source: flowSourceArb, verifiedSac: mostly() });

export const allowanceArb: fc.Arbitrary<Allowance> = fc.record({
  asset: assetArb,
  spender: partyArb,
  amount: amountArb,
  expirationLedger: ledgerArb,
  source: flowSourceArb,
  verifiedSac: mostly(),
});

/** Router/aggregator/TMM/SAC/demo calls with plausible argument lists (and some malformed ones). */
const callBodyArb: fc.Arbitrary<Pick<DecodedCall, "contract" | "fn" | "args">> = fc.oneof(
  fc.record({ asset: fc.constantFrom(XLM, USDC_SAC), to: partyArb, amount: amountArb }).map(({ asset, to, amount }) => ({ contract: asset, fn: "transfer", args: [OWNER, to, amount] })),
  fc.record({ asset: fc.constantFrom(XLM, USDC_SAC), spender: partyArb, amount: amountArb, ledger: ledgerArb }).map(({ asset, spender, amount, ledger }) => ({ contract: asset, fn: "approve", args: [OWNER, spender, amount, ledger] })),
  fc.record({ fn: fc.constantFrom("swap_exact_tokens_for_tokens", "swap_tokens_for_exact_tokens", "add_liquidity"), to: toArb, amount: amountArb }).map(({ fn, to, amount }) => ({
    contract: SOROSWAP_ROUTER,
    fn,
    args: [amount, "0", [XLM, SOROSWAP_TOKEN], to, String(NOW_S + 180)],
  })),
  fc.record({ fn: fc.constantFrom("swap_exact_in", "swap_exact_out", "swap_exact_tokens_for_tokens"), to: toArb, amount: amountArb, arity: weighted(fc.constant(7), fc.constant(6)) }).map(({ fn, to, amount, arity }) => ({
    contract: SOROSWAP_AGGREGATOR,
    fn,
    args: [to, XLM, amount, SOROSWAP_TOKEN, "0", [{ amount_in: amount, hops: [["Soroswap", { pair: SOROSWAP_ROUTER, token_in: XLM, token_out: SOROSWAP_TOKEN }]] }], null].slice(0, arity) as JsonValue[],
  })),
  fc
    .record({
      fn: weighted(fc.constant("deposit_for_burn"), fc.constant("deposit_for_burn_with_hook"), 4),
      amount: amountArb,
      domain: weighted(fc.constant(6), fc.constantFrom(3, 0, 27)),
      recipient: weighted(evmArb.map(bytes32Of), fc.constantFrom(`0x${"11".repeat(32)}`, "0x1234")),
    })
    .map(({ fn, amount, domain, recipient }) => ({
      contract: TMM,
      fn,
      args: [OWNER, amount, domain, recipient, USDC_SAC, ZERO32, "0", 2000, ...(fn === "deposit_for_burn_with_hook" ? ["0x"] : [])],
    })),
  fc.record({ fn: fc.constantFrom("tip", "ping"), amount: amountArb }).map(({ fn, amount }) => ({ contract: DEMO_CONTRACT, fn, args: fn === "tip" ? [OWNER, amount] : ["hello"] })),
  fc.constant({ contract: OTHER_CONTRACT, fn: "drain", args: [OWNER] as JsonValue[] }),
);

export const callArb: fc.Arbitrary<DecodedCall> = fc
  .tuple(callBodyArb, fc.boolean(), mostly(3), fc.integer({ min: 0, max: 3 }))
  .map(([body, root, authorizedByOwner, depth]) => call(body.contract, body.fn, body.args, { root, authorizedByOwner, depth: root ? 0 : depth }));

const OP_TYPES_COMMON = ["payment", "invokeHostFunction", "changeTrust", "manageData", "pathPaymentStrictSend"] as const;
const OP_TYPES_RARE = ["setOptions", "accountMerge", "createAccount", "bumpSequence", "pathPaymentStrictReceive", "manageSellOffer"] as const;

export const opArb: fc.Arbitrary<Omit<DecodedOp, "index">> = fc
  .record({
    type: weighted<string>(fc.constantFrom(...OP_TYPES_COMMON), fc.constantFrom(...OP_TYPES_RARE), 4),
    destination: weighted(fc.constantFrom(OWNER, PAYEE), fc.constant(STRANGER), 3),
    asset: assetArb,
    name: weighted(fc.constantFrom("note", "app.config"), fc.constantFrom("pera.grant", "PERA.x")),
    source: weighted(fc.constant(null), fc.constantFrom(OWNER, STRANGER), 5),
  })
  .map(({ type, destination, asset, name, source }) => {
    const details: { [key: string]: JsonValue } =
      type === "payment" || type === "pathPaymentStrictSend" || type === "pathPaymentStrictReceive" || type === "createAccount"
        ? { destination, asset: { contractId: asset } }
        : type === "changeTrust"
          ? { line: { contractId: asset } }
          : type === "manageData"
            ? { name, value: null }
            : {};
    return { type, source, details };
  });

const messageArb = weighted(fc.constantFrom("hello", "sign in to example.com", "nonce 42"), fc.constantFrom("pera:login:abc", " PERA: confirm", "pera:"), 4);

export const effectsArb: fc.Arbitrary<DecodedEffects> = fc
  .record({
    kind: weighted<DecodedEffects["kind"]>(fc.constant("transaction"), fc.constantFrom("auth_entry", "message"), 2),
    network: weighted(fc.constant(STELLAR_NETWORK), fc.constant("stellar:pubnet"), 12),
    source: weighted(fc.constant(OWNER), fc.constant(STRANGER), 12),
    feeSourceIsOwner: mostly(),
    ops: fc.array(opArb, { maxLength: 3 }),
    simulated: mostly(),
    declaredFee: fc.constantFrom("100", "200", "1000", "150000", "300000", "5000000"),
    simulatedFee: weighted(fc.constantFrom("100000", "150000"), fc.constant(null)),
    maxTime: weighted(fc.constantFrom(NOW_S + 60, NOW_S + 299), fc.constantFrom(0, NOW_S + 301, NOW_S + 3600, -1)),
    hasTimeBounds: mostly(),
    preconditions: weighted<string[]>(fc.constant([]), fc.constantFrom<string[]>(["minSeqNum"], ["ledgerBounds", "extraSigners"]), 8),
    outflows: fc.array(flowArb, { maxLength: 3 }),
    inflows: fc.array(flowArb, { maxLength: 2 }),
    allowances: fc.array(allowanceArb, { maxLength: 2 }),
    calls: fc.array(callArb, { maxLength: 3 }),
    authExpirations: fc.array(fc.integer({ min: LEDGER, max: LEDGER + 300 }), { maxLength: 2 }),
    message: messageArb,
    fullyDecoded: mostly(),
  })
  .map((r): DecodedEffects => {
    const base = {
      network: r.network,
      inflows: r.inflows,
      notes: r.fullyDecoded ? [] : ["an outflow comes from a contract not verified as a SAC"],
      fullyDecoded: r.fullyDecoded,
    };
    if (r.kind === "message") {
      return {
        ...base,
        kind: "message",
        source: null,
        feeSource: null,
        ops: [],
        soroban: false,
        hostFunction: null,
        declaredFee: null,
        simulatedFee: null,
        timeBounds: null,
        preconditions: [],
        simulated: false,
        outflows: [],
        inflows: [],
        allowances: [],
        calls: [],
        authExpirations: [],
        dataWrites: [],
        message: r.message,
        contracts: [],
      };
    }
    const contracts = [...new Set([...r.calls.map((c) => c.contract), ...r.outflows.map((f) => f.asset)])].sort();
    if (r.kind === "auth_entry") {
      return {
        ...base,
        kind: "auth_entry",
        source: r.source,
        feeSource: null,
        ops: [],
        soroban: false,
        hostFunction: null,
        declaredFee: null,
        simulatedFee: null,
        timeBounds: null,
        preconditions: [],
        simulated: false,
        outflows: r.outflows,
        allowances: r.allowances,
        calls: r.calls.map((c) => ({ ...c, root: false })),
        authExpirations: r.authExpirations,
        dataWrites: [],
        message: null,
        contracts,
      };
    }
    const ops = r.ops.map((o, index) => ({ ...o, index }));
    const soroban = ops.some((o) => o.type === "invokeHostFunction");
    return {
      ...base,
      kind: "transaction",
      source: r.source,
      feeSource: r.feeSourceIsOwner ? r.source : STRANGER,
      ops,
      soroban,
      hostFunction: soroban ? "invokeContract" : null,
      declaredFee: r.declaredFee,
      simulatedFee: soroban ? r.simulatedFee : null,
      timeBounds: r.hasTimeBounds ? { minTime: 0, maxTime: r.maxTime } : null,
      preconditions: r.preconditions,
      simulated: soroban && r.simulated,
      outflows: r.outflows,
      allowances: r.allowances,
      calls: soroban ? r.calls : [],
      authExpirations: soroban ? r.authExpirations : [],
      dataWrites: ops.filter((o) => o.type === "manageData").map((o) => ({ name: String(o.details["name"]), value: null })),
      message: null,
      contracts,
    };
  });

export const offerArb: fc.Arbitrary<X402Offer> = fc.record({
  scheme: weighted(fc.constant("exact"), fc.constant("upto"), 8),
  network: weighted(fc.constant(STELLAR_NETWORK), fc.constant("eip155:84532"), 8),
  asset: weighted(fc.constant(USDC_SAC), fc.constant(XLM), 8),
  amount: weighted(fc.constantFrom("10000", "100000", "1000000", "20000000"), fc.constantFrom("0", "1.5")),
  payTo: fc.constantFrom(MERCHANT, PAYEE, STRANGER),
  maxTimeoutSeconds: weighted(fc.constantFrom(60, 300), fc.constantFrom(0, 301, 86_400), 6),
});

const factsArb = (tool: Tool, first: DecodedEffects): fc.Arbitrary<RequestFacts> => {
  switch (tool) {
    case "sign":
      return fc.constant<RequestFacts>(
        first.kind === "message" ? { tool: "sign", kind: "message", message: first.message ?? "" } : { tool: "sign", kind: first.kind, effects: first },
      );
    case "write":
      return fc.record({ contract: weighted(fc.constant(DEMO_CONTRACT), fc.constant(OTHER_CONTRACT), 3), fn: fc.constantFrom("tip", "ping") }).map((r) => ({ tool: "write" as const, ...r }));
    case "swap":
      return fc
        .record({
          assetIn: assetArb,
          assetOut: assetArb,
          amountIn: amountArb,
          slippageBps: fc.integer({ min: 0, max: 1000 }),
          quote: fc.option(fc.record({ route: fc.constantFrom<"soroswap" | "classic">("soroswap", "classic"), amountIn: amountArb, minOut: amountArb })),
        })
        .map((r) => ({ tool: "swap" as const, ...r }));
    case "bridge":
      return fc.record({ amount: amountArb, destination: fc.option(evmArb) }).map((r) => ({ tool: "bridge" as const, ...r }));
    case "pay":
      return fc
        .record({ host: weighted(fc.constant(DEMO_HOST), fc.constantFrom(`evil${DEMO_HOST}`, "a.wild.example", "wild.example"), 3), offer: fc.option(offerArb, { freq: 4 }) })
        .map(({ host, offer }) => ({ tool: "pay" as const, url: `https://${host}/r`, host, offer }));
  }
};

const capArb = fc.constantFrom("0", "100000", "10000000", "100000000");

export const policyArb: fc.Arbitrary<Policy> = fc
  .record({
    autoTools: fc.subarray([...TOOLS]),
    capped: fc.subarray([XLM, USDC_SAC, SOROSWAP_TOKEN], { minLength: 1 }),
    perCall: capArb,
    dailyFactor: fc.constantFrom(1n, 5n, 100n),
    writeContracts: fc.subarray([DEMO_CONTRACT, OTHER_CONTRACT]),
    payPayees: fc.subarray([PAYEE, MERCHANT]),
    payDomains: fc.subarray([DEMO_HOST, "*.wild.example"]),
    bridgeDestination: fc.option(fc.constant(EVM), { freq: 4 }),
  })
  .map((r) =>
    PolicySchema.parse({
      version: 1,
      autoTools: r.autoTools,
      perCall: Object.fromEntries(r.capped.map((a) => [a, r.perCall])),
      daily: Object.fromEntries(r.capped.map((a) => [a, (BigInt(r.perCall) * r.dailyFactor).toString()])),
      writeContracts: r.writeContracts,
      payPayees: r.payPayees,
      payDomains: r.payDomains,
      bridgeDestination: r.bridgeDestination,
    }),
  );

export const usageArb: fc.Arbitrary<Record<string, string>> = fc.dictionary(fc.constantFrom(XLM, USDC_SAC, SOROSWAP_TOKEN), fc.constantFrom("0", "1000000", "45000000", "990000000"), { maxKeys: 3 });

export interface RandomCall {
  tool: Tool;
  facts: RequestFacts;
  steps: StepEffects[];
  policy: Policy;
  usage: Record<string, string>;
}

/** Fully random (but well-typed) tool calls. */
export const randomCallArb: fc.Arbitrary<RandomCall> = fc
  .record({ tool: fc.constantFrom(...TOOLS), effects: fc.array(effectsArb, { minLength: 1, maxLength: 2 }), minOut: fc.option(fc.record({ asset: assetArb, amount: amountArb })) })
  .chain(({ tool, effects, minOut }) => {
    const steps: StepEffects[] = (tool === "sign" ? effects.slice(0, 1) : effects).map((e, i) => (tool === "swap" && i === 0 ? { effects: e, minOut } : { effects: e }));
    return fc.record({ facts: factsArb(tool, steps[0]!.effects), policy: policyArb, usage: usageArb }).map((r) => ({ tool, steps, ...r }));
  });

type Mutation = (s: Scenario, p: { policy: Partial<Record<string, unknown>>; usage: Record<string, string> }) => void;

const lastEffects = (s: Scenario): DecodedEffects => s.steps[s.steps.length - 1]!.effects;

/** Single-fault edits of a valid scenario: each one should turn allow into ask or deny. */
const MUTATIONS: Mutation[] = [
  (s) => void (lastEffects(s).network = "stellar:pubnet"),
  (s) => void (lastEffects(s).source = STRANGER),
  (s) => void lastEffects(s).ops.push(op(9, "setOptions")),
  (s) => void lastEffects(s).ops.push(op(9, "accountMerge", { destination: STRANGER })),
  (s) => void lastEffects(s).dataWrites.push({ name: "pera.grant", value: null }),
  (s) => void lastEffects(s).calls.push(call(SOROSWAP_ROUTER, "swap_exact_tokens_for_tokens", ["1", "0", [XLM, SOROSWAP_TOKEN], STRANGER, "0"])),
  (s) => void lastEffects(s).calls.push(call(TMM, "deposit_for_burn", [OWNER, "1000", 3, bytes32Of(EVM), USDC_SAC, ZERO32, "0", 2000])),
  (s) => void lastEffects(s).calls.push(call(TMM, "deposit_for_burn", [OWNER, "1000", 6, bytes32Of(OTHER_EVM), USDC_SAC, ZERO32, "0", 2000])),
  (s) => void lastEffects(s).calls.push(call(OTHER_CONTRACT, "drain", [OWNER], { root: true })),
  (s) => void lastEffects(s).outflows.push({ asset: XLM, amount: stroops("50"), counterparty: PAYEE, source: "classic_op", verifiedSac: true }),
  (s) => void lastEffects(s).outflows.push({ asset: SOROSWAP_TOKEN, amount: "5", counterparty: PAYEE, source: "sep41_event", verifiedSac: false }),
  (s) => void lastEffects(s).outflows.push({ asset: USDC_SAC, amount: "5", counterparty: STRANGER, source: "sac_event", verifiedSac: true }),
  (s) => void lastEffects(s).allowances.push({ asset: USDC_SAC, spender: STRANGER, amount: "5", expirationLedger: LEDGER + 50, source: "auth_tree", verifiedSac: true }),
  (s) => void lastEffects(s).ops.push(op(9, "createAccount", { destination: PAYEE })),
  (s) => void lastEffects(s).ops.push(op(9, "payment", { destination: PAYEE }, STRANGER)),
  (s) => void (lastEffects(s).fullyDecoded = false),
  (s) => {
    const e = lastEffects(s);
    if (e.soroban) e.simulated = false;
    else e.fullyDecoded = false;
  },
  (s) => void (lastEffects(s).timeBounds = lastEffects(s).kind === "transaction" ? null : lastEffects(s).timeBounds),
  (s) => {
    const e = lastEffects(s);
    if (e.timeBounds) e.timeBounds = { minTime: 0, maxTime: NOW_S + 3600 };
  },
  (s) => void lastEffects(s).authExpirations.push(LEDGER + 5000),
  (s) => void (lastEffects(s).declaredFee = lastEffects(s).declaredFee === null ? null : "90000000"),
  (s) => {
    if (s.facts.tool === "swap") s.facts.slippageBps = 900;
  },
  (s) => {
    const step = s.steps[0]!;
    if (step.minOut) step.minOut = { ...step.minOut, amount: "999999999999" };
  },
  (s) => {
    if (s.facts.tool === "bridge") s.facts.destination = OTHER_EVM;
  },
  (s) => {
    if (s.facts.tool === "write") s.facts.contract = OTHER_CONTRACT;
  },
  (s) => {
    if (s.facts.tool === "pay") s.facts.host = `evil${DEMO_HOST}`;
  },
  (s) => {
    if (s.facts.tool === "pay" && s.facts.offer) s.facts.offer = { ...s.facts.offer, maxTimeoutSeconds: 86_400 };
  },
  (s) => {
    if (s.facts.tool === "sign" && s.facts.kind === "message") s.facts.message = "pera:bridge:confirm";
  },
  (_s, p) => void (p.policy["bridgeDestination"] = null),
  (_s, p) => void (p.policy["writeContracts"] = []),
  (_s, p) => void (p.policy["payDomains"] = []),
  (_s, p) => void (p.policy["autoTools"] = ["write"]),
  (_s, p) => {
    p.policy["perCall"] = { [USDC_SAC]: "1000", [XLM]: "1000" };
    p.policy["daily"] = { [USDC_SAC]: "5000", [XLM]: "5000" };
  },
  (_s, p) => {
    p.usage[USDC_SAC] = stroops("4.99");
    p.usage[XLM] = stroops("99.99");
  },
];

const BASES: (() => Scenario)[] = [signPayment, () => signMessage(), () => writeTip(), () => swapAggregator(), () => swapClassic(), () => bridgeBurn(), () => payX402()];

export interface ScenarioCase extends RandomCall {
  mutations: number[];
}

/** A valid allow scenario for some tool with 0-2 single-fault mutations: realistic inputs with every verdict well represented. */
export const scenarioArb: fc.Arbitrary<ScenarioCase> = fc
    .record({ base: fc.integer({ min: 0, max: BASES.length - 1 }), mutations: fc.array(fc.integer({ min: 0, max: MUTATIONS.length - 1 }), { maxLength: 2 }) })
    .map(({ base, mutations }) => {
      const s = BASES[base]!();
      const p = { policy: { ...basePolicyInput() } as Partial<Record<string, unknown>>, usage: {} as Record<string, string> };
      for (const m of mutations) MUTATIONS[m]!(s, p);
      return { tool: s.tool, facts: s.facts, steps: s.steps, policy: PolicySchema.parse(p.policy), usage: p.usage, mutations };
    });
