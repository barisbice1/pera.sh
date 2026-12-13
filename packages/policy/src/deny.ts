import { CCTP, STELLAR_NETWORK } from "@pera/core/constants";
import type { Tool } from "@pera/core/types";
import { SOROSWAP_UNKNOWN, cctpBurn, evmAddressFromBytes32, isCctpBurnCall, soroswapRecipient, type CctpBurn } from "./contracts";
import { hostMatchesDomains } from "./domains";
import type { DecodedEffects } from "./effects";
import type { StepEffects } from "./evaluate";
import type { RequestFacts, X402Offer } from "./facts";
import { formatAmount } from "./format";
import { X402_MAX_TIMEOUT_SECONDS } from "./limits";
import { amountIn, outflowTotals, parseAmount } from "./outflows";
import type { ContractRegistry } from "./registry";
import { RULES, type RuleCode } from "./rules";
import type { Policy } from "./schema";

export type DenyCode = { [K in RuleCode]: (typeof RULES)[K]["verdict"] extends "deny" ? K : never }[RuleCode];
export type DenyDecision = { verdict: "deny"; rule: DenyCode; reason: string };

/** Everything rules 1-3 look at. They never see the grant, the chain state, the caller or the clock (D1.11). */
export interface DenyInput {
  tool: Tool;
  facts: RequestFacts;
  /** null in phase "request". */
  steps: readonly StepEffects[] | null;
  owner: string;
  usage: Record<string, string>;
  registry: ContractRegistry;
}

const deny = (rule: DenyCode, detail?: string): DenyDecision => ({
  verdict: "deny",
  rule,
  reason: detail ? `${RULES[rule].text} ${detail}` : RULES[rule].text,
});

const FORBIDDEN_OPS = new Set(["setOptions", "accountMerge"]);
const SWAP_PAYMENT_OPS = new Set(["payment", "pathPaymentStrictSend", "pathPaymentStrictReceive"]);

/** Reserved for the owner's grant record (pera.grant); matched case-insensitively. */
export const isPeraDataKey = (name: string): boolean => name.toLowerCase().startsWith("pera.");
/** Reserved for pera's own owner confirmations (bridge registration, login). */
export const isPeraMessage = (message: string): boolean => message.trimStart().toLowerCase().startsWith("pera:");

/**
 * Rules 1-3 of plan 5.2 with `policy` (the current policy, or the grant rules for allow condition h).
 * Phase "request" passes steps = null and only the facts are checked; phase "effects" also checks
 * every step's decoded effects and the call's total outflows.
 */
export function denyRules(input: DenyInput, policy: Policy): DenyDecision | null {
  return fixedRules(input, policy) ?? allowlistRules(input, policy) ?? capRules(input, policy);
}

// 1. Fixed rules.

function fixedRules(input: DenyInput, policy: Policy): DenyDecision | null {
  const f = input.facts;
  let r: DenyDecision | null = null;
  if (f.tool === "sign") {
    r = f.kind === "message" ? (isPeraMessage(f.message) ? deny("pera_message") : null) : effectsFixedRules(f.effects, input, policy);
  } else if (f.tool === "bridge") {
    r = bridgeFactsRule(f.destination, policy);
  } else if (f.tool === "pay") {
    if (f.offer) r = offerRule(f.offer, input.registry);
    else if (input.steps) r = deny("x402_offer_unsupported", "No x402 offer was read.");
  }
  if (r) return r;
  for (const step of input.steps ?? []) {
    r = effectsFixedRules(step.effects, input, policy);
    if (r) return r;
  }
  return null;
}

function effectsFixedRules(e: DecodedEffects, input: DenyInput, policy: Policy): DenyDecision | null {
  const { owner, registry } = input;
  if (e.network !== STELLAR_NETWORK) return deny("network_not_testnet", `Network: ${e.network}.`);
  if (e.kind !== "message" && e.source !== owner) return deny("source_not_owner", `Source: ${e.source ?? "none"}.`);
  const forbidden = e.ops.find((op) => FORBIDDEN_OPS.has(op.type));
  if (forbidden) return deny("forbidden_op", `Operation ${forbidden.index}: ${forbidden.type}.`);
  const reserved = e.dataWrites.find((w) => isPeraDataKey(w.name));
  if (reserved) return deny("pera_data_key", `Key: ${reserved.name}.`);
  if (e.message !== null && isPeraMessage(e.message)) return deny("pera_message");

  for (const call of e.calls) {
    const to = soroswapRecipient(call, registry);
    if (to !== null && to !== SOROSWAP_UNKNOWN && to !== owner) return deny("swap_recipient_not_owner", `${call.fn} on ${call.contract} sends to ${to}.`);
  }
  for (const call of e.calls) {
    if (!isCctpBurnCall(call, registry)) continue;
    const r = burnRule(cctpBurn(call, registry), policy);
    if (r) return r;
  }
  if (input.tool === "swap") {
    for (const op of e.ops) {
      if (!SWAP_PAYMENT_OPS.has(op.type)) continue;
      const dest = op.details["destination"];
      if (dest !== owner) return deny("swap_recipient_not_owner", `Operation ${op.index} (${op.type}) pays ${typeof dest === "string" ? dest : "an unreadable destination"}.`);
    }
  }
  return null;
}

function burnRule(burn: CctpBurn | null, policy: Policy): DenyDecision | null {
  const registered = policy.bridgeDestination;
  if (registered === null) return deny("bridge_destination_missing");
  // A burn whose recipient cannot be read cannot be shown to go to the registered address.
  if (burn === null) return deny("bridge_destination_mismatch", "The burn arguments could not be decoded.");
  if (burn.destinationDomain !== CCTP.baseSepoliaDomain) return deny("bridge_domain_not_base", `Domain: ${burn.destinationDomain}.`);
  const recipient = evmAddressFromBytes32(burn.mintRecipient);
  if (recipient === null || recipient !== registered.toLowerCase()) {
    return deny("bridge_destination_mismatch", `Mint recipient ${recipient ?? burn.mintRecipient}; registered ${registered}.`);
  }
  return null;
}

function bridgeFactsRule(destination: string | null, policy: Policy): DenyDecision | null {
  const registered = policy.bridgeDestination;
  if (registered === null) return deny("bridge_destination_missing");
  if (destination !== null && destination.toLowerCase() !== registered.toLowerCase()) {
    return deny("bridge_destination_mismatch", `Requested ${destination}; registered ${registered}.`);
  }
  return null;
}

function offerRule(offer: X402Offer, registry: ContractRegistry): DenyDecision | null {
  // The offer comes from a remote server: check types too.
  if (offer.scheme !== "exact") return deny("x402_offer_unsupported", `Scheme: ${String(offer.scheme)}.`);
  if (offer.network !== STELLAR_NETWORK) return deny("x402_offer_unsupported", `Network: ${String(offer.network)}.`);
  if (offer.asset !== registry.usdcSac) return deny("x402_offer_unsupported", `Asset: ${String(offer.asset)}.`);
  const t = offer.maxTimeoutSeconds;
  if (typeof t !== "number" || !(t > 0 && t <= X402_MAX_TIMEOUT_SECONDS)) return deny("x402_offer_unsupported", `maxTimeoutSeconds: ${String(t)}.`);
  if (typeof offer.amount !== "string" || !/^[1-9]\d{0,38}$/.test(offer.amount)) return deny("x402_offer_unsupported", "The amount is not a positive integer.");
  if (typeof offer.payTo !== "string" || offer.payTo.length === 0) return deny("x402_offer_unsupported", "No payee.");
  return null;
}

// 2. Allowlists.

function allowlistRules(input: DenyInput, policy: Policy): DenyDecision | null {
  const f = input.facts;
  if (f.tool === "write") {
    if (!policy.writeContracts.includes(f.contract)) return deny("write_allowlist", `Contract: ${f.contract}.`);
    for (const step of input.steps ?? []) {
      const root = step.effects.calls.find((c) => c.root && !policy.writeContracts.includes(c.contract));
      if (root) return deny("write_allowlist", `Contract: ${root.contract}.`);
    }
  }
  if (f.tool === "pay" && !hostMatchesDomains(f.host, policy.payDomains)) {
    if (f.offer === null) {
      // Decided from the URL alone, before any outbound request.
      if (policy.payPayees.length === 0) return deny("pay_allowlist", `Host: ${f.host}.`);
    } else if (!policy.payPayees.includes(f.offer.payTo)) {
      return deny("pay_allowlist", `Host: ${f.host}; payee: ${f.offer.payTo}.`);
    }
    // Without a domain match every actual recipient must be an allowed payee.
    for (const step of input.steps ?? []) {
      const e = step.effects;
      const out = e.outflows.find((o) => !policy.payPayees.includes(o.counterparty));
      if (out) return deny("pay_allowlist", `Host: ${f.host}; payee: ${out.counterparty}.`);
      const allowance = e.allowances.find((a) => !policy.payPayees.includes(a.spender));
      if (allowance) return deny("pay_allowlist", `Host: ${f.host}; spender: ${allowance.spender}.`);
    }
  }
  return null;
}

// 3. Caps.

/** Amounts the facts alone promise to move (the request-phase view, re-checked at effects). */
function factsOutflows(input: DenyInput): Map<string, bigint> {
  const f = input.facts;
  switch (f.tool) {
    case "sign":
      return f.kind === "message" ? new Map() : outflowTotals({ ...input, facts: f, steps: [{ effects: f.effects }] });
    case "swap":
      return new Map([[f.assetIn, parseAmount(f.quote ? f.quote.amountIn : f.amountIn, "facts.amountIn")]]);
    case "bridge":
      return new Map([[input.registry.usdcSac, parseAmount(f.amount, "facts.amount")]]);
    case "pay":
      return f.offer ? new Map([[f.offer.asset, parseAmount(f.offer.amount, "offer.amount")]]) : new Map();
    case "write":
      return new Map();
  }
}

function capCheck(out: Map<string, bigint>, input: DenyInput, policy: Policy): DenyDecision | null {
  const assets = [...out.keys()].filter((a) => out.get(a)! > 0n).sort();
  const fmt = (asset: string, n: bigint) => formatAmount(asset, n, input.registry);
  for (const asset of assets) {
    const amount = out.get(asset)!;
    const cap = amountIn(policy.perCall, asset, "perCall");
    if (cap !== null && amount > cap) return deny("cap.per_call", `${fmt(asset, amount)} > ${fmt(asset, cap)} per call.`);
  }
  for (const asset of assets) {
    const amount = out.get(asset)!;
    const cap = amountIn(policy.daily, asset, "daily");
    if (cap === null) continue;
    const used = amountIn(input.usage, asset, "usage") ?? 0n;
    if (used + amount > cap) return deny("cap.daily", `${fmt(asset, used)} used + ${fmt(asset, amount)} > ${fmt(asset, cap)} per day.`);
  }
  return null;
}

function capRules(input: DenyInput, policy: Policy): DenyDecision | null {
  const r = capCheck(factsOutflows(input), input, policy);
  if (r || input.steps === null) return r;
  return capCheck(outflowTotals({ ...input, steps: input.steps }), input, policy);
}
