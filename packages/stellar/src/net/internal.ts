// Helpers shared by the network modules; not part of the package API.
import { childLogger } from "@pera/core";
import { PeraError, errorMessage } from "@pera/core/errors";

export const log = childLogger("stellar");

export function rpcError(what: string, e: unknown): PeraError {
  return new PeraError("rpc_error", `Stellar RPC ${what} failed: ${errorMessage(e)}`, { cause: e });
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Keeps long host error strings (they embed the whole event log) out of errors and logs. */
export const truncate = (s: string, max = 2000): string => (s.length > max ? `${s.slice(0, max)}…` : s);
