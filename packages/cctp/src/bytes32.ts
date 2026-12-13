// Adapted from pera-wallet@09cf7f73:packages/cctp/src/stellar.ts
// Only evmAddressToBytes32 is ported (now checksum-aware); the keyed approveAndBurn is not.
import { PeraError } from "@pera/core/errors";
import type { EvmAddress } from "@pera/core/types";
import { StrKey } from "@stellar/stellar-sdk";
import { bytesToHex, hexToBytes, isAddress, type Hex } from "viem";

const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * 20-byte EVM address → 32 bytes left-padded with zeros (CCTP mint_recipient / destination_caller).
 * Mixed-case input must match its EIP-55 checksum, so a mistyped address is rejected rather than burned to.
 */
export function evmAddressToBytes32(addr: string): Uint8Array {
  if (!isAddress(addr, { strict: true })) {
    throw new PeraError("invalid_evm_address", "expected a 0x-prefixed 20-byte EVM address with a valid checksum", {
      details: { address: addr },
    });
  }
  const out = new Uint8Array(32);
  out.set(hexToBytes(addr), 12);
  return out;
}

export const evmAddressToBytes32Hex = (addr: string): Hex => bytesToHex(evmAddressToBytes32(addr));

/** Validates a 32-byte value (0x-hex or bytes) and returns it as lower-case 0x-hex. */
export function toBytes32Hex(value: string | Uint8Array): Hex {
  if (typeof value === "string") {
    if (!BYTES32_RE.test(value)) throw new PeraError("invalid_bytes32", "expected 0x followed by 64 hex digits", { details: { value } });
    return value.toLowerCase() as Hex;
  }
  if (value.length !== 32) throw new PeraError("invalid_bytes32", `expected 32 bytes, got ${value.length}`);
  return bytesToHex(value);
}

/** bytes32 → lower-case EVM address if the top 12 bytes are zero; null when it cannot be one. */
export function bytes32ToEvmAddress(value: string | Uint8Array): EvmAddress | null {
  const hex = toBytes32Hex(value);
  if (!/^0x0{24}/.test(hex)) return null;
  return `0x${hex.slice(26)}`;
}

/** A 20-byte EVM address or a 32-byte value → bytes32 hex (lets callers pass either form of a recipient). */
export function recipientToBytes32(value: string): Hex {
  return value.length === 42 ? evmAddressToBytes32Hex(value) : toBytes32Hex(value);
}

/**
 * Stellar address → the 32 bytes CCTP writes into messages: the ed25519 key of a G… account or the
 * hash of a C… contract (Circle stellar-utils address_to_bytes32). Used for burnToken, sender and messageSender.
 */
export function stellarAddressToBytes32(addr: string): Hex {
  if (StrKey.isValidEd25519PublicKey(addr)) return bytesToHex(StrKey.decodeEd25519PublicKey(addr));
  if (StrKey.isValidContract(addr)) return bytesToHex(StrKey.decodeContract(addr));
  throw new PeraError("invalid_stellar_address", "expected a Stellar account (G…) or contract (C…) id", { details: { address: addr } });
}
