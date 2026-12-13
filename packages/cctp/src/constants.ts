import { CCTP } from "@pera/core/constants";
import type { Hex } from "viem";

/** MessageTransmitterV2 message format version (header bytes 0-4). */
export const CCTP_MESSAGE_VERSION = 1;
/** TokenMessengerV2 burn message body version (body bytes 0-4). */
export const BURN_MESSAGE_VERSION = 1;

/**
 * Base Sepolia TokenMessengerV2, the header recipient of every burn message to domain 6. Circle lists
 * the same V2 address on every EVM testnet; @pera/core has no constant for it yet.
 */
export const BASE_SEPOLIA_TOKEN_MESSENGER_V2: Hex = "0x8fe6b999dc680ccfdd5bf7eb0974218be2542daa";

/** destination_caller pera always uses: anyone (the relayer, or the owner if pera is down) may mint. */
export const ZERO_BYTES32: Hex = `0x${"00".repeat(32)}`;

/** Finality thresholds Iris prices: 1000 = fast (confirmed), 2000 = standard (finalized). */
export const FAST_FINALITY_THRESHOLD = 1000;
export const STANDARD_FINALITY_THRESHOLD = CCTP.minFinalityThreshold;

/**
 * Lifetime of the bridge's USDC approve, in ledgers (~10 min). The policy allows an auto-signed
 * approve only if expiration_ledger ≤ latest ledger + 120 (plan 5.2 rule 4), so no allowance outlives it.
 */
export const APPROVE_EXPIRATION_LEDGERS = 120;
