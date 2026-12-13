// Adapted from pera-wallet@09cf7f73:packages/cctp/src/stellar.ts
// Only the approve and deposit_for_burn argument lists survive, as unsigned call specs. Building,
// simulating, signing and submitting belong to @pera/stellar and the owner's Privy wallet.
import { CCTP, USDC } from "@pera/core/constants";
import { PeraError } from "@pera/core/errors";
import { isGAddress, type EvmAddress } from "@pera/core/types";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { hexToBytes, type Hex } from "viem";
import { evmAddressToBytes32, toBytes32Hex } from "./bytes32";
import { FAST_FINALITY_THRESHOLD, STANDARD_FINALITY_THRESHOLD, ZERO_BYTES32 } from "./constants";
import { computeMaxFee, MIN_BRIDGE_STROOPS, normaliseBridgeAmount } from "./fees";

/** One Soroban contract invocation, not yet wrapped in a transaction. */
export interface ContractCallSpec {
  /** Contract id (C…). */
  contract: string;
  fn: string;
  args: xdr.ScVal[];
}

/** Argument names of TokenMessengerMinterV2.deposit_for_burn, in call order (circlefin/stellar-cctp). */
export const DEPOSIT_FOR_BURN_ARGS = [
  "caller",
  "amount",
  "destination_domain",
  "mint_recipient",
  "burn_token",
  "destination_caller",
  "max_fee",
  "min_finality_threshold",
] as const;

const I128_MAX = (1n << 127n) - 1n;
const U32_MAX = 0xffff_ffff;

function requireOwner(owner: string): void {
  if (!isGAddress(owner)) throw new PeraError("invalid_owner", "owner must be a Stellar account id (G…)", { details: { owner } });
}

function requireBurnAmount(amount: bigint): void {
  if (amount < MIN_BRIDGE_STROOPS || amount % 10n !== 0n || amount > I128_MAX) {
    throw new PeraError("bridge_amount_not_normalised", "amount must be a multiple of 10 stroops and at least 10 (use normaliseBridgeAmount)", {
      details: { amount: amount.toString() },
    });
  }
}

const scU32 = (n: number): xdr.ScVal => nativeToScVal(n, { type: "u32" });
const scI128 = (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "i128" });
const scAddress = (id: string): xdr.ScVal => new Address(id).toScVal();
const scBytes = (b: Uint8Array): xdr.ScVal => xdr.ScVal.scvBytes(b);

/**
 * USDC SAC approve(from = owner, spender = TokenMessengerMinter, amount, expiration_ledger): the
 * allowance deposit_for_burn spends with transfer_from. Pass the normalised burn amount so no
 * allowance is left over, and a ledger close to now (see APPROVE_EXPIRATION_LEDGERS).
 */
export function approveCall(p: { owner: string; amount: bigint; expirationLedger: number }): ContractCallSpec {
  requireOwner(p.owner);
  requireBurnAmount(p.amount);
  if (!Number.isInteger(p.expirationLedger) || p.expirationLedger <= 0 || p.expirationLedger > U32_MAX) {
    throw new PeraError("invalid_expiration_ledger", "expirationLedger must be a positive u32", { details: { expirationLedger: p.expirationLedger } });
  }
  return {
    contract: USDC.sac,
    fn: "approve",
    args: [scAddress(p.owner), scAddress(CCTP.tokenMessengerMinter), scI128(p.amount), scU32(p.expirationLedger)],
  };
}

/**
 * TokenMessengerMinter deposit_for_burn to Base Sepolia (domain 6). The mint recipient is fixed in
 * the burn message Circle attests, so whoever relays the mint cannot redirect it.
 */
export function depositForBurnCall(p: {
  owner: string;
  amount: bigint;
  /** The owner's registered EVM address. */
  mintRecipient: string;
  /** Stroops, a multiple of 10 (computeMaxFee). */
  maxFee: bigint;
  /** bytes32; zero lets anyone submit the mint. */
  destinationCaller?: Hex;
  minFinalityThreshold?: number;
}): ContractCallSpec {
  requireOwner(p.owner);
  requireBurnAmount(p.amount);
  if (p.maxFee < 0n || p.maxFee % 10n !== 0n || p.maxFee >= p.amount) {
    throw new PeraError("invalid_max_fee", "maxFee must be a non-negative multiple of 10 stroops below the amount", {
      details: { maxFee: p.maxFee.toString(), amount: p.amount.toString() },
    });
  }
  const recipient = evmAddressToBytes32(p.mintRecipient);
  if (recipient.every((b) => b === 0)) throw new PeraError("invalid_evm_address", "mint recipient must not be the zero address");
  const caller = toBytes32Hex(p.destinationCaller ?? ZERO_BYTES32);
  const finality = p.minFinalityThreshold ?? STANDARD_FINALITY_THRESHOLD;
  if (finality !== STANDARD_FINALITY_THRESHOLD && finality !== FAST_FINALITY_THRESHOLD) {
    throw new PeraError("invalid_finality_threshold", "minFinalityThreshold must be 1000 or 2000", { details: { minFinalityThreshold: finality } });
  }
  return {
    contract: CCTP.tokenMessengerMinter,
    fn: "deposit_for_burn",
    args: [
      scAddress(p.owner),
      scI128(p.amount),
      scU32(CCTP.baseSepoliaDomain),
      scBytes(recipient),
      scAddress(USDC.sac),
      scBytes(hexToBytes(caller)),
      scI128(p.maxFee),
      scU32(finality),
    ],
  };
}

export interface BurnPlan {
  /** Stroops to approve and burn (a multiple of 10). */
  amount: bigint;
  /** Requested minus burned; stays with the owner. */
  dust: bigint;
  /** Stroops, a multiple of 10. */
  maxFee: bigint;
  minimumFeeBps: number;
  mintRecipient: EvmAddress;
  destinationDomain: number;
  minFinalityThreshold: number;
}

/** Turns a requested amount and Iris's fee into the exact numbers the card shows and the owner signs. */
export function planBurn(p: { amount: bigint; minimumFeeBps: number; mintRecipient: string }): BurnPlan {
  const amount = normaliseBridgeAmount(p.amount);
  const maxFee = computeMaxFee(amount, p.minimumFeeBps);
  if (maxFee >= amount) {
    throw new PeraError("bridge_fee_too_high", "the CCTP fee would consume the whole amount", {
      details: { amount: amount.toString(), maxFee: maxFee.toString(), minimumFeeBps: p.minimumFeeBps },
    });
  }
  evmAddressToBytes32(p.mintRecipient);
  return {
    amount,
    dust: p.amount - amount,
    maxFee,
    minimumFeeBps: p.minimumFeeBps,
    mintRecipient: p.mintRecipient.toLowerCase() as EvmAddress,
    destinationDomain: CCTP.baseSepoliaDomain,
    minFinalityThreshold: STANDARD_FINALITY_THRESHOLD,
  };
}

export interface DepositForBurn {
  caller: string;
  amount: bigint;
  destinationDomain: number;
  /** bytes32, lower-case hex. */
  mintRecipient: Hex;
  burnToken: string;
  destinationCaller: Hex;
  maxFee: bigint;
  minFinalityThreshold: number;
}

function jsonInt(v: unknown, name: string): bigint {
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  throw new PeraError("cctp_call_malformed", `deposit_for_burn ${name} is not an integer`, { details: { [name]: String(v) } });
}

function jsonString(v: unknown, name: string): string {
  if (typeof v === "string") return v;
  throw new PeraError("cctp_call_malformed", `deposit_for_burn ${name} is not a string`, { details: { [name]: String(v) } });
}

function jsonBytes32(v: unknown, name: string): Hex {
  try {
    return toBytes32Hex(jsonString(v, name));
  } catch (cause) {
    throw new PeraError("cctp_call_malformed", `deposit_for_burn ${name} is not 32 bytes`, { cause, details: { [name]: String(v) } });
  }
}

/**
 * Reads a TokenMessengerMinter deposit_for_burn out of decoded effects. Takes @pera/policy's
 * DecodedCall structurally (JSON-safe args: integers wider than 32 bits as strings, bytes as 0x-hex).
 * Null for any other call; throws if the burn's arguments are malformed.
 */
export function readDepositForBurn(call: { contract: string; fn: string; args: readonly unknown[] }): DepositForBurn | null {
  if (call.contract !== CCTP.tokenMessengerMinter || call.fn !== "deposit_for_burn") return null;
  if (call.args.length !== DEPOSIT_FOR_BURN_ARGS.length) {
    throw new PeraError("cctp_call_malformed", `deposit_for_burn takes ${DEPOSIT_FOR_BURN_ARGS.length} arguments, got ${call.args.length}`);
  }
  const [caller, amount, domain, recipient, token, destCaller, maxFee, finality] = call.args;
  return {
    caller: jsonString(caller, "caller"),
    amount: jsonInt(amount, "amount"),
    destinationDomain: Number(jsonInt(domain, "destination_domain")),
    mintRecipient: jsonBytes32(recipient, "mint_recipient"),
    burnToken: jsonString(token, "burn_token"),
    destinationCaller: jsonBytes32(destCaller, "destination_caller"),
    maxFee: jsonInt(maxFee, "max_fee"),
    minFinalityThreshold: Number(jsonInt(finality, "min_finality_threshold")),
  };
}
