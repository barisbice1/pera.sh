/** Fixed bounds of the policy (plan 5.2 rule 1 and rule 4). Not owner-configurable. */

/** x402 offers with a longer maxTimeoutSeconds are unsupported (rule 1). */
export const X402_MAX_TIMEOUT_SECONDS = 300;

/** Auto: a transaction's maxTime is at most this far ahead (and before the grant expires). */
export const AUTO_MAX_TX_SECONDS = 300;
/** Auto: auth entries and SAC allowances expire within this many ledgers (~10 minutes). */
export const AUTO_MAX_AUTH_LEDGERS = 120;
/** Auto: a Soroban transaction's declared fee is at most this multiple of the simulated fee. */
export const AUTO_SOROBAN_FEE_FACTOR = 2n;
/** Auto: a classic transaction's declared fee is at most ops × base fee × this factor. */
export const AUTO_CLASSIC_FEE_FACTOR = 10n;
/** Auto: swaps with more slippage always ask. */
export const AUTO_MAX_SLIPPAGE_BPS = 500;
