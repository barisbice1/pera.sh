/**
 * write tool (plan 5.4, SOW D2.3): the owner calls a function on a contract from its write allowlist
 * (the policy denies any other contract before anything is read). Arguments are converted with the
 * contract's own spec, the call is built on fresh chain state and simulated, and the card shows what
 * the simulation says it moves. Owner address-credential authorizations the simulation asks for are
 * signed first (write-auth.ts), then the call is simulated and assembled again and signed.
 */
import { PeraError, isPeraError } from "@pera/core/errors";
import { isContractId } from "@pera/core/types";
import type { RequestFacts } from "@pera/policy";
import { contractArgsFromJson } from "@pera/stellar";
import { rpc, type contract, type xdr } from "@stellar/stellar-sdk";
import { z } from "zod";
import { inputBase } from "./common";
import { decodeWarnings, shortId } from "./sign-card";
import { maxTimeOf } from "./sign-tx";
import { decodeTx, ownerSorobanCall, txStep } from "./steps";
import type { BuiltStep, ToolDefinition } from "./types";
import { ownerAuthEntries, ownerAuthStep } from "./write-auth";
import { simulationFailure, withReturnValue, writeSummary, type WriteIntent } from "./write-call";

export type { WriteIntent } from "./write-call";

/** A Soroban function name (symbol): what buildContractCallTx accepts. */
const FUNCTION_NAME = /^[A-Za-z0-9_]{1,32}$/;

const writeInput = z.object({
  ...inputBase,
  contract_id: z
    .string()
    .trim()
    .refine(isContractId, { error: "contract_id must be a Soroban contract id (C…)" })
    .describe("The contract to call (C…). It must be on the owner's write allowlist."),
  function: z
    .string()
    .trim()
    .regex(FUNCTION_NAME, { error: "function must be a contract function name: 1-32 of A-Z, a-z, 0-9 and _" })
    .describe('The function to call, e.g. "tip".'),
  args: z
    .record(z.string(), z.json())
    .default({})
    .describe("Arguments keyed by parameter name. Integers beyond 2^53 as base-10 strings, bytes as base64, addresses as G…/C… strings."),
});

type WriteInput = z.output<typeof writeInput>;

/** Functions an assistant may call: "__"-prefixed ones (__constructor, __check_auth) are for the host only. */
export function callableFunctions(spec: contract.Spec): string[] {
  return spec
    .funcs()
    .map((f) => f.name.toString())
    .filter((name) => !name.startsWith("__"))
    .sort();
}

/**
 * The call's arguments as ScVals, from the contract's spec: PeraError("unknown_function") listing the
 * functions there are, or PeraError("invalid_args") naming what does not fit (missing, extra or
 * ill-typed argument).
 */
function callArgs(spec: contract.Spec, intent: WriteIntent): xdr.ScVal[] {
  const functions = callableFunctions(spec);
  if (!functions.includes(intent.fn)) {
    throw new PeraError(
      "unknown_function",
      `${intent.contract} has no function "${intent.fn}". ${functions.length > 0 ? `Its functions: ${functions.join(", ")}.` : "It exposes no callable function."}`,
      { details: { contract: intent.contract, fn: intent.fn, functions } },
    );
  }
  try {
    return contractArgsFromJson(spec, intent.fn, intent.args);
  } catch (e) {
    if (isPeraError(e) && e.code.startsWith("contract_")) {
      throw new PeraError("invalid_args", e.message, { cause: e, details: { contract: intent.contract, fn: intent.fn, problem: e.code, ...(e.details ?? {}) } });
    }
    throw e;
  }
}

export const writeTool: ToolDefinition<WriteInput, WriteIntent> = {
  name: "write",
  title: "Call a contract function",
  description: [
    "Calls a function on a Soroban contract as the owner, on Stellar testnet.",
    "Only contracts on the owner's write allowlist; any other contract is refused.",
    "args are keyed by parameter name (JSON; integers beyond 2^53 as strings, bytes as base64, addresses as G…/C…).",
    "pera reads the contract's spec, simulates the call and shows the owner what it moves before signing.",
    "Depending on the owner's policy the call runs at once or waits for the owner's approval (pending_approval).",
    "Returns the transaction hash, the ledger and the function's return value.",
  ].join(" "),
  input: writeInput,

  requestFacts: (input) => ({ tool: "write", contract: input.contract_id, fn: input.function }),

  async resolve(input, tctx) {
    const intent: WriteIntent = { contract: input.contract_id, fn: input.function, args: input.args };
    callArgs(await tctx.app.stellar.contractSpec(intent.contract), intent);
    const facts: RequestFacts = { tool: "write", contract: intent.contract, fn: intent.fn };
    return { intent, facts };
  },

  steps: (intent) => [intent.fn],

  async build(intent, index, _done, tctx): Promise<BuiltStep> {
    if (index !== 0) throw new PeraError("invalid_step", `write has a single step, not step ${index}`);
    const args = callArgs(await tctx.app.stellar.contractSpec(intent.contract), intent);
    const call = await ownerSorobanCall(tctx, { contract: intent.contract, fn: intent.fn, args });
    if (call.failed || !rpc.Api.isSimulationSuccess(call.simulation)) throw simulationFailure(intent, call.simulation);
    const simulation = call.simulation;
    const owned = ownerAuthEntries(intent, call.tx, tctx.owner.address);
    if (owned > 0) return ownerAuthStep({ tctx, intent, call: call.tx, simulation });

    const maxTime = maxTimeOf(call.tx);
    const effects = decodeTx(tctx, call.xdr, simulation);
    const step = txStep({
      tctx,
      label: intent.fn,
      kind: "write",
      xdr: call.xdr,
      hashHex: call.hashHex,
      effects,
      staleAt: maxTime * 1000,
      summary: writeSummary(tctx, intent, effects, simulation, maxTime),
      warnings: decodeWarnings(effects),
    });
    return { ...step, execute: async (signer) => withReturnValue(await step.execute(signer)) };
  },

  cardTitle: (intent) => `Call ${intent.fn} on ${shortId(intent.contract)}`,

  finish: (_intent, outcomes) => ({ status: "succeeded", result: outcomes.at(-1)?.result ?? null }),
};
