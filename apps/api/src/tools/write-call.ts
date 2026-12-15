/**
 * Pieces of the write tool shared by its plain step (write.ts) and its step with owner authorizations
 * (write-auth.ts): the intent, simulation failures, the card and the result shape.
 */
import { PeraError } from "@pera/core/errors";
import type { DecodedEffects, JsonValue } from "@pera/policy";
import { decodeContractErrorCode, scValToJson } from "@pera/stellar";
import { rpc } from "@stellar/stellar-sdk";
import { addressHref, cardItem, feeItem, flowItems, validityItem } from "./sign-card";
import type { CardItem, StepOutcome, ToolContext } from "./types";

/** JSON-safe (operations.effects): the arguments exactly as the assistant gave them. */
export type WriteIntent = { contract: string; fn: string; args: { [name: string]: JsonValue } };

const firstLine = (s: string): string => (s.split("\n", 1)[0] ?? s).slice(0, 300);

/** Why the call cannot be signed: a contract error (with its code) or archived state to restore first. */
export function simulationFailure(intent: WriteIntent, simulation: rpc.Api.SimulateTransactionResponse): PeraError {
  const where = `${intent.fn} on ${intent.contract}`;
  if (rpc.Api.isSimulationError(simulation)) {
    const contractErrorCode = decodeContractErrorCode(simulation.error);
    const error = firstLine(simulation.error);
    return new PeraError("simulation_failed", `${where} would fail${contractErrorCode === null ? "" : ` with contract error #${contractErrorCode}`}: ${error}`, {
      details: { contract: intent.contract, fn: intent.fn, contractErrorCode, error },
    });
  }
  return new PeraError("simulation_restore_required", `${where} needs archived ledger entries restored before it can run.`, {
    details: { contract: intent.contract, fn: intent.fn },
  });
}

/** The function's result is always part of the answer, null when the network reported none. */
export function withReturnValue(outcome: StepOutcome): StepOutcome {
  const r = outcome.result;
  if (outcome.status !== "succeeded" || r === null || typeof r !== "object" || Array.isArray(r) || "return_value" in r) return outcome;
  return { ...outcome, result: { ...r, return_value: null } };
}

/** Card lines: contract, function, arguments, value movements, extra lines, fee, validity, simulated result. */
export function writeSummary(
  tctx: ToolContext,
  intent: WriteIntent,
  effects: DecodedEffects,
  simulation: rpc.Api.SimulateTransactionSuccessResponse,
  maxTime: number,
  extra: CardItem[] = [],
): CardItem[] {
  const registry = tctx.app.registry;
  const retval = simulation.result?.retval;
  const returns = retval === undefined ? null : scValToJson(retval);
  return [
    cardItem("Contract", intent.contract, addressHref(intent.contract)),
    cardItem("Function", intent.fn),
    cardItem("Arguments", JSON.stringify(intent.args)),
    ...flowItems(effects, registry),
    ...extra,
    ...feeItem(effects, tctx.owner.address, registry),
    validityItem(maxTime),
    ...(returns === null ? [] : [cardItem("Returns (simulated)", JSON.stringify(returns))]),
  ];
}
