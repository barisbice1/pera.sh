import { PeraError } from "@pera/core/errors";
import type { Tool } from "@pera/core/types";
import type { DecodedEffects } from "./effects";
import type { StepEffects } from "./evaluate";
import type { RequestFacts } from "./facts";
import type { ContractRegistry } from "./registry";

/** A base-10 integer amount (stroops) from facts, effects, usage or a policy; throws on anything else. */
export function parseAmount(value: unknown, what: string): bigint {
  if (typeof value !== "string" || !/^\d{1,80}$/.test(value)) {
    throw new PeraError("policy_invalid_input", `${what} is not a non-negative base-10 integer amount`);
  }
  return BigInt(value);
}

/** Reads an amount map entry without touching inherited properties. */
export function amountIn(map: Record<string, string>, asset: string, what: string): bigint | null {
  return Object.hasOwn(map, asset) ? parseAmount(map[asset], `${what}[${asset}]`) : null;
}

export interface OutflowInput {
  tool: Tool;
  owner: string;
  facts: RequestFacts;
  steps: readonly StepEffects[];
  registry: ContractRegistry;
}

function add(totals: Map<string, bigint>, asset: string, amount: bigint): void {
  totals.set(asset, (totals.get(asset) ?? 0n) + amount);
}

/**
 * The most the owner can pay in fees for one decoded transaction, in stroops: the declared fee when the
 * owner is the fee source. A fee bump around the owner's own transaction counts at least the inner fee,
 * because the signed inner transaction can be submitted without the bump. Both share one sequence
 * number, so only one lands: the larger fee counts, never the sum. Zero for non-transactions.
 */
export function ownerFee(e: DecodedEffects, owner: string, what = "effects"): bigint {
  let fee = e.feeSource === owner && e.declaredFee !== null ? parseAmount(e.declaredFee, `${what}.declaredFee`) : 0n;
  const inner = e.innerFee === undefined ? null : parseAmount(e.innerFee, `${what}.innerFee`);
  if (inner !== null && e.source === owner && inner > fee) fee = inner;
  return fee;
}

/**
 * Per-asset outflow of a tool call: every step's outflows and allowances, plus each step's owner fee
 * (ownerFee) as XLM. Bridge: the TMM approve and the burn move the same USDC, so USDC
 * counts once as max(facts.amount, Σ allowances to the TMM, Σ outflows to the TMM) plus any other
 * USDC movement. Zero totals are dropped.
 */
export function outflowTotals(input: OutflowInput): Map<string, bigint> {
  const { owner, registry } = input;
  const bridge = input.tool === "bridge";
  const usdc = registry.usdcSac;
  const tmm = registry.cctpTokenMessengerMinter;
  const totals = new Map<string, bigint>();
  let tmmAllowances = 0n;
  let tmmOutflows = 0n;

  input.steps.forEach((step, i) => {
    const e = step.effects;
    for (const f of e.outflows) {
      const amount = parseAmount(f.amount, `steps[${i}].outflows amount`);
      if (bridge && f.asset === usdc && f.counterparty === tmm) tmmOutflows += amount;
      else add(totals, f.asset, amount);
    }
    for (const a of e.allowances) {
      const amount = parseAmount(a.amount, `steps[${i}].allowances amount`);
      if (bridge && a.asset === usdc && a.spender === tmm) tmmAllowances += amount;
      else add(totals, a.asset, amount);
    }
    const fee = ownerFee(e, owner, `steps[${i}]`);
    if (fee > 0n) add(totals, registry.xlmSac, fee);
  });

  if (bridge) {
    const requested = input.facts.tool === "bridge" ? parseAmount(input.facts.amount, "facts.amount") : 0n;
    let burn = requested;
    if (tmmAllowances > burn) burn = tmmAllowances;
    if (tmmOutflows > burn) burn = tmmOutflows;
    add(totals, usdc, burn);
  }

  for (const [asset, amount] of totals) if (amount === 0n) totals.delete(asset);
  return totals;
}
