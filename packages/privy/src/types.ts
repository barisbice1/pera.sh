/** Privy chain type of the wallets pera works with (D1.4: pera opens no wallet on another chain). */
export const STELLAR_CHAIN_TYPE = "stellar";

/**
 * One linked account from a verified identity token. Only wallet-type accounts carry an address,
 * chain type and Privy wallet id (embedded wallets only); other accounts expose their type alone,
 * so emails and social handles never travel further than this package.
 */
export interface PrivyLinkedAccount {
  type: string;
  address?: string;
  chainType?: string;
  walletId?: string;
}

export interface PrivyIdentity {
  /** Privy user id (`did:privy:…`), the `sub` of the identity token. */
  userId: string;
  linkedAccounts: PrivyLinkedAccount[];
}

export interface PrivySigner {
  /** Key quorum id. pera's is PRIVY_SIGNER_ID. */
  signerId: string;
  overridePolicyIds: string[];
}

export interface PrivyWallet {
  id: string;
  /** Exactly as Privy returns it (G… for Stellar). */
  address: string;
  chainType: string;
  /**
   * Set only when the wallet's owner key quorum resolves to exactly one Privy user and nothing else.
   * The identity token's embedded-wallet linked account is the primary ownership proof.
   */
  ownerUserId?: string;
  additionalSigners: PrivySigner[];
}

export interface RawSignRequest {
  /** 32-byte hash as 64 hex characters (an optional 0x prefix is accepted). Built by pera, never taken from outside. */
  hashHex: string;
  /** Use idempotencyKeyFor(operationId, hashHex): one key per signature. */
  idempotencyKey: string;
  /** Absolute deadline in Unix milliseconds; use requestExpiry(). */
  requestExpiryMs: number;
}

export interface RawSignResult {
  /** 64-byte ed25519 signature as 128 lower-case hex characters, without 0x. */
  signatureHex: string;
}

/**
 * Everything pera asks of Privy. The real implementation (createPrivyGateway) is the only code that
 * holds pera's authorization key; FakePrivyGateway (`@pera/privy/testing`) mirrors its behaviour offline.
 *
 * Errors are PeraError with one of: signer_missing (pera's key is not, or no longer, authorised on the
 * wallet), invalid_identity_token, privy_invalid_request, privy_unavailable, privy_unexpected_response.
 */
export interface PrivyGateway {
  /** pera's key quorum id, the signer the owner adds (PRIVY_SIGNER_ID). */
  readonly signerId: string;
  /** raw_sign requests sent with pera's authorization key so far (plan §7: the ask path must leave it at 0). */
  readonly rawSignCount: number;
  verifyIdentityToken(token: string): Promise<PrivyIdentity>;
  /** All of the user's wallets; pass chainType to filter (no filter is how /v1/me spots other-chain wallets). */
  listWallets(userId: string, opts?: { chainType?: string }): Promise<PrivyWallet[]>;
  getWallet(walletId: string): Promise<PrivyWallet>;
  /** Fresh read of the wallet's additional signers (wallets().get); never cached. */
  hasSigner(walletId: string, signerId: string): Promise<boolean>;
  /**
   * Server signature with pera's authorization key. By default it first re-reads the wallet and throws
   * signer_missing without contacting raw_sign when pera's signer is absent (plan 5.6).
   */
  rawSign(walletId: string, req: RawSignRequest): Promise<RawSignResult>;
}
