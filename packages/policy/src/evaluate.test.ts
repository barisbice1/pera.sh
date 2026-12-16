import { describe, expect, it } from "vitest";
import {
  DEMO_CONTRACT,
  DEMO_HOST,
  EVM,
  LEDGER,
  MERCHANT,
  NOW,
  NOW_S,
  OTHER_CONTRACT,
  OTHER_EVM,
  OWNER,
  PAYEE,
  SOROSWAP_ROUTER,
  SOROSWAP_TOKEN,
  STRANGER,
  TMM,
  TOKEN_B,
  USDC_SAC,
  XLM,
  ZERO32,
  activeGrant,
  allowance,
  authEntryEffects,
  autoInput,
  bridgeBurn,
  bytes32Of,
  call,
  chainFor,
  clone,
  contractId,
  effectsInput,
  flow,
  grantFor,
  makeGrantRules,
  makePolicy,
  messageEffects,
  offer,
  op,
  payX402,
  registry,
  requestInput,
  signMessage,
  signPayment,
  signSoroban,
  sorobanEffects,
  stroops,
  swapAggregator,
  swapClassic,
  txEffects,
  writeTip,
  type InputOptions,
  type Scenario,
} from "../testing/fixtures";
import type { DecodedEffects } from "./effects";
import { callOutflows, evaluate, type EffectsEvaluation, type RequestEvaluation } from "./evaluate";
import { ownerFee } from "./outflows";
import { RULES, RULE_CODES, type RuleCode } from "./rules";

const signTx = (effects: DecodedEffects): Scenario => ({ tool: "sign", facts: { tool: "sign", kind: "transaction", effects }, steps: [{ effects }] });
/** Same facts, different decoded steps: reaches the effects-level check only. */
const withSteps = (s: Scenario, edit: (e: DecodedEffects) => void, step = s.steps.length - 1): Scenario => {
  const steps = clone(s.steps);
  edit(steps[step]!.effects);
  return { ...s, steps };
};
const capPolicy = (asset: string, perCall: string, daily = perCall) =>
  makePolicy({ perCall: { ...makePolicy().perCall, [asset]: perCall }, daily: { ...makePolicy().daily, [asset]: daily } });
const burnCall = (opts: { domain?: number; recipient?: string; fn?: string; extra?: string[] } = {}) =>
  call(TMM, opts.fn ?? "deposit_for_burn", [OWNER, "5000000", opts.domain ?? 6, opts.recipient ?? bytes32Of(EVM), USDC_SAC, ZERO32, "0", 2000, ...(opts.extra ?? [])], { root: true });
const routerSwapTo = (to: string) => call(SOROSWAP_ROUTER, "swap_exact_tokens_for_tokens", [stroops("5"), "1", [XLM, SOROSWAP_TOKEN], to, String(NOW_S + 60)], { root: true });

interface Row {
  name: string;
  input: () => RequestEvaluation | EffectsEvaluation;
  rule: RuleCode;
  reason?: string;
}

const req = (s: Scenario, o?: InputOptions) => () => requestInput(s, o);
const eff = (s: Scenario, o?: InputOptions) => () => effectsInput(s, o);
const auto = (s: Scenario, o?: InputOptions) => () => autoInput(s, o);

const requestRows: Row[] = [
  { name: "sign tx for another network", input: req(signTx(txEffects({ network: "stellar:pubnet" }))), rule: "network_not_testnet" },
  { name: "sign tx from another account", input: req(signTx(txEffects({ source: STRANGER }))), rule: "source_not_owner" },
  { name: "sign auth entry for another address", input: req({ ...signTx(authEntryEffects({ source: STRANGER })), facts: { tool: "sign", kind: "auth_entry", effects: authEntryEffects({ source: STRANGER }) } }), rule: "source_not_owner" },
  { name: "sign tx with setOptions", input: req(signTx(txEffects({ ops: [op(0, "setOptions", { signer: { key: STRANGER, weight: 1 } })] }))), rule: "forbidden_op" },
  { name: "sign tx with accountMerge", input: req(signTx(txEffects({ ops: [op(0, "accountMerge", { destination: STRANGER })] }))), rule: "forbidden_op" },
  { name: "sign tx deleting pera.grant", input: req(signTx(txEffects({ ops: [op(0, "manageData", { name: "pera.grant", value: null })], dataWrites: [{ name: "pera.grant", value: null }] }))), rule: "pera_data_key", reason: "Key: pera.grant." },
  { name: "sign tx writing PERA.x", input: req(signTx(txEffects({ dataWrites: [{ name: "PERA.x", value: "AQ==" }] }))), rule: "pera_data_key" },
  { name: "sign a pera: message", input: req(signMessage("pera:bridge:0xabab")), rule: "pera_message" },
  { name: "sign a ' PERA:' message", input: req(signMessage("  PERA:login")), rule: "pera_message" },
  { name: "sign tx with a router swap to a stranger", input: req(signSoroban({ calls: [routerSwapTo(STRANGER)] })), rule: "swap_recipient_not_owner" },
  { name: "sign tx with an aggregator swap to a stranger", input: req(signSoroban({ calls: swapAggregator({ to: STRANGER }).steps[0]!.effects.calls.slice(0, 1) })), rule: "swap_recipient_not_owner" },
  { name: "sign tx with a burn and no registered address", input: req(signSoroban({ calls: [burnCall()] }), { policy: makePolicy({ bridgeDestination: null }) }), rule: "bridge_destination_missing" },
  { name: "sign tx with a burn to another address", input: req(signSoroban({ calls: [burnCall({ recipient: bytes32Of(OTHER_EVM) })] })), rule: "bridge_destination_mismatch" },
  { name: "sign tx with a burn whose recipient does not decode", input: req(signSoroban({ calls: [burnCall({ recipient: "0x1234" })] })), rule: "bridge_destination_mismatch" },
  { name: "sign tx with a burn_with_hook to another address", input: req(signSoroban({ calls: [burnCall({ fn: "deposit_for_burn_with_hook", recipient: bytes32Of(OTHER_EVM), extra: ["0x"] })] })), rule: "bridge_destination_mismatch" },
  { name: "sign tx with a burn to another domain", input: req(signSoroban({ calls: [burnCall({ domain: 3 })] })), rule: "bridge_domain_not_base", reason: `${RULES.bridge_domain_not_base.text} Domain: 3.` },
  { name: "bridge without a registered address", input: req(bridgeBurn(), { policy: makePolicy({ bridgeDestination: null }) }), rule: "bridge_destination_missing" },
  { name: "bridge to another address (case 4)", input: req(bridgeBurn({ destination: OTHER_EVM })), rule: "bridge_destination_mismatch" },
  { name: "pay an upto offer", input: req(payX402(offer({ scheme: "upto" }))), rule: "x402_offer_unsupported" },
  { name: "pay an offer on Base", input: req(payX402(offer({ network: "eip155:84532" }))), rule: "x402_offer_unsupported" },
  { name: "pay an offer in XLM", input: req(payX402(offer({ asset: XLM }))), rule: "x402_offer_unsupported" },
  { name: "pay an offer with maxTimeoutSeconds 86400", input: req(payX402(offer({ maxTimeoutSeconds: 86_400 }))), rule: "x402_offer_unsupported" },
  { name: "pay an offer with maxTimeoutSeconds 0", input: req(payX402(offer({ maxTimeoutSeconds: 0 }))), rule: "x402_offer_unsupported" },
  { name: "pay an offer with a decimal amount", input: req(payX402(offer({ amount: "0.01" }))), rule: "x402_offer_unsupported" },
  { name: "write to a contract outside the allowlist (case 3)", input: req(writeTip(stroops("0.5"), OTHER_CONTRACT)), rule: "write_allowlist" },
  { name: "pay a host outside the list with no payees, before any request", input: req(payX402(null, "evil.example"), { policy: makePolicy({ payPayees: [] }) }), rule: "pay_allowlist" },
  { name: "pay evil<demo host>", input: req(payX402(null, `evil${DEMO_HOST}`), { policy: makePolicy({ payPayees: [] }) }), rule: "pay_allowlist" },
  { name: "pay the apex of a wildcard entry", input: req(payX402(null, "demo.example"), { policy: makePolicy({ payPayees: [], payDomains: ["*.demo.example"] }) }), rule: "pay_allowlist" },
  { name: "pay an offer from an unlisted host to an unlisted payee", input: req(payX402(offer(), "evil.example")), rule: "pay_allowlist" },
  { name: "pay above the per-call cap (case 2)", input: req(payX402(offer({ amount: stroops("0.01") })), { policy: capPolicy(USDC_SAC, stroops("0.001"), stroops("5")) }), rule: "cap.per_call", reason: `${RULES["cap.per_call"].text} 0.01 USDC > 0.001 USDC per call.` },
  { name: "swap above the XLM per-call cap (quote amount)", input: req({ ...swapAggregator(), facts: { ...swapAggregator().facts, quote: { route: "soroswap", amountIn: stroops("11"), minOut: "1" } } as Scenario["facts"] }), rule: "cap.per_call" },
  { name: "swap above the per-call cap before the quote", input: req({ ...swapAggregator(), facts: { tool: "swap", assetIn: XLM, assetOut: SOROSWAP_TOKEN, amountIn: stroops("11"), slippageBps: 50, quote: null } }), rule: "cap.per_call" },
  { name: "bridge above the USDC per-call cap", input: req(bridgeBurn({ amount: stroops("2") })), rule: "cap.per_call" },
  { name: "sign a payment above the XLM per-call cap", input: req(signPayment(stroops("11"))), rule: "cap.per_call" },
  { name: "pay above the daily cap", input: req(payX402(offer({ amount: stroops("0.02") })), { usage: { [USDC_SAC]: stroops("4.99") } }), rule: "cap.daily", reason: `${RULES["cap.daily"].text} 4.99 USDC used + 0.02 USDC > 5 USDC per day.` },
];

const continueRows: [string, () => RequestEvaluation][] = [
  ["sign payment", req(signPayment())],
  ["sign message", req(signMessage())],
  ["write to the demo contract", req(writeTip())],
  ["swap with a quote", req(swapAggregator())],
  ["bridge without a destination argument", req(bridgeBurn())],
  ["bridge to the registered address in upper case", req(bridgeBurn({ destination: EVM.toUpperCase().replace("0X", "0x") }))],
  ["pay the demo host before the 402 is read", req(payX402(null))],
  ["pay an unlisted host while payees exist (the payee is only known later)", req(payX402(null, "evil.example"))],
  ["pay an unlisted host whose offer pays an allowed payee", req(payX402(offer({ payTo: PAYEE }), "evil.example"))],
  ["pay a strict subdomain of a wildcard entry", req(payX402(offer(), "api.demo.example"), { policy: makePolicy({ payDomains: ["*.demo.example"] }) })],
  ["sign tx with an uncapped asset (caps never deny it)", req(signTx(txEffects({ outflows: [flow(SOROSWAP_TOKEN, "999999999999", PAYEE, "sep41_event", false)] })))],
  ["sign tx with an unknown router function", req(signSoroban({ calls: [call(SOROSWAP_ROUTER, "add_liquidity", [XLM, SOROSWAP_TOKEN, "1", "1", "0", "0", STRANGER, "0"], { root: true })] }))],
];

const effectsDenyRows: Row[] = [
  { name: "write step on another network", input: eff(withSteps(writeTip(), (e) => void (e.network = "stellar:pubnet"))), rule: "network_not_testnet" },
  { name: "write step from another account", input: eff(withSteps(writeTip(), (e) => void (e.source = STRANGER))), rule: "source_not_owner" },
  { name: "sign: simulated step adds accountMerge", input: eff(withSteps(signPayment(), (e) => void e.ops.push(op(1, "accountMerge", { destination: STRANGER })))), rule: "forbidden_op" },
  { name: "write step writes pera.grant", input: eff(withSteps(writeTip(), (e) => void e.dataWrites.push({ name: "pera.grant", value: "AA==" }))), rule: "pera_data_key" },
  { name: "sign message whose decoded message is pera:", input: eff({ ...signMessage("hi"), steps: [{ effects: messageEffects("pera:login:x") }] }), rule: "pera_message" },
  { name: "swap B path paying a stranger", input: eff(swapClassic(STRANGER)), rule: "swap_recipient_not_owner" },
  { name: "swap A path to a stranger", input: eff(swapAggregator({ to: STRANGER })), rule: "swap_recipient_not_owner" },
  { name: "swap step with an unreadable payment destination", input: eff(withSteps(swapClassic(), (e) => void (e.ops[1]!.details = {}))), rule: "swap_recipient_not_owner" },
  { name: "bridge without a registered address", input: eff(bridgeBurn(), { policy: makePolicy({ bridgeDestination: null }) }), rule: "bridge_destination_missing" },
  { name: "bridge burn to another address", input: eff(bridgeBurn({ recipient: OTHER_EVM })), rule: "bridge_destination_mismatch" },
  { name: "bridge burn to another domain", input: eff(bridgeBurn({ domain: 3 })), rule: "bridge_domain_not_base" },
  { name: "write step burns to another address", input: eff(withSteps(writeTip(), (e) => void e.calls.push(burnCall({ recipient: bytes32Of(OTHER_EVM) })))), rule: "bridge_destination_mismatch" },
  { name: "pay with maxTimeoutSeconds 86400", input: eff(payX402(offer({ maxTimeoutSeconds: 86_400 }))), rule: "x402_offer_unsupported" },
  { name: "pay effects without an offer", input: eff(payX402(null)), rule: "x402_offer_unsupported" },
  { name: "write: decoded root call to another contract", input: eff(withSteps(writeTip(), (e) => void (e.calls[0] = call(OTHER_CONTRACT, "tip", [OWNER, "1"], { root: true })))), rule: "write_allowlist" },
  { name: "pay unlisted host: offer to an allowed payee, transfer to a stranger", input: eff(withSteps(payX402(offer({ payTo: PAYEE }), "evil.example"), (e) => void (e.outflows[0]!.counterparty = STRANGER))), rule: "pay_allowlist" },
  { name: "sign: simulation moves more than the static decode", input: eff(withSteps(signPayment(), (e) => void (e.outflows[0]!.amount = stroops("11")))), rule: "cap.per_call" },
  { name: "bridge: flows above the requested amount", input: eff(withSteps(bridgeBurn({ amount: stroops("0.5") }), (e) => void (e.outflows[0]!.amount = stroops("2")))), rule: "cap.per_call" },
  { name: "write: the fee pushes XLM over the cap", input: eff(withSteps(writeTip(), (e) => void (e.declaredFee = stroops("10.1"))), {}), rule: "cap.per_call" },
  { name: "write above the daily cap", input: eff(writeTip(stroops("0.5")), { usage: { [USDC_SAC]: stroops("4.6") } }), rule: "cap.daily" },
];

const policy = makePolicy();
const { grant: GRANT, chain: CHAIN } = grantFor(policy);
const shortGrant = (ms: number) => grantFor(policy, { expiresAt: new Date(NOW + ms) });
const tampered = { ...GRANT, rules: { ...GRANT.rules, perCall: { ...GRANT.rules.perCall, [XLM]: stroops("1000") }, daily: { ...GRANT.rules.daily, [XLM]: stroops("1000") } } };
const strictGrant = grantFor(makePolicy({ perCall: { [USDC_SAC]: stroops("1"), [XLM]: stroops("0.5") }, daily: { [USDC_SAC]: stroops("5"), [XLM]: stroops("100") } }));
const EURC_SAC = contractId(30);

const askRows: Row[] = [
  { name: "no grant (case 1)", input: eff(signPayment()), rule: "no_grant" },
  { name: "latest grant only recorded", input: eff(signPayment(), { grant: { ...GRANT, status: "recorded" }, chain: CHAIN }), rule: "no_grant" },
  { name: "grant ended by expiry", input: eff(signPayment(), { grant: { ...GRANT, status: "ended", endReason: "expired" }, chain: CHAIN }), rule: "grant_expired" },
  { name: "grant past expiresAt (case 5)", input: auto(signPayment(), { now: NOW + 86_400_000 }), rule: "grant_expired" },
  { name: "grant killed", input: eff(signPayment(), { grant: { ...GRANT, status: "ended", endReason: "kill_switch" }, chain: CHAIN }), rule: "grant_ended", reason: `${RULES.grant_ended.text} Reason: kill_switch.` },
  { name: "grant for another wallet", input: () => { const rules = makeGrantRules(policy, { wallet: STRANGER }); return effectsInput(signPayment(), { grant: activeGrant(rules), chain: chainFor(rules) }); }, rule: "grant_record_mismatch" },
  { name: "no chain read", input: eff(signPayment(), { grant: GRANT, chain: null }), rule: "grant_record_mismatch" },
  { name: "pera.grant entry removed", input: eff(signPayment(), { grant: GRANT, chain: { grantHash: null, ledger: LEDGER } }), rule: "grant_record_mismatch" },
  { name: "on-chain hash differs", input: eff(signPayment(), { grant: GRANT, chain: { grantHash: "0".repeat(64), ledger: LEDGER } }), rule: "grant_record_mismatch" },
  { name: "rules changed in the database after signing", input: eff(signPayment(), { grant: tampered, chain: CHAIN }), rule: "grant_record_mismatch" },
  { name: "on-chain hash in upper case still matches", input: eff(signPayment(), { grant: GRANT, chain: { ...CHAIN, grantHash: CHAIN.grantHash!.toUpperCase() } }), rule: "grant_allow" },
  { name: "assistant not in the grant (token made after the grant)", input: auto(signPayment(), { caller: TOKEN_B }), rule: "agent_not_in_grant" },
  { name: "tool no longer auto in the policy", input: eff(signPayment(), { policy: makePolicy({ autoTools: ["write"] }), grant: GRANT, chain: CHAIN }), rule: "tool_not_auto" },
  { name: "tool not auto in the signed rules", input: () => effectsInput(signPayment(), { ...grantFor(makePolicy({ autoTools: ["write"] })), policy }), rule: "tool_not_auto" },
  { name: "within the policy but above the signed per-call cap", input: eff(signPayment(stroops("1")), { ...strictGrant, policy }), rule: "grant_rules_violation" },
  { name: "write contract no longer in the signed rules", input: () => effectsInput(writeTip(), { ...grantFor(makePolicy({ writeContracts: [] })), policy }), rule: "grant_rules_violation" },
  { name: "bridge address changed after the grant", input: () => effectsInput(bridgeBurn({ recipient: OTHER_EVM }), { ...grantFor(policy), policy: makePolicy({ bridgeDestination: OTHER_EVM }) }), rule: "grant_rules_violation" },
  { name: "Soroban step not simulated", input: auto(withSteps(writeTip(), (e) => void (e.simulated = false))), rule: "simulation_failed" },
  { name: "step not fully decoded", input: auto(withSteps(writeTip(), (e) => { e.fullyDecoded = false; e.notes = ["outflow from an unverified contract"]; })), rule: "not_fully_decoded", reason: `${RULES.not_fully_decoded.text} outflow from an unverified contract` },
  { name: "no decoded steps", input: auto({ ...signPayment(), steps: [] }), rule: "not_fully_decoded" },
  { name: "outflow of an uncapped asset", input: auto(withSteps(writeTip(), (e) => void e.outflows.push(flow(SOROSWAP_TOKEN, "5", DEMO_CONTRACT, "sep41_event", false)))), rule: "asset_without_cap" },
  { name: "asset capped in the policy but not in the signed rules", input: () => {
      const p = makePolicy({ perCall: { ...policy.perCall, [SOROSWAP_TOKEN]: "100" }, daily: { ...policy.daily, [SOROSWAP_TOKEN]: "100" } });
      return effectsInput(withSteps(writeTip(), (e) => void e.outflows.push(flow(SOROSWAP_TOKEN, "5", DEMO_CONTRACT, "sep41_event", false))), { ...grantFor(policy), policy: p });
    }, rule: "asset_without_cap" },
  { name: "sign: call to a contract outside the allowlist", input: auto(signSoroban({ calls: [call(OTHER_CONTRACT, "ping", [], { root: true })] })), rule: "call_not_allowed" },
  { name: "sign: SAC of an uncapped asset", input: auto(signSoroban({ calls: [call(EURC_SAC, "transfer", [OWNER, PAYEE, "1"], { root: true })] }), { policy }), rule: "call_not_allowed" },
  { name: "swap: unknown router function", input: auto(withSteps(swapAggregator(), (e) => void (e.calls[0] = call(SOROSWAP_ROUTER, "add_liquidity", [XLM, SOROSWAP_TOKEN, "1", "1", "0", "0", OWNER, "0"], { root: true })))), rule: "call_not_allowed" },
  { name: "write: router call is only allowed for swap", input: auto(withSteps(writeTip(), (e) => void e.calls.push({ ...routerSwapTo(OWNER), root: false, depth: 1 }))), rule: "call_not_allowed" },
  { name: "bridge: burn with hook", input: auto(withSteps(bridgeBurn(), (e) => void (e.calls[0] = burnCall({ fn: "deposit_for_burn_with_hook", extra: ["0x00"] })), 1)), rule: "call_not_allowed" },
  { name: "sign: payment to an address outside the lists", input: auto(signPayment(stroops("1"), STRANGER)), rule: "creditor_not_allowed", reason: `${RULES.creditor_not_allowed.text} Recipient: ${STRANGER}.` },
  { name: "write: approve to a stranger", input: auto(withSteps(writeTip(), (e) => void e.allowances.push(allowance(USDC_SAC, STRANGER, "1", LEDGER + 10)))), rule: "creditor_not_allowed" },
  { name: "sign: burn", input: auto(signTx(txEffects({ outflows: [flow(XLM, "1", "burn")] }))), rule: "creditor_not_allowed" },
  { name: "pay: transfer to someone other than the offer's payee", input: auto(withSteps(payX402(), (e) => void (e.outflows[0]!.counterparty = STRANGER))), rule: "creditor_not_allowed" },
  { name: "bridge: USDC to someone other than the TokenMessengerMinter", input: auto(withSteps(bridgeBurn(), (e) => void e.outflows.push(flow(USDC_SAC, "10", STRANGER)), 1)), rule: "creditor_not_allowed" },
  { name: "sign: createAccount", input: auto(signTx(txEffects({ ops: [op(0, "createAccount", { destination: PAYEE, startingBalance: "1" })], outflows: [flow(XLM, stroops("1"), PAYEE, "classic_op")] }))), rule: "op_not_auto" },
  { name: "sign: operation with another source", input: auto(withSteps(signPayment(), (e) => void (e.ops[0]!.source = STRANGER))), rule: "op_not_auto" },
  { name: "sign: changeTrust to an uncapped asset", input: auto(signTx(txEffects({ ops: [op(0, "changeTrust", { line: { contractId: EURC_SAC, code: "EURC", issuer: STRANGER } })] }))), rule: "op_not_auto" },
  { name: "sign: path payment with a low destMin", input: auto(signTx(txEffects({ ops: [op(0, "pathPaymentStrictSend", { destination: OWNER, destMin: "1" })], declaredFee: "100" }))), rule: "op_not_auto" },
  { name: "write: extra bumpSequence", input: auto(withSteps(writeTip(), (e) => void e.ops.push(op(1, "bumpSequence", { bumpTo: "1" })))), rule: "op_not_auto" },
  { name: "sign: createContract host function", input: auto(signSoroban({ hostFunction: "createContract" })), rule: "op_not_auto" },
  { name: "transaction without maxTime", input: auto(withSteps(signPayment(), (e) => void (e.timeBounds = null))), rule: "max_time_missing" },
  { name: "transaction with maxTime 0", input: auto(withSteps(signPayment(), (e) => void (e.timeBounds = { minTime: 0, maxTime: 0 }))), rule: "max_time_missing" },
  { name: "transaction valid for more than 5 minutes", input: auto(withSteps(signPayment(), (e) => void (e.timeBounds = { minTime: 0, maxTime: NOW_S + 301 }))), rule: "max_time_too_far" },
  { name: "transaction valid past the grant", input: auto(signPayment(), shortGrant(100_000)), rule: "max_time_too_far" },
  { name: "transaction with a minSeqNum precondition", input: auto(withSteps(signPayment(), (e) => void (e.preconditions = ["minSeqNum"]))), rule: "preconditions_not_allowed" },
  { name: "auth entry valid for more than 120 ledgers", input: auto(withSteps(payX402(), (e) => void (e.authExpirations = [LEDGER + 121]))), rule: "auth_expiration_too_far" },
  { name: "auth entry valid past the grant", input: auto(payX402(), shortGrant(60_000)), rule: "auth_expiration_too_far" },
  { name: "approve with a far expiration ledger", input: auto(bridgeBurn({ approveLedger: LEDGER + 500 })), rule: "approve_expiration_too_far" },
  { name: "Soroban fee above twice the simulation", input: auto(withSteps(writeTip(), (e) => void (e.declaredFee = "200001"))), rule: "fee_too_high" },
  { name: "Soroban step without a simulated fee", input: auto(withSteps(writeTip(), (e) => void (e.simulatedFee = null))), rule: "fee_too_high" },
  { name: "classic fee above ops × base × 10", input: auto(withSteps(signPayment(), (e) => void (e.declaredFee = "1001"))), rule: "fee_too_high" },
  { name: "swap below the quoted minimum", input: auto(swapAggregator({ out: "39999999" })), rule: "swap_min_out" },
  { name: "swap slippage above 5%", input: auto(swapAggregator({ slippageBps: 501 })), rule: "slippage_too_high" },
];

const allowRows: Row[] = [
  { name: "sign payment to an allowed payee", input: auto(signPayment()), rule: "grant_allow" },
  { name: "sign message (SEP-53)", input: auto(signMessage()), rule: "grant_allow" },
  { name: "sign Soroban SAC transfer to the owner's payee", input: auto(signSoroban({ calls: [call(USDC_SAC, "transfer", [OWNER, PAYEE, "10"], { root: true })], outflows: [flow(USDC_SAC, "10", PAYEE)] })), rule: "grant_allow" },
  { name: "sign changeTrust to USDC and a note", input: auto(signTx(txEffects({ ops: [op(0, "changeTrust", { line: { contractId: USDC_SAC } }), op(1, "manageData", { name: "note", value: "AQ==" })], dataWrites: [{ name: "note", value: "AQ==" }], declaredFee: "200" }))), rule: "grant_allow" },
  { name: "write demo tip", input: auto(writeTip()), rule: "grant_allow" },
  { name: "swap via the aggregator", input: auto(swapAggregator()), rule: "grant_allow" },
  { name: "swap via classic path payment", input: auto(swapClassic()), rule: "grant_allow" },
  { name: "bridge approve + burn", input: auto(bridgeBurn({ destination: EVM })), rule: "grant_allow" },
  { name: "pay the demo resource", input: auto(payX402()), rule: "grant_allow", reason: `${RULES.grant_allow.text} Grant expires ${GRANT.rules.expiresAt}.` },
  { name: "pay an allowed payee on an unlisted host", input: auto(payX402(offer({ payTo: PAYEE }), "evil.example")), rule: "grant_allow" },
];

function check(row: Row): void {
  const d = evaluate(row.input() as EffectsEvaluation);
  expect({ verdict: d.verdict, rule: "rule" in d ? d.rule : undefined }).toEqual({ verdict: RULES[row.rule].verdict, rule: row.rule });
  if (row.reason !== undefined) expect("reason" in d ? d.reason : undefined).toContain(row.reason);
}

describe("evaluate, phase request", () => {
  it.each(requestRows.map((r) => [r.name, r] as const))("%s", (_name, row) => {
    expect(row.input().phase).toBe("request");
    check(row);
  });

  it.each(continueRows)("continues: %s", (_name, input) => {
    expect(evaluate(input())).toEqual({ verdict: "continue" });
  });

  it("never looks at the grant", () => {
    for (const row of requestRows) {
      const withGrant = { ...row.input(), grant: GRANT, chain: CHAIN } as RequestEvaluation;
      expect(evaluate(withGrant)).toEqual(evaluate(row.input() as RequestEvaluation));
    }
  });
});

describe("evaluate, phase effects", () => {
  it.each([...effectsDenyRows, ...askRows, ...allowRows].map((r) => [r.name, r] as const))("%s", (_name, row) => {
    expect(row.input().phase).toBe("effects");
    check(row);
  });
});

describe("rule coverage", () => {
  const evaluateCodes = RULE_CODES.filter((c) => RULES[c].stage !== 0);
  const denyCodes = evaluateCodes.filter((c) => RULES[c].verdict === "deny");

  it("reaches every deny code in phase request", () => {
    expect(new Set(requestRows.map((r) => r.rule))).toEqual(new Set(denyCodes));
  });

  it("reaches every code evaluate can return in phase effects", () => {
    expect(new Set([...effectsDenyRows, ...askRows, ...allowRows].map((r) => r.rule))).toEqual(new Set(evaluateCodes));
  });

  it("reaches every deny code from decoded effects too", () => {
    expect(new Set(effectsDenyRows.map((r) => r.rule))).toEqual(new Set(denyCodes));
  });
});

describe("plan 7: the SOW report cases", () => {
  it("1: sign in ask-first mode → ask / no_grant", () => {
    expect(evaluate(effectsInput(signPayment()))).toMatchObject({ verdict: "ask", rule: "no_grant" });
  });

  const denyCases: { name: string; scenario: () => Scenario; fixed: () => Scenario; policy: ReturnType<typeof makePolicy>; rule: RuleCode }[] = [
    {
      name: "2: pay above the per-call cap (USDC perCall 0.001, price 0.01)",
      scenario: () => payX402(offer({ amount: stroops("0.01") })),
      fixed: () => payX402(offer({ amount: stroops("0.001") })),
      policy: capPolicy(USDC_SAC, stroops("0.001"), stroops("5")),
      rule: "cap.per_call",
    },
    { name: "3: write to a contract outside the allowlist", scenario: () => writeTip(stroops("0.5"), OTHER_CONTRACT), fixed: () => writeTip(), policy, rule: "write_allowlist" },
    { name: "4: bridge to another address than the registered one", scenario: () => bridgeBurn({ destination: OTHER_EVM }), fixed: () => bridgeBurn({ destination: EVM }), policy, rule: "bridge_destination_mismatch" },
  ];

  describe.each(denyCases)("$name", ({ scenario, fixed, policy: p, rule }) => {
    it("denies with the same code and reason with no grant and under an active grant with the tool on auto", () => {
      const s = scenario();
      expect(p.autoTools).toContain(s.tool);
      const askFirst = [evaluate(requestInput(s, { policy: p })), evaluate(effectsInput(s, { policy: p }))];
      const autoMode = [evaluate(requestInput(s, { policy: p, ...grantFor(p) })), evaluate(autoInput(s, { policy: p }))];
      for (const d of [...askFirst, ...autoMode]) expect(d).toMatchObject({ verdict: "deny", rule });
      expect(autoMode).toEqual(askFirst);
    });

    it("the same grant allows the call without the violation (the auto setup is live)", () => {
      expect(evaluate(autoInput(fixed(), { policy: p }))).toMatchObject({ verdict: "allow", rule: "grant_allow" });
    });
  });

  it("5: after expiry the same auto call asks / grant_expired", () => {
    const g = grantFor(policy, { expiresAt: new Date(NOW + 3_600_000) });
    expect(evaluate(autoInput(signPayment(), { ...g, now: NOW + 3_599_999 }))).toMatchObject({ verdict: "allow" });
    expect(evaluate(autoInput(signPayment(), { ...g, now: NOW + 3_600_000 }))).toMatchObject({ verdict: "ask", rule: "grant_expired" });
  });
});

describe("callOutflows", () => {
  const outflows = (s: Scenario, tool = s.tool) => callOutflows({ tool, owner: OWNER, facts: s.facts, steps: s.steps, registry });

  it("bridge: the TMM approve and the burn count once, fees per step", () => {
    expect(outflows(bridgeBurn({ amount: stroops("0.5") }))).toEqual({ [USDC_SAC]: 5_000_000n, [XLM]: 300_000n });
  });

  it("bridge: the requested amount counts when it is larger than the decoded flows", () => {
    const s = bridgeBurn({ amount: stroops("0.5") });
    expect(outflows({ ...s, facts: { tool: "bridge", amount: stroops("0.7"), destination: null } })[USDC_SAC]).toBe(7_000_000n);
  });

  it("bridge: other USDC movement is added on top", () => {
    const s = withSteps(bridgeBurn({ amount: stroops("0.5") }), (e) => void e.outflows.push(flow(USDC_SAC, "1000000", STRANGER)), 1);
    expect(outflows(s)[USDC_SAC]).toBe(6_000_000n);
  });

  it("the same steps outside bridge count approve and transfer separately", () => {
    expect(outflows(bridgeBurn({ amount: stroops("0.5") }), "write")[USDC_SAC]).toBe(10_000_000n);
  });

  it("bridge of 0.6 USDC passes a 1 USDC per-call cap (a double count would deny)", () => {
    expect(evaluate(autoInput(bridgeBurn({ amount: stroops("0.6") })))).toMatchObject({ verdict: "allow" });
  });

  it("counts allowances and fees the owner pays, not fees someone else pays", () => {
    const e = sorobanEffects({ allowances: [allowance(USDC_SAC, DEMO_CONTRACT, "300", LEDGER)], outflows: [flow(USDC_SAC, "200", DEMO_CONTRACT)], declaredFee: "150000" });
    const s: Scenario = { tool: "write", facts: { tool: "write", contract: DEMO_CONTRACT, fn: "tip" }, steps: [{ effects: e }] };
    expect(outflows(s)).toEqual({ [USDC_SAC]: 500n, [XLM]: 150_000n });
    expect(outflows({ ...s, steps: [{ effects: { ...e, feeSource: STRANGER } }] })).toEqual({ [USDC_SAC]: 500n });
  });

  it("drops zero totals and counts nothing for a message", () => {
    expect(outflows(signTx(txEffects({ outflows: [flow(USDC_SAC, "0", PAYEE)], declaredFee: "0" })))).toEqual({});
    expect(outflows(signMessage())).toEqual({});
  });

  it("rejects malformed amounts", () => {
    expect(() => outflows(signTx(txEffects({ outflows: [flow(USDC_SAC, "1.5", PAYEE)] })))).toThrow(expect.objectContaining({ code: "policy_invalid_input" }));
  });
});

describe("fee bumps: the owner signs an inner transaction that can be submitted on its own", () => {
  /** sign: a fee bump around a 1-stroop XLM payment to PAYEE; `feeSource` pays up to `declaredFee`, the inner transaction declares `innerFee`. */
  const bumped = (feeSource: string, declaredFee: string, innerFee: string): Scenario =>
    signTx(
      txEffects({
        ops: [op(0, "payment", { destination: PAYEE, asset: { contractId: XLM, code: "XLM", issuer: null }, amount: "1" })],
        outflows: [flow(XLM, "1", PAYEE, "classic_op")],
        feeSource,
        declaredFee,
        innerFee,
      }),
    );
  /** sign: the same around a Soroban SAC transfer (simulated fee 0.01 XLM). */
  const bumpedSoroban = (feeSource: string, declaredFee: string, innerFee: string): Scenario =>
    signSoroban({ calls: [call(USDC_SAC, "transfer", [OWNER, PAYEE, "10"], { root: true })], outflows: [flow(USDC_SAC, "10", PAYEE)], feeSource, declaredFee, innerFee });
  const outflows = (s: Scenario) => callOutflows({ tool: s.tool, owner: OWNER, facts: s.facts, steps: s.steps, registry });

  it("counts the inner fee as the owner's XLM outflow when another account pays the bump", () => {
    expect(outflows(bumped(STRANGER, "200", "100"))).toEqual({ [XLM]: 101n });
    expect(outflows(bumped(STRANGER, "200", stroops("400")))).toEqual({ [XLM]: 4_000_000_001n });
    expect(ownerFee(bumped(STRANGER, "200", "100").steps[0]!.effects, OWNER)).toBe(100n);
  });

  it("counts the larger fee, not both, when the owner pays the bump too (only one of them can land)", () => {
    expect(outflows(bumped(OWNER, "400", "100"))).toEqual({ [XLM]: 401n });
    expect(outflows(bumped(OWNER, "400", "4000"))).toEqual({ [XLM]: 4001n });
  });

  it("counts no fee for an inner transaction from another account", () => {
    expect(outflows(signTx(txEffects({ source: STRANGER, feeSource: STRANGER, declaredFee: "200", innerFee: "100" })))).toEqual({});
    expect(ownerFee(messageEffects("hi"), OWNER)).toBe(0n);
  });

  it("denies an inner fee above the cap in both modes, from the request facts already", () => {
    for (const feeSource of [STRANGER, OWNER]) {
      const s = bumped(feeSource, "400", stroops("400"));
      const decisions = [evaluate(requestInput(s)), evaluate(effectsInput(s)), evaluate(requestInput(s, grantFor(policy))), evaluate(autoInput(s))];
      for (const d of decisions) expect(d).toMatchObject({ verdict: "deny", rule: "cap.per_call" });
    }
  });

  it("auto: asks when the inner fee is above ops × base × 10, whoever pays the bump", () => {
    for (const feeSource of [STRANGER, OWNER]) {
      expect(evaluate(autoInput(bumped(feeSource, "400", "1001")))).toMatchObject({ verdict: "ask", rule: "fee_too_high", reason: expect.stringContaining("inner transaction") });
      expect(evaluate(autoInput(bumped(feeSource, "400", "1000")))).toMatchObject({ verdict: "allow", rule: "grant_allow" });
    }
  });

  it("auto: asks when a Soroban inner fee is above twice the simulated fee", () => {
    expect(evaluate(autoInput(bumpedSoroban(STRANGER, "150000", "200001")))).toMatchObject({ verdict: "ask", rule: "fee_too_high", reason: expect.stringContaining("inner transaction") });
    expect(evaluate(autoInput(bumpedSoroban(OWNER, "150000", "200001")))).toMatchObject({ verdict: "ask", rule: "fee_too_high" });
    expect(evaluate(autoInput(bumpedSoroban(STRANGER, "150000", "200000")))).toMatchObject({ verdict: "allow", rule: "grant_allow" });
  });

  it("rejects a malformed inner fee", () => {
    expect(() => outflows(bumped(STRANGER, "200", "1e9"))).toThrow(expect.objectContaining({ code: "policy_invalid_input" }));
  });
});

describe("input checks", () => {
  it("throws when facts belong to another tool", () => {
    const input = { ...effectsInput(signPayment()), tool: "pay" as const };
    expect(() => evaluate(input)).toThrow(expect.objectContaining({ code: "policy_invalid_input" }));
  });

  it("never includes the caller's token hash in a reason", () => {
    for (const row of [...askRows, ...allowRows]) {
      const d = evaluate(row.input() as EffectsEvaluation);
      expect(d.reason).not.toContain("a".repeat(64));
      expect(d.reason).not.toContain(TOKEN_B);
    }
  });

  it("reads amount maps without inherited keys", () => {
    const s = signTx(txEffects({ outflows: [flow("constructor", "5", MERCHANT)] }));
    expect(evaluate(requestInput(s))).toEqual({ verdict: "continue" });
  });
});
