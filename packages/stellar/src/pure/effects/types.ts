import type { ContractRegistry } from "@pera/policy";
import type { rpc } from "@stellar/stellar-sdk";

export interface DecodeOptions {
  /** The owner's G… address: outflows are value leaving it, inflows value reaching it. */
  owner: string;
  registry: ContractRegistry;
}

export interface DecodeTransactionOptions extends DecodeOptions {
  /**
   * Parsed simulation of this exact transaction (rpc.Server#simulateTransaction result, or
   * rpc.parseRawSimulation of a recorded raw response). Omit for static decoding: classic
   * transactions decode fully without it; Soroban transactions then report fullyDecoded=false.
   * A successful one sets simulatedFee = minResourceFee + 100 (the single operation's base
   * inclusion fee) and supplies the flows (token events) and, for unassembled transactions, the auth entries.
   */
  simulation?: rpc.Api.SimulateTransactionResponse | null;
}
