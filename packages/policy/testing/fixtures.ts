// Test-only builders for policy inputs. Addresses are encoded from fixed bytes: no keys involved.
import { toStroops } from "@pera/core/amount";
import { CCTP, STELLAR_NETWORK, USDC, XLM_SAC } from "@pera/core/constants";
import type { EvmAddress, Tool } from "@pera/core/types";
import { StrKey } from "@stellar/stellar-sdk";
import type { Allowance, DecodedCall, DecodedEffects, DecodedOp, Flow, FlowSource, JsonValue } from "../src/effects";
import type { ChainState, EffectsEvaluation, GrantState, RequestEvaluation, StepEffects } from "../src/evaluate";
import type { RequestFacts, X402Offer } from "../src/facts";
import { buildGrantRules } from "../src/grant";
import { grantRulesHash } from "../src/hash";
import { defaultRegistry } from "../src/registry";
import { PolicySchema, type GrantRules, type Policy, type PolicyInput } from "../src/schema";

export const gAddress = (n: number): string => StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(n));
export const contractId = (n: number): string => StrKey.encodeContract(new Uint8Array(32).fill(n));

export const OWNER = gAddress(1);
export const PAYEE = gAddress(2);
export const STRANGER = gAddress(3);
/** The demo resource's payee: paid through the domain allowlist, not on payPayees. */
export const MERCHANT = gAddress(4);
export const DEMO_CONTRACT = contractId(10);
export const OTHER_CONTRACT = contractId(11);
export const SOROSWAP_ROUTER = contractId(20);
export const SOROSWAP_AGGREGATOR = contractId(21);
export const SOROSWAP_PAIR = contractId(22);
/** Soroswap's testnet "USDC": a SEP-41 token, not a SAC, no cap. */
export const SOROSWAP_TOKEN = contractId(23);
export const XLM = XLM_SAC;
export const USDC_SAC = USDC.sac;
export const TMM = CCTP.tokenMessengerMinter;

export const EVM = `0x${"ab".repeat(20)}` as EvmAddress;
export const OTHER_EVM = `0x${"cd".repeat(20)}` as EvmAddress;
export const bytes32Of = (evm: string): string => `0x${"0".repeat(24)}${evm.slice(2).toLowerCase()}`;
export const ZERO32 = `0x${"0".repeat(64)}`;

export const DEMO_HOST = "pay.demo.example";
/** sha256 hex of two pat_ tokens (stand-ins). */
export const TOKEN_A = "a".repeat(64);
export const TOKEN_B = "b".repeat(64);

export const NOW = Date.parse("2026-12-13T10:00:00.000Z");
export const NOW_S = NOW / 1000;
export const LEDGER = 1_000_000;
export const registry = defaultRegistry({ soroswapRouter: SOROSWAP_ROUTER, soroswapAggregator: SOROSWAP_AGGREGATOR });

export const stroops = (decimal: string): string => toStroops(decimal).toString();

/** Every tool auto; USDC 1 / 5, XLM 10 / 100; demo contract, one payee, the demo host, a registered EVM address. */
export const basePolicyInput = (): PolicyInput => ({
  version: 1,
  autoTools: ["sign", "write", "swap", "bridge", "pay"],
  perCall: { [USDC_SAC]: stroops("1"), [XLM]: stroops("10") },
  daily: { [USDC_SAC]: stroops("5"), [XLM]: stroops("100") },
  writeContracts: [DEMO_CONTRACT],
  payPayees: [PAYEE],
  payDomains: [DEMO_HOST],
  bridgeDestination: EVM,
});

export function makePolicy(overrides: Partial<PolicyInput> = {}): Policy {
  return PolicySchema.parse({ ...basePolicyInput(), ...overrides });
}

export function makeGrantRules(
  policy: Policy,
  overrides: Partial<{ wallet: string; agentTokenHashes: string[]; createdAt: Date; expiresAt: Date }> = {},
): GrantRules {
  return buildGrantRules({
    policy,
    wallet: OWNER,
    signerId: "kq_test",
    agentTokenHashes: [TOKEN_A],
    createdAt: new Date(NOW - 3_600_000),
    expiresAt: new Date(NOW + 86_400_000),
    ...overrides,
  });
}

export const activeGrant = (rules: GrantRules): GrantState => ({ rules, status: "active", endReason: null });
export const chainFor = (rules: GrantRules, ledger = LEDGER): ChainState => ({ grantHash: grantRulesHash(rules), ledger });

/** An active grant over `policy` plus the matching on-chain record. */
export function grantFor(policy: Policy, overrides: Parameters<typeof makeGrantRules>[1] = {}): { grant: GrantState; chain: ChainState } {
  const rules = makeGrantRules(policy, overrides);
  return { grant: activeGrant(rules), chain: chainFor(rules) };
}

export const op = (index: number, type: string, details: { [key: string]: JsonValue } = {}, source: string | null = null): DecodedOp => ({
  index,
  type,
  source,
  details,
});

export const flow = (asset: string, amount: string, counterparty: string, source: FlowSource = "sac_event", verifiedSac = true): Flow => ({
  asset,
  amount,
  counterparty,
  source,
  verifiedSac,
});

export const allowance = (asset: string, spender: string, amount: string, expirationLedger: number): Allowance => ({
  asset,
  spender,
  amount,
  expirationLedger,
  source: "auth_tree",
  verifiedSac: true,
});

export const call = (
  contract: string,
  fn: string,
  args: JsonValue[],
  opts: Partial<Pick<DecodedCall, "root" | "authorizedByOwner" | "depth">> = {},
): DecodedCall => ({ contract, fn, args, root: opts.root ?? false, authorizedByOwner: opts.authorizedByOwner ?? true, depth: opts.depth ?? 0 });

export function txEffects(overrides: Partial<DecodedEffects> = {}): DecodedEffects {
  return {
    kind: "transaction",
    network: STELLAR_NETWORK,
    source: OWNER,
    feeSource: OWNER,
    ops: [],
    soroban: false,
    hostFunction: null,
    declaredFee: "100",
    simulatedFee: null,
    timeBounds: { minTime: 0, maxTime: NOW_S + 120 },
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
    ...overrides,
  };
}

/** A simulated single-invokeHostFunction transaction. */
export const sorobanEffects = (overrides: Partial<DecodedEffects> = {}): DecodedEffects =>
  txEffects({
    ops: [op(0, "invokeHostFunction", { function: "invokeContract" })],
    soroban: true,
    hostFunction: "invokeContract",
    simulated: true,
    declaredFee: "150000",
    simulatedFee: "100000",
    ...overrides,
  });

export const authEntryEffects = (overrides: Partial<DecodedEffects> = {}): DecodedEffects =>
  txEffects({ kind: "auth_entry", feeSource: null, declaredFee: null, timeBounds: null, ...overrides });

export const messageEffects = (message: string, overrides: Partial<DecodedEffects> = {}): DecodedEffects =>
  txEffects({ kind: "message", source: null, feeSource: null, declaredFee: null, timeBounds: null, message, ...overrides });

export interface Scenario {
  tool: Tool;
  facts: RequestFacts;
  steps: StepEffects[];
}

/** sign: a classic XLM payment to an allowed payee. */
export function signPayment(amount = stroops("1"), to = PAYEE): Scenario {
  const effects = txEffects({
    ops: [op(0, "payment", { destination: to, asset: { contractId: XLM, code: "XLM", issuer: null }, amount })],
    outflows: [flow(XLM, amount, to, "classic_op")],
  });
  return { tool: "sign", facts: { tool: "sign", kind: "transaction", effects }, steps: [{ effects }] };
}

/** sign: a Soroban transaction (effects used for both the static decode and the simulation). */
export function signSoroban(overrides: Partial<DecodedEffects>): Scenario {
  const effects = sorobanEffects(overrides);
  return { tool: "sign", facts: { tool: "sign", kind: "transaction", effects }, steps: [{ effects }] };
}

export function signMessage(message = "hello from the assistant"): Scenario {
  return { tool: "sign", facts: { tool: "sign", kind: "message", message }, steps: [{ effects: messageEffects(message) }] };
}

/** write: demo.tip(owner, amount), which moves USDC from the owner to the demo contract. */
export function writeTip(amount = stroops("0.5"), contract = DEMO_CONTRACT): Scenario {
  const effects = sorobanEffects({
    calls: [
      call(contract, "tip", [OWNER, amount], { root: true, depth: 0 }),
      call(USDC_SAC, "transfer", [OWNER, contract, amount], { depth: 1 }),
    ],
    outflows: [flow(USDC_SAC, amount, contract)],
    contracts: [contract, USDC_SAC].sort(),
  });
  return { tool: "write", facts: { tool: "write", contract, fn: "tip" }, steps: [{ effects }] };
}

/** swap A path: Soroswap aggregator, 5 XLM → Soroswap test token, paid out to the owner. */
export function swapAggregator(opts: { to?: string; out?: string; minOut?: string; slippageBps?: number } = {}): Scenario {
  const amountIn = stroops("5");
  const minOut = opts.minOut ?? "40000000";
  const out = opts.out ?? "42000000";
  const to = opts.to ?? OWNER;
  // Aggregator v3: `user` (args[0]) pays token_in to the aggregator itself and receives token_out.
  const routes = [{ amount_in: amountIn, hops: [["Soroswap", { pair: SOROSWAP_PAIR, token_in: XLM, token_out: SOROSWAP_TOKEN }]] }];
  const effects = sorobanEffects({
    calls: [
      call(SOROSWAP_AGGREGATOR, "swap_exact_in", [to, XLM, amountIn, SOROSWAP_TOKEN, minOut, routes, null], { root: true }),
      call(XLM, "transfer", [OWNER, SOROSWAP_AGGREGATOR, amountIn], { depth: 1 }),
    ],
    outflows: [flow(XLM, amountIn, SOROSWAP_AGGREGATOR)],
    inflows: to === OWNER ? [flow(SOROSWAP_TOKEN, out, SOROSWAP_PAIR, "sep41_event", false)] : [],
    contracts: [SOROSWAP_AGGREGATOR, SOROSWAP_ROUTER, SOROSWAP_PAIR, SOROSWAP_TOKEN, XLM].sort(),
  });
  return {
    tool: "swap",
    facts: { tool: "swap", assetIn: XLM, assetOut: SOROSWAP_TOKEN, amountIn, slippageBps: opts.slippageBps ?? 50, quote: { route: "soroswap", amountIn, minOut } },
    steps: [{ effects, minOut: { asset: SOROSWAP_TOKEN, amount: minOut } }],
  };
}

/** swap B path: [changeTrust USDC] + pathPaymentStrictSend XLM → USDC to `destination`. */
export function swapClassic(destination = OWNER): Scenario {
  const sendAmount = stroops("5");
  const destMin = stroops("0.9");
  const effects = txEffects({
    ops: [
      op(0, "changeTrust", { line: { contractId: USDC_SAC, code: "USDC", issuer: USDC.issuer }, limit: "922337203685.4775807" }),
      op(1, "pathPaymentStrictSend", { destination, sendAsset: { contractId: XLM, code: "XLM", issuer: null }, sendAmount, destAsset: { contractId: USDC_SAC, code: "USDC", issuer: USDC.issuer }, destMin, path: [] }),
    ],
    declaredFee: "200",
    outflows: [flow(XLM, sendAmount, destination, "classic_op")],
    inflows: destination === OWNER ? [flow(USDC_SAC, destMin, OWNER, "classic_op")] : [],
  });
  return {
    tool: "swap",
    facts: { tool: "swap", assetIn: XLM, assetOut: USDC_SAC, amountIn: sendAmount, slippageBps: 100, quote: { route: "classic", amountIn: sendAmount, minOut: destMin } },
    steps: [{ effects, minOut: { asset: USDC_SAC, amount: destMin } }],
  };
}

/** bridge: SAC approve to the TokenMessengerMinter, then deposit_for_burn to `recipient` on domain `domain`. */
export function bridgeBurn(opts: { amount?: string; destination?: string | null; recipient?: string; domain?: number; approveLedger?: number } = {}): Scenario {
  const amount = opts.amount ?? stroops("0.5");
  const approveLedger = opts.approveLedger ?? LEDGER + 100;
  const approve = sorobanEffects({
    calls: [call(USDC_SAC, "approve", [OWNER, TMM, amount, approveLedger], { root: true })],
    allowances: [allowance(USDC_SAC, TMM, amount, approveLedger)],
    contracts: [USDC_SAC],
  });
  const burn = sorobanEffects({
    calls: [call(TMM, "deposit_for_burn", [OWNER, amount, opts.domain ?? 6, bytes32Of(opts.recipient ?? EVM), USDC_SAC, ZERO32, "0", 2000], { root: true })],
    outflows: [flow(USDC_SAC, amount, TMM)],
    contracts: [TMM, USDC_SAC].sort(),
  });
  return {
    tool: "bridge",
    facts: { tool: "bridge", amount, destination: opts.destination === undefined ? null : opts.destination },
    steps: [{ effects: approve }, { effects: burn }],
  };
}

export function offer(overrides: Partial<X402Offer> = {}): X402Offer {
  return { scheme: "exact", network: STELLAR_NETWORK, asset: USDC_SAC, amount: "100000", payTo: MERCHANT, maxTimeoutSeconds: 300, ...overrides };
}

/** pay: the x402 auth entry (USDC SAC transfer owner → payTo) for `o`, fetched from `host`. */
export function payX402(o: X402Offer | null = offer(), host = DEMO_HOST): Scenario {
  const payTo = o?.payTo ?? MERCHANT;
  const amount = o?.amount ?? "100000";
  const effects = authEntryEffects({
    calls: [call(USDC_SAC, "transfer", [OWNER, payTo, amount])],
    outflows: [flow(USDC_SAC, amount, payTo, "auth_tree")],
    authExpirations: [LEDGER + 60],
    contracts: [USDC_SAC],
  });
  return { tool: "pay", facts: { tool: "pay", url: `https://${host}/weather`, host, offer: o }, steps: [{ effects }] };
}

export interface InputOptions {
  policy?: Policy;
  grant?: GrantState | null;
  chain?: ChainState | null;
  caller?: string;
  usage?: Record<string, string>;
  now?: number;
  owner?: string;
}

export function effectsInput(s: Scenario, o: InputOptions = {}): EffectsEvaluation {
  return {
    phase: "effects",
    tool: s.tool,
    facts: s.facts,
    steps: s.steps,
    owner: o.owner ?? OWNER,
    policy: o.policy ?? makePolicy(),
    grant: o.grant ?? null,
    chain: o.chain ?? null,
    caller: o.caller ?? TOKEN_A,
    usage: o.usage ?? {},
    now: o.now ?? NOW,
    registry,
  };
}

export function requestInput(s: Scenario, o: InputOptions = {}): RequestEvaluation {
  const { steps: _steps, phase: _phase, ...rest } = effectsInput(s, o);
  return { ...rest, phase: "request" };
}

/** effectsInput under an active grant built from the same policy (the "auto" mode). */
export function autoInput(s: Scenario, o: InputOptions = {}): EffectsEvaluation {
  const policy = o.policy ?? makePolicy();
  return effectsInput(s, { ...grantFor(policy), ...o, policy });
}

/** Deep copy for tests that tamper with a scenario. */
export const clone = <T>(x: T): T => structuredClone(x);
