import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";

/** The five MCP tools that go through the owner policy (SOW §3, O3). */
export const TOOLS = ["sign", "write", "swap", "bridge", "pay"] as const;
export type Tool = (typeof TOOLS)[number];

/** Policy decisions (SOW D1.9). */
export const VERDICTS = ["ask", "allow", "deny"] as const;
export type Verdict = (typeof VERDICTS)[number];

/** Stellar account id (G…), checksum-validated. */
export type GAddress = string;
/** Soroban contract id (C…), checksum-validated. */
export type ContractId = string;
/** Lower-case, 0x-prefixed, 20-byte EVM address. */
export type EvmAddress = `0x${string}`;
/** Non-negative integer amount in an asset's smallest unit (7 decimals for Stellar assets), as a base-10 string. */
export type Stroops = string;

export const isGAddress = (s: string): boolean => StrKey.isValidEd25519PublicKey(s);
export const isContractId = (s: string): boolean => StrKey.isValidContract(s);

export const GAddressSchema = z.string().refine(isGAddress, { error: "expected a Stellar account id (G…)" });
export const ContractIdSchema = z.string().refine(isContractId, { error: "expected a Soroban contract id (C…)" });
export const EvmAddressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, { error: "expected a 0x-prefixed 20-byte EVM address" })
  .transform((s) => s.toLowerCase() as EvmAddress);
/** i128-safe upper bound is far above anything a cap needs; 39 digits keeps BigInt parsing cheap. */
export const StroopsSchema = z.string().regex(/^(0|[1-9][0-9]{0,38})$/, { error: "expected a non-negative integer amount in stroops" });
/** Canonical UTC timestamp exactly as Date.prototype.toISOString() prints it (needed for stable grant hashes). */
export const IsoTimestampSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, { error: "expected an ISO-8601 UTC timestamp like 2026-12-13T10:00:00.000Z" })
  .refine((s) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s, { error: "invalid timestamp" });
/** Lower-case hex SHA-256 digest. */
export const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, { error: "expected a lower-case hex SHA-256 digest" });
