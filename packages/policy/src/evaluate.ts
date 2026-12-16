import { PeraError } from "@pera/core/errors";
import type { Tool, Verdict } from "@pera/core/types";
import { allowOrAsk } from "./allow";
import { denyRules } from "./deny";
import type { DecodedEffects } from "./effects";
import type { RequestFacts } from "./facts";
import { outflowTotals } from "./outflows";
import type { ContractRegistry } from "./registry";
import type { RuleCode } from "./rules";
import type { GrantRules, Policy } from "./schema";

/**
 * The grant that decides auto (null if the user never made one): the recorded or active grant if
 * there is one, else the newest ended grant, else the newest draft (@pera/db getGrantForEvaluation).
 * Passing simply the newest grant would let an unsigned draft hide the active grant.
 */
export interface GrantState {
  rules: GrantRules;
  status: "draft" | "recorded" | "active" | "ended";
  /** expired | removed_by_owner | kill_switch | signer_missing | record_removed | replaced | abandoned */
  endReason: string | null;
}

/** Read uncached right before deciding (plan 5.3 step 5). */
export interface ChainState {
  /** Hex of the owner's on-chain `pera.grant` value; null if the entry does not exist. */
  grantHash: string | null;
  /** Latest ledger (from the simulation, or RPC getLatestLedger). */
  ledger: number;
}

export interface EvaluateContext {
  owner: string;
  /** Current policy; bridgeDestination is filled from the signed registration. */
  policy: Policy;
  grant: GrantState | null;
  /** Required for allow; null when no grant is active (no chain read was made). */
  chain: ChainState | null;
  /** sha256 hex of the calling pat_ token. */
  caller: string;
  /** Rolling 24-hour usage per asset contract id (reserved + settled + unknown), in stroops. */
  usage: Record<string, string>;
  /** Epoch milliseconds. */
  now: number;
  registry: ContractRegistry;
}

/** One signed step of a tool call (bridge: approve, burn; swap: optional changeTrust, swap). */
export interface StepEffects {
  effects: DecodedEffects;
  /** Swap A path: the minimum asset_out the quote promises to the owner. */
  minOut?: { asset: string; amount: string } | null;
}

export type RequestEvaluation = EvaluateContext & { phase: "request"; tool: Tool; facts: RequestFacts };
export type EffectsEvaluation = EvaluateContext & { phase: "effects"; tool: Tool; facts: RequestFacts; steps: StepEffects[] };

export interface Decision {
  verdict: Verdict;
  rule: RuleCode;
  reason: string;
}

/** Phase "request" only ever denies or lets the pipeline continue (plan 5.2). */
export type RequestDecision = { verdict: "deny"; rule: RuleCode; reason: string } | { verdict: "continue" };

/**
 * evaluate({tool, phase, ...}) → decision (plan 5.2). Pure: no I/O, no clock reads (use input.now).
 * Order: 1 fixed rules → deny; 2 allowlists → deny; 3 caps → deny; 4 allow only if every condition
 * holds inside an active grant; 5 otherwise ask. Rules 1-3 never look at the grant, so deny is the
 * same in both modes (D1.11) and without a grant allow is impossible (D1.10).
 *
 * Throws PeraError("policy_invalid_input") when facts belong to another tool or an amount (facts,
 * effects, usage, policy) is not a base-10 integer string; callers treat that as a failed call.
 */
export function evaluate(input: RequestEvaluation): RequestDecision;
export function evaluate(input: EffectsEvaluation): Decision;
export function evaluate(input: RequestEvaluation | EffectsEvaluation): RequestDecision | Decision {
  if (input.facts.tool !== input.tool) {
    throw new PeraError("policy_invalid_input", `facts are for ${input.facts.tool}, not ${input.tool}`);
  }
  const steps = input.phase === "effects" ? input.steps : null;
  const denied = denyRules({ tool: input.tool, facts: input.facts, steps, owner: input.owner, usage: input.usage, registry: input.registry }, input.policy);
  if (input.phase === "request") return denied ?? { verdict: "continue" };
  return denied ?? allowOrAsk(input);
}

/**
 * Per-asset outflow of a whole tool call (every step, allowances, and the most the owner can be charged
 * in fees, ownerFee, counted as XLM: a fee bump's inner fee too). The spend ledger reserves exactly
 * these amounts, so caps and reservations agree.
 * Bridge: the CCTP approve to the TokenMessengerMinter and the burn count once (the burn amount).
 * Assets with a zero total are omitted.
 */
export function callOutflows(input: { tool: Tool; owner: string; facts: RequestFacts; steps: StepEffects[]; registry: ContractRegistry }): Record<string, bigint> {
  return Object.fromEntries(outflowTotals(input));
}
