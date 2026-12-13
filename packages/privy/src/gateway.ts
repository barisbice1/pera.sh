import { PrivyClient, generateAuthorizationSignature, type KeyQuorum, type PrivyWalletsService, type Wallet } from "@privy-io/node";
import { Keypair } from "@stellar/stellar-sdk";
import { PeraError, childLogger } from "@pera/core";
import { PRIVY_ERROR, classifyPrivyError, privyError, type PrivyErrorDetails, type PrivyOperation } from "./errors";
import { createIdentityVerifier } from "./identity";
import { STELLAR_CHAIN_TYPE, type PrivyGateway, type PrivyWallet, type RawSignRequest, type RawSignResult } from "./types";
import { parseSignatureHex, requireId, validateRawSignRequest } from "./validate";

const log = childLogger("privy");

export const DEFAULT_PRIVY_API_URL = "https://api.privy.io";
/** Pages walked by listWallets before giving up; a user has a handful of wallets, not thousands. */
const MAX_LISTED_WALLETS = 500;

export interface PrivyGatewayConfig {
  appId: string;
  appSecret: string;
  /** pera's P-256 authorization key: base64 PKCS#8, optionally "wallet-auth:"-prefixed or PEM-armoured. */
  authorizationKey: string;
  /** Key quorum id (threshold 1) holding the matching public key. */
  signerId: string;
  /** Optional SPKI key to verify identity tokens offline. */
  jwtVerificationKey?: string | undefined;
  apiUrl?: string | undefined;
}

type RawSignInput = PrivyWalletsService.RawSignInput;
type RawSignOutput = Awaited<ReturnType<PrivyWalletsService["rawSign"]>>;
type WalletListQuery = NonNullable<Parameters<PrivyWalletsService["list"]>[0]>;
type ChainType = NonNullable<WalletListQuery["chain_type"]>;

/** The slice of PrivyClient the gateway uses; tests pass a stub. */
export interface PrivyClientLike {
  wallets(): {
    list(query: WalletListQuery): AsyncIterable<Wallet>;
    get(walletId: string): PromiseLike<Wallet>;
    rawSign(walletId: string, input: RawSignInput): Promise<RawSignOutput>;
  };
  keyQuorums(): {
    get(keyQuorumId: string): PromiseLike<KeyQuorum>;
  };
}

export interface PrivyGatewayOptions {
  /** Replaces the PrivyClient built from config (tests). */
  client?: PrivyClientLike;
  /** fetch for the PrivyClient and the JWKS (tests). */
  fetch?: typeof fetch;
  now?: () => number;
  /**
   * Re-read the wallet and require pera's signer before every raw_sign (default true, plan 5.6).
   * Only the Day-1 gate and the live suite turn it off, to watch Privy's own enforcement.
   */
  preflightSignerCheck?: boolean;
  /** Per-request timeout; the default leaves room for one retry inside the 30 s request expiry. */
  timeoutMs?: number;
  maxRetries?: number;
}

/**
 * The only place pera's authorization key is used. The key lives in this closure: it is not a property
 * of the returned object, so it cannot be serialised or logged by accident.
 */
export function createPrivyGateway(config: PrivyGatewayConfig, options: PrivyGatewayOptions = {}): PrivyGateway {
  const appId = requireSetting(config.appId, "PRIVY_APP_ID");
  const appSecret = requireSetting(config.appSecret, "PRIVY_APP_SECRET");
  const signerId = requireSetting(config.signerId, "PRIVY_SIGNER_ID");
  const authorizationKey = normalizeAuthorizationKey(config.authorizationKey);
  const apiUrl = (config.apiUrl ?? DEFAULT_PRIVY_API_URL).replace(/\/+$/, "");
  const now = options.now ?? Date.now;
  const preflight = options.preflightSignerCheck ?? true;

  const client: PrivyClientLike =
    options.client ??
    new PrivyClient({
      appId,
      appSecret,
      apiUrl,
      timeout: options.timeoutMs ?? 10_000,
      maxRetries: options.maxRetries ?? 2,
      // SDK debug logs print request headers, including the authorization signature.
      logLevel: "off",
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  const verifyIdentity = createIdentityVerifier({ appId, apiUrl, jwtVerificationKey: config.jwtVerificationKey, fetch: options.fetch, now });

  let rawSignCount = 0;

  async function call<T>(op: PrivyOperation, fn: () => PromiseLike<T>, extra: Partial<PrivyErrorDetails> = {}): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      const err = classifyPrivyError(e, op, extra);
      log.warn({ op, code: err.code, details: err.details }, "privy call failed");
      throw err;
    }
  }

  // The owner key quorum of a user-owned wallet should hold exactly that user; anything else is no
  // confirmed user owner. 403/404 mean we may not read the quorum, which is not an outage.
  async function ownerUserIdOf(ownerId: string | null | undefined, seen: Map<string, Promise<string | undefined>>): Promise<string | undefined> {
    if (!ownerId) return undefined;
    let pending = seen.get(ownerId);
    if (!pending) {
      pending = (async () => {
        let kq: KeyQuorum;
        try {
          kq = await client.keyQuorums().get(ownerId);
        } catch (e) {
          const err = classifyPrivyError(e, "key_quorums.get", { reason: "owner_lookup" });
          const status = err.details?.status;
          if (status === 403 || status === 404) {
            log.debug({ op: "key_quorums.get", status }, "owner key quorum not readable; owner left unconfirmed");
            return undefined;
          }
          log.warn({ op: "key_quorums.get", code: err.code, details: err.details }, "privy call failed");
          throw err;
        }
        const users = kq.user_ids ?? [];
        const onlyOneUser = users.length === 1 && (kq.authorization_keys ?? []).length === 0 && (kq.key_quorum_ids ?? []).length === 0;
        return onlyOneUser ? users[0] : undefined;
      })();
      seen.set(ownerId, pending);
    }
    return pending;
  }

  const getRawWallet = (walletId: string) => call("wallets.get", () => client.wallets().get(walletId), { walletId });

  return {
    signerId,

    get rawSignCount() {
      return rawSignCount;
    },

    verifyIdentityToken: (token) => verifyIdentity(token),

    async listWallets(userId, opts = {}) {
      const user = requireId(userId, "userId");
      const query: WalletListQuery = { user_id: user, ...(opts.chainType ? { chain_type: opts.chainType as ChainType } : {}) };
      const wallets = await call("wallets.list", async () => {
        const out: Wallet[] = [];
        for await (const w of client.wallets().list(query)) {
          out.push(w);
          if (out.length >= MAX_LISTED_WALLETS) break;
        }
        return out;
      });
      const seen = new Map<string, Promise<string | undefined>>();
      return Promise.all(wallets.map(async (w) => toPrivyWallet(w, await ownerUserIdOf(w.owner_id, seen))));
    },

    async getWallet(walletId) {
      const id = requireId(walletId, "walletId");
      const wallet = await getRawWallet(id);
      return toPrivyWallet(wallet, await ownerUserIdOf(wallet.owner_id, new Map()));
    },

    async hasSigner(walletId, signer) {
      const id = requireId(walletId, "walletId");
      const wanted = requireId(signer, "signerId");
      const wallet = await getRawWallet(id);
      return (wallet.additional_signers ?? []).some((s) => s.signer_id === wanted);
    },

    async rawSign(walletId: string, req: RawSignRequest): Promise<RawSignResult> {
      const id = requireId(walletId, "walletId");
      const { hashHex, idempotencyKey, requestExpiryMs } = validateRawSignRequest(req, now());
      let address: string | undefined;
      if (preflight) {
        const wallet = await getRawWallet(id);
        if (wallet.chain_type !== STELLAR_CHAIN_TYPE) {
          throw privyError(PRIVY_ERROR.invalidRequest, "pera only signs with Stellar wallets", { op: "wallets.raw_sign", walletId: id, reason: "not_stellar" });
        }
        // Without an owner Privy needs no authorization at all, so "the owner added pera" means nothing.
        if (!wallet.owner_id) {
          throw privyError(PRIVY_ERROR.invalidRequest, "pera only signs with user-owned wallets", { op: "wallets.raw_sign", walletId: id, reason: "no_owner" });
        }
        if (!(wallet.additional_signers ?? []).some((s) => s.signer_id === signerId)) {
          throw privyError(PRIVY_ERROR.signerMissing, "pera's signer is not on this wallet", { op: "wallets.raw_sign", walletId: id, reason: "signer_not_listed" });
        }
        address = wallet.address;
      }

      rawSignCount += 1;
      const res = await call(
        "wallets.raw_sign",
        () =>
          client.wallets().rawSign(id, {
            params: { hash: `0x${hashHex}` },
            authorization_context: { authorization_private_keys: [authorizationKey] },
            idempotency_key: idempotencyKey,
            request_expiry: requestExpiryMs,
          }),
        { walletId: id },
      );

      const signatureHex = res.encoding === "hex" ? parseSignatureHex(res.signature) : null;
      if (!signatureHex) {
        throw privyError(PRIVY_ERROR.unexpectedResponse, "Privy raw_sign did not return a 64-byte hex signature", { op: "wallets.raw_sign", walletId: id });
      }
      if (address !== undefined && !signatureVerifies(address, hashHex, signatureHex)) {
        throw privyError(PRIVY_ERROR.unexpectedResponse, "Privy raw_sign signature does not verify against the wallet address", {
          op: "wallets.raw_sign",
          walletId: id,
          reason: "bad_signature",
        });
      }
      return { signatureHex };
    },
  };
}

export function toPrivyWallet(w: Wallet, ownerUserId?: string): PrivyWallet {
  return {
    id: w.id,
    address: w.address,
    chainType: w.chain_type,
    ...(ownerUserId ? { ownerUserId } : {}),
    additionalSigners: (w.additional_signers ?? []).map((s) => ({ signerId: s.signer_id, overridePolicyIds: [...(s.override_policy_ids ?? [])] })),
  };
}

function signatureVerifies(address: string, hashHex: string, signatureHex: string): boolean {
  try {
    return Keypair.fromPublicKey(address).verify(Buffer.from(hashHex, "hex"), Buffer.from(signatureHex, "hex"));
  } catch {
    return false;
  }
}

function requireSetting(value: string | undefined, variable: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new PeraError("invalid_env", `${variable} is required`, { details: { variable } });
  }
  return value.trim();
}

/**
 * Canonical base64 PKCS#8 for the SDK, checked once at start-up by signing a dummy payload so a bad
 * key fails the boot instead of the first auto call. Errors never echo the key.
 */
export function normalizeAuthorizationKey(raw: string): string {
  const variable = "PRIVY_AUTHORIZATION_KEY";
  const key = requireSetting(raw, variable)
    .replace(/\\n/g, "")
    .replace(/-----(BEGIN|END) [A-Z ]+-----/g, "")
    .replace(/^(wallet-auth:|wallet-api:)/, "")
    .replace(/\s+/g, "");
  try {
    generateAuthorizationSignature({ authorizationPrivateKey: key, input: new Uint8Array([0]) });
  } catch (e) {
    const reason = e instanceof Error ? e.message.replace(/^Invalid wallet authorization private key:\s*/, "") : "invalid";
    throw new PeraError("invalid_env", `${variable} is not a base64 PKCS#8 P-256 private key`, { details: { variable, reason } });
  }
  return key;
}
