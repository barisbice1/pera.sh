// Input checks shared by the builders. Errors are PeraErrors with stable snake_case codes.
import { StrKey } from "@stellar/stellar-sdk";
import { PeraError } from "@pera/core/errors";

const INT64_MAX = (1n << 63n) - 1n;

export function assertAccountId(address: unknown, field: string): asserts address is string {
  // Plain G… only: owner transactions and Soroban sources may not be muxed (M…) accounts.
  if (typeof address !== "string" || !StrKey.isValidEd25519PublicKey(address)) {
    throw new PeraError("invalid_address", `${field} must be a Stellar account id (G…)`, { details: { field } });
  }
}

export function assertContractId(address: unknown, field: string): asserts address is string {
  if (typeof address !== "string" || !StrKey.isValidContract(address)) {
    throw new PeraError("invalid_contract", `${field} must be a Soroban contract id (C…)`, { details: { field } });
  }
}

/**
 * Parses an account sequence number (base-10 int64). `headroom` is how far the transaction may move
 * it (1 for the next sequence, more for bumpSequence), so the result can never overflow int64.
 */
export function parseSequence(sequence: unknown, headroom = 1n): bigint {
  if (typeof sequence !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(sequence)) {
    throw new PeraError("invalid_sequence", "sequence must be a base-10 int64 string");
  }
  const seq = BigInt(sequence);
  if (seq > INT64_MAX - headroom) throw new PeraError("invalid_sequence", "sequence is too close to the int64 limit");
  return seq;
}

export function assertLedger(ledger: unknown, field: string): asserts ledger is number {
  if (typeof ledger !== "number" || !Number.isInteger(ledger) || ledger <= 0 || ledger > 0xffffffff) {
    throw new PeraError("invalid_ledger", `${field} must be a uint32 ledger sequence`, { details: { field } });
  }
}

/** Current Unix time in whole seconds. */
export const nowSeconds = (): number => Math.floor(Date.now() / 1000);

export function resolveNow(nowSec: number | undefined): number {
  const now = nowSec ?? nowSeconds();
  if (!Number.isSafeInteger(now) || now <= 0) throw new PeraError("invalid_time", "nowSec must be a positive Unix time in seconds");
  return now;
}
