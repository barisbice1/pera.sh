// Adapted from pera-wallet@09cf7f73:packages/core/src/stellar.ts
// Changed: no signing here (the owner's Privy wallet signs); simulation failures are PeraErrors with
// the decoded contract error code; a non-throwing variant feeds the effects decoder.
import { rpc, type FeeBumpTransaction, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { PeraError, errorMessage } from "@pera/core/errors";
import { buildContractCallTx } from "../pure/contract-call";
import { toHex } from "../pure/encoding";
import { getAccountSequence } from "./account";
import { getRpc } from "./clients";
import { rpcError, truncate } from "./internal";

/** Extracts 3221 from "Error(Contract, #3221)" style host errors; null when there is none. */
export function decodeContractErrorCode(message: string): number | null {
  const m = /Error\(Contract,\s*#(\d+)\)/.exec(message);
  return m ? Number(m[1]) : null;
}

/** Parsed simulation, error responses included (never throws for a failed simulation). */
export async function trySimulate(tx: Transaction | FeeBumpTransaction): Promise<rpc.Api.SimulateTransactionResponse> {
  try {
    return await getRpc().simulateTransaction(tx);
  } catch (e) {
    throw rpcError("simulateTransaction", e);
  }
}

/** The RPC's raw JSON simulation response, e.g. to record decoder fixtures (rpc.parseRawSimulation reads it back). */
export async function simulateRaw(tx: Transaction | FeeBumpTransaction): Promise<rpc.Api.RawSimulateTransactionResponse> {
  try {
    return await getRpc()._simulateTransaction(tx);
  } catch (e) {
    throw rpcError("simulateTransaction", e);
  }
}

/** Throws simulation_failed (with details.contractErrorCode) or simulation_restore_required unless the simulation succeeded. */
export function requireSimulationSuccess(sim: rpc.Api.SimulateTransactionResponse): rpc.Api.SimulateTransactionSuccessResponse {
  if (rpc.Api.isSimulationError(sim)) {
    const contractErrorCode = decodeContractErrorCode(sim.error);
    const firstLine = sim.error.split("\n", 1)[0] ?? sim.error;
    throw new PeraError(
      "simulation_failed",
      `simulation failed${contractErrorCode === null ? "" : ` with contract error #${contractErrorCode}`}: ${truncate(firstLine, 300)}`,
      { details: { contractErrorCode, error: truncate(sim.error), latestLedger: sim.latestLedger } },
    );
  }
  if (rpc.Api.isSimulationRestore(sim)) {
    throw new PeraError("simulation_restore_required", "archived ledger entries must be restored before this call can run", {
      details: { restoreMinResourceFee: sim.restorePreamble.minResourceFee, latestLedger: sim.latestLedger },
    });
  }
  return sim;
}

/** Simulates and returns the successful simulation, else throws (see requireSimulationSuccess). */
export async function simulate(tx: Transaction | FeeBumpTransaction): Promise<rpc.Api.SimulateTransactionSuccessResponse> {
  return requireSimulationSuccess(await trySimulate(tx));
}

/** Applies a successful simulation (footprint, resource fee, auth) to the transaction. */
export function assemble(tx: Transaction, sim: rpc.Api.SimulateTransactionResponse): Transaction {
  try {
    return rpc.assembleTransaction(tx, sim).build();
  } catch (e) {
    throw new PeraError("assemble_failed", `cannot assemble the transaction: ${errorMessage(e)}`, { cause: e });
  }
}

export interface PrepareContractCallParams {
  source: string;
  contract: string;
  fn: string;
  args: xdr.ScVal[];
  /** 1-300, default 300. */
  timeoutSec?: number;
  /** Inclusion fee per operation in stroops, default 100. */
  fee?: string;
  /** Source sequence when the caller already holds it (inside its account lock); read from RPC otherwise. */
  sequence?: string;
}

export interface PreparedContractCall {
  /** Assembled, unsigned transaction envelope (base64 XDR). */
  xdr: string;
  /** Its testnet hash, hex: what the source signs. */
  hashHex: string;
  transaction: Transaction;
  simulation: rpc.Api.SimulateTransactionSuccessResponse;
  latestLedger: number;
  /** The source sequence the transaction was built on. */
  sequence: string;
}

/** build → simulate → assemble. Throws simulation_failed with the contract error code when the call would fail. */
export async function prepareContractCall(p: PrepareContractCallParams): Promise<PreparedContractCall> {
  const sequence = p.sequence ?? (await getAccountSequence(p.source));
  const tx = buildContractCallTx({
    source: p.source,
    sequence,
    contract: p.contract,
    fn: p.fn,
    args: p.args,
    ...(p.fee === undefined ? {} : { fee: p.fee }),
    ...(p.timeoutSec === undefined ? {} : { timeoutSec: p.timeoutSec }),
  });
  const simulation = await simulate(tx);
  const transaction = assemble(tx, simulation);
  return {
    xdr: transaction.toXdr(),
    hashHex: toHex(transaction.hash()),
    transaction,
    simulation,
    latestLedger: simulation.latestLedger,
    sequence,
  };
}

/** Any valid account id works as the source of a read-only simulation; this one needs no lookup. */
export const SIMULATION_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

/** Read-only contract call via simulation; returns the result ScVal (scValToNative turns it into JS). */
export async function readContract(
  contract: string,
  fn: string,
  args: xdr.ScVal[] = [],
  opts: { source?: string } = {},
): Promise<xdr.ScVal> {
  const tx = buildContractCallTx({ source: opts.source ?? SIMULATION_SOURCE, sequence: "0", contract, fn, args });
  const sim = await simulate(tx);
  if (!sim.result) throw new PeraError("simulation_failed", `simulation of ${fn} returned no result`);
  return sim.result.retval;
}
