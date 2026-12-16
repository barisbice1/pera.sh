import { BASE_FEE_STROOPS, LEDGER_SECONDS, STELLAR_NETWORK } from "@pera/core/constants";
import type { Tool } from "@pera/core/types";
import { soroswapRecipient } from "./contracts";
import { denyRules, isPeraDataKey } from "./deny";
import type { DecodedCall, DecodedEffects, DecodedOp, JsonValue } from "./effects";
import type { Decision, EffectsEvaluation } from "./evaluate";
import { formatAmount } from "./format";
import { grantRulesHash } from "./hash";
import {
  AUTO_CLASSIC_FEE_FACTOR,
  AUTO_MAX_AUTH_LEDGERS,
  AUTO_MAX_SLIPPAGE_BPS,
  AUTO_MAX_TX_SECONDS,
  AUTO_SOROBAN_FEE_FACTOR,
} from "./limits";
import { outflowTotals, parseAmount } from "./outflows";
import { RULES, type RuleCode } from "./rules";
import type { GrantRules, Policy } from "./schema";

export type AskCode = { [K in RuleCode]: (typeof RULES)[K]["verdict"] extends "ask" ? K : never }[RuleCode];

const ask = (rule: AskCode, detail?: string): Decision => ({
  verdict: "ask",
  rule,
  reason: detail ? `${RULES[rule].text} ${detail}` : RULES[rule].text,
});

const hasCap = (p: Policy, asset: string): boolean => Object.hasOwn(p.perCall, asset) && Object.hasOwn(p.daily, asset);
const inBoth = (policy: readonly string[], rules: readonly string[], x: string): boolean => policy.includes(x) && rules.includes(x);

function grantHashMatches(rules: GrantRules, onChain: string): boolean {
  try {
    // Recomputed from the rules on every call: a stored rules_hash is never trusted.
    return grantRulesHash(rules) === onChain.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Rule 4 of plan 5.2, reached only when rules 1-3 passed: allow when every condition holds inside
 * an active grant, otherwise ask with the code of the first failing condition (a → q).
 */
export function allowOrAsk(input: EffectsEvaluation): Decision {
  const { grant, chain, policy, owner, tool, facts, steps, registry, now } = input;

  // a, b: an active grant.
  if (grant === null) return ask("no_grant");
  if (grant.status !== "active") {
    if (grant.status === "ended") return grant.endReason === "expired" ? ask("grant_expired") : ask("grant_ended", grant.endReason ? `Reason: ${grant.endReason}.` : undefined);
    return ask("no_grant", `The latest grant is ${grant.status}, not active.`);
  }
  const rules = grant.rules;

  // c: before expiry (an unreadable expiry counts as expired).
  const expiresMs = Date.parse(rules.expiresAt);
  if (!(now < expiresMs)) return ask("grant_expired", `Expired at ${rules.expiresAt}.`);

  // d, e: the grant is this wallet's, on testnet, and its hash is what the owner wrote on chain.
  if (rules.wallet !== owner || rules.network !== STELLAR_NETWORK) return ask("grant_record_mismatch", "The grant was made for another wallet or network.");
  if (chain === null || chain.grantHash === null) return ask("grant_record_mismatch", "No pera.grant entry on the owner's account.");
  if (!grantHashMatches(rules, chain.grantHash)) return ask("grant_record_mismatch", "The on-chain pera.grant value is not the hash of the grant rules.");

  // f, g: this assistant and this tool are covered.
  if (!rules.agentTokenHashes.includes(input.caller.toLowerCase())) return ask("agent_not_in_grant");
  if (!inBoth(policy.autoTools, rules.autoTools, tool)) return ask("tool_not_auto", `Tool: ${tool}.`);

  // h: rules 1-3 again with the signed rules as the policy; the stricter of both applies.
  const violation = denyRules({ tool, facts, steps, owner, usage: input.usage, registry }, rules);
  if (violation) return ask("grant_rules_violation", `${violation.rule}: ${violation.reason}`);

  // i: every step simulated and fully decoded.
  if (steps.length === 0) return ask("not_fully_decoded", "No effects were decoded.");
  if (steps.some((s) => s.effects.soroban && !s.effects.simulated)) return ask("simulation_failed");
  const undecoded = steps.find((s) => !s.effects.fullyDecoded);
  if (undecoded) return ask("not_fully_decoded", undecoded.effects.notes.length ? undecoded.effects.notes.join(" ") : undefined);

  // j: every asset leaving the wallet is capped in both.
  const out = outflowTotals({ tool, owner, facts, steps, registry });
  const uncapped = [...out.keys()].sort().find((a) => !hasCap(policy, a) || !hasCap(rules, a));
  if (uncapped) return ask("asset_without_cap", `Asset: ${formatAmount(uncapped, out.get(uncapped)!, registry)}.`);

  // k: every call the owner authorizes stays inside the allowlists.
  const call = steps.flatMap((s) => s.effects.calls).find((c) => (c.root || c.authorizedByOwner) && !callAllowed(c, input, rules));
  if (call) return ask("call_not_allowed", `${call.contract} ${call.fn}.`);

  // l: value only reaches known parties.
  const creditor = disallowedCreditor(input, rules);
  if (creditor) return ask("creditor_not_allowed", `Recipient: ${creditor}.`);

  // m: only operations that never need the owner.
  for (const s of steps) {
    const op = s.effects.ops.find((o) => (o.source !== null && o.source !== owner) || !opAllowed(o, s.effects, input, rules));
    if (op) return ask("op_not_auto", `Operation ${op.index}: ${op.type}${op.source !== null && op.source !== owner ? ` (source ${op.source})` : ""}.`);
  }

  // n: short-lived transactions.
  const txs = steps.map((s) => s.effects).filter((e) => e.kind === "transaction");
  if (txs.some((e) => e.timeBounds === null || !(e.timeBounds.maxTime > 0))) return ask("max_time_missing");
  const maxTimeMs = Math.min(now + AUTO_MAX_TX_SECONDS * 1000, expiresMs);
  const late = txs.find((e) => e.timeBounds!.maxTime * 1000 > maxTimeMs);
  if (late) return ask("max_time_too_far", `maxTime ${late.timeBounds!.maxTime}, at most ${Math.floor(maxTimeMs / 1000)}.`);
  // A minSeqNum (or other relaxation) would let a signed transaction outlive the kill switch's bump.
  const relaxed = txs.find((e) => e.preconditions.length > 0);
  if (relaxed) return ask("preconditions_not_allowed", `Set: ${relaxed.preconditions.join(", ")}.`);

  // o: signed authorizations and allowances expire soon and before the grant.
  const ledgerBound = chain.ledger + Math.min(AUTO_MAX_AUTH_LEDGERS, Math.floor((expiresMs - now) / (LEDGER_SECONDS * 1000)));
  const farAuth = steps.flatMap((s) => s.effects.authExpirations).find((l) => !(l <= ledgerBound));
  if (farAuth !== undefined) return ask("auth_expiration_too_far", `Ledger ${farAuth}, at most ${ledgerBound}.`);
  const farAllowance = steps.flatMap((s) => s.effects.allowances).find((a) => !(a.expirationLedger <= ledgerBound));
  if (farAllowance) return ask("approve_expiration_too_far", `Ledger ${farAllowance.expirationLedger}, at most ${ledgerBound}.`);

  // p: fees near what the network asks.
  for (const e of txs) {
    const r = feeIssue(e, input);
    if (r) return ask("fee_too_high", r);
  }

  // q: swap slippage and the quoted minimum output.
  if (facts.tool === "swap") {
    if (!(facts.slippageBps <= AUTO_MAX_SLIPPAGE_BPS)) return ask("slippage_too_high", `${facts.slippageBps} bps.`);
    for (const s of steps) {
      if (!s.minOut) continue;
      const min = parseAmount(s.minOut.amount, "minOut.amount");
      const got = s.effects.inflows
        .filter((f) => f.asset === s.minOut!.asset)
        .reduce((sum, f) => sum + parseAmount(f.amount, "inflows amount"), 0n);
      if (got < min) return ask("swap_min_out", `${formatAmount(s.minOut.asset, got, registry)} < ${formatAmount(s.minOut.asset, min, registry)}.`);
    }
  }

  return { verdict: "allow", rule: "grant_allow", reason: `${RULES.grant_allow.text} Grant expires ${rules.expiresAt}.` };
}

function callAllowed(c: DecodedCall, input: EffectsEvaluation, rules: GrantRules): boolean {
  const { policy, registry, tool, owner } = input;
  if (inBoth(policy.writeContracts, rules.writeContracts, c.contract)) return true;
  if (Object.hasOwn(registry.sacAssets, c.contract) && hasCap(policy, c.contract) && hasCap(rules, c.contract)) return true;
  // Only the known swap functions, paying the owner (rule 1 already denied other recipients).
  if (tool === "swap" && soroswapRecipient(c, registry) === owner) return true;
  if (tool === "bridge" && c.contract === registry.cctpTokenMessengerMinter && c.fn === "deposit_for_burn") return true;
  return false;
}

/** l: sign and write pay only the owner, allowed payees and allowed contracts; pay only the offer's payee; bridge only the TMM. */
function disallowedCreditor(input: EffectsEvaluation, rules: GrantRules): string | null {
  const { tool, facts, owner, policy, registry, steps } = input;
  let allowed: (party: string) => boolean;
  if (tool === "sign" || tool === "write") {
    allowed = (p) => p === owner || inBoth(policy.payPayees, rules.payPayees, p) || inBoth(policy.writeContracts, rules.writeContracts, p);
  } else if (tool === "pay") {
    const payTo = facts.tool === "pay" ? facts.offer?.payTo : undefined;
    allowed = (p) => p === payTo;
  } else if (tool === "bridge") {
    allowed = (p) => p === registry.cctpTokenMessengerMinter;
  } else {
    // swap: input goes to pool contracts; output to the owner is a fixed rule.
    return null;
  }
  for (const s of steps) {
    const out = s.effects.outflows.find((f) => !allowed(f.counterparty));
    if (out) return out.counterparty;
    const allowance = s.effects.allowances.find((a) => !allowed(a.spender));
    if (allowance) return allowance.spender;
  }
  return null;
}

function assetId(v: JsonValue | undefined): string | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const id = v["contractId"];
  return typeof id === "string" ? id : null;
}

/** Operation types that may run without asking, per tool (plan 5.4; sign per rule 4 m). */
function opAllowed(op: DecodedOp, e: DecodedEffects, input: EffectsEvaluation, rules: GrantRules): boolean {
  const tool: Tool = input.tool;
  switch (op.type) {
    case "invokeHostFunction":
      return tool !== "pay" && e.hostFunction === "invokeContract";
    case "payment":
      return tool === "sign";
    case "manageData": {
      const name = op.details["name"];
      return tool === "sign" && !(typeof name === "string" && isPeraDataKey(name));
    }
    case "changeTrust": {
      const asset = assetId(op.details["line"] ?? op.details["asset"]);
      if (asset === null) return false;
      const capped = hasCap(input.policy, asset) && hasCap(rules, asset);
      if (tool === "sign") return capped;
      // Swap B path / Soroswap 428: a trustline to the asset being bought.
      return tool === "swap" && (capped || (input.facts.tool === "swap" && asset === input.facts.assetOut));
    }
    case "pathPaymentStrictSend":
    case "pathPaymentStrictReceive":
      return tool === "swap";
    default:
      return false;
  }
}

/**
 * Rule 4 p: the declared fee, and a fee bump's inner fee (the signed inner transaction can be submitted
 * without the bump), at most AUTO_SOROBAN_FEE_FACTOR × the simulated fee (Soroban) or
 * AUTO_CLASSIC_FEE_FACTOR × the base fee per operation (classic).
 */
function feeIssue(e: DecodedEffects, input: EffectsEvaluation): string | null {
  const fmt = (n: bigint) => formatAmount(input.registry.xlmSac, n, input.registry);
  if (e.declaredFee === null) return "No declared fee.";
  const declared = parseAmount(e.declaredFee, "declaredFee");
  const inner = e.innerFee === undefined ? null : parseAmount(e.innerFee, "innerFee");
  const innerText = (n: bigint) => `The inner transaction declares ${fmt(n)}; signed, it can be submitted without the fee bump.`;
  if (e.soroban) {
    if (e.simulatedFee === null) return "No simulated fee to compare with.";
    const simulated = parseAmount(e.simulatedFee, "simulatedFee");
    const limit = AUTO_SOROBAN_FEE_FACTOR * simulated;
    if (declared > limit) return `${fmt(declared)} declared, ${fmt(simulated)} simulated.`;
    return inner !== null && inner > limit ? `${innerText(inner)} ${fmt(simulated)} simulated.` : null;
  }
  const limit = BigInt(e.ops.length) * BigInt(BASE_FEE_STROOPS) * AUTO_CLASSIC_FEE_FACTOR;
  if (declared > limit) return `${fmt(declared)} declared for ${e.ops.length} operation(s), at most ${fmt(limit)}.`;
  return inner !== null && inner > limit ? `${innerText(inner)} At most ${fmt(limit)} for ${e.ops.length} operation(s).` : null;
}
