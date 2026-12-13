import { InvalidAuthTokenError, verifyIdentityToken as verifyPrivyIdentityToken, type LinkedAccount, type User } from "@privy-io/node";
import { PeraError, childLogger, isPeraError } from "@pera/core";
import { PRIVY_ERROR, privyError } from "./errors";
import type { PrivyIdentity, PrivyLinkedAccount } from "./types";

const log = childLogger("privy.identity");

const ECDSA_P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
/** Identity tokens carry linked accounts, so they are larger than access tokens; anything beyond this is not one. */
export const MAX_IDENTITY_TOKEN_LENGTH = 32_768;

export interface IdentityVerifierOptions {
  appId: string;
  /** Privy API origin; JWKS lives at {apiUrl}/v1/apps/{appId}/jwks.json (same URL the SDK uses). */
  apiUrl: string;
  /** SPKI public key (PEM or bare base64) from the Privy dashboard: verify offline, no JWKS fetch. */
  jwtVerificationKey?: string | undefined;
  fetch?: typeof fetch | undefined;
  now?: (() => number) | undefined;
  /** JWKS cache lifetime (SDK default: 60 min). */
  cacheMs?: number;
  /** Minimum gap between JWKS fetches after an unknown kid or a failed fetch. */
  cooldownMs?: number;
  timeoutMs?: number;
}

export type IdentityVerifier = (token: string) => Promise<PrivyIdentity>;

interface KeySource {
  resolve(header: { kid?: string }): Promise<CryptoKey>;
}

const invalidToken = (reason: string, cause?: unknown): PeraError =>
  privyError(PRIVY_ERROR.invalidIdentityToken, "Privy identity token is invalid or expired", { op: "identity.verify", reason }, cause);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Verifies Privy identity tokens (plan 5.1, G6: the dashboard sends the identity token, never the access token).
 *
 * Claims and payload parsing are the SDK's own verifyIdentityToken (ES256, iss privy.io, aud = app id, exp).
 * The key comes from our resolver instead of the SDK's built-in JWKS because the SDK turns every key
 * failure, including a JWKS outage, into "Failed to verify authentication token": with our resolver an
 * outage surfaces as privy_unavailable (503) and only bad tokens as invalid_identity_token (401).
 */
export function createIdentityVerifier(opts: IdentityVerifierOptions): IdentityVerifier {
  const now = opts.now ?? Date.now;
  const keys: KeySource =
    opts.jwtVerificationKey !== undefined
      ? staticKeySource(parseSpkiPublicKey(opts.jwtVerificationKey))
      : jwksKeySource({
          url: `${opts.apiUrl.replace(/\/+$/, "")}/v1/apps/${encodeURIComponent(opts.appId)}/jwks.json`,
          fetchImpl: opts.fetch ?? fetch,
          now,
          cacheMs: opts.cacheMs ?? 60 * 60_000,
          cooldownMs: opts.cooldownMs ?? 30_000,
          timeoutMs: opts.timeoutMs ?? 5_000,
        });

  return async function verifyIdentityToken(token: string): Promise<PrivyIdentity> {
    if (typeof token !== "string" || token.length === 0 || token.length > MAX_IDENTITY_TOKEN_LENGTH) throw invalidToken("malformed");
    // Per call, so concurrent verifications cannot see each other's key failures.
    let keyError: unknown;
    const key = async (header: { kid?: string }): Promise<CryptoKey> => {
      try {
        return await keys.resolve(header);
      } catch (e) {
        keyError = e;
        throw e;
      }
    };
    let user: User;
    try {
      user = await verifyPrivyIdentityToken({ identity_token: token, app_id: opts.appId, verification_key: key });
    } catch (cause) {
      // Our resolver's own verdict (JWKS outage, bad configured key, unknown kid) beats the SDK's catch-all.
      if (isPeraError(keyError)) throw keyError;
      const expired = cause instanceof InvalidAuthTokenError && /expired/i.test(cause.message);
      throw invalidToken(expired ? "expired" : "invalid", cause);
    }
    return toPrivyIdentity(user);
  };
}

export function toPrivyIdentity(user: User): PrivyIdentity {
  if (typeof user.id !== "string" || user.id.length === 0) throw invalidToken("missing_subject");
  const accounts: LinkedAccount[] = Array.isArray(user.linked_accounts) ? user.linked_accounts : [];
  return { userId: user.id, linkedAccounts: accounts.map(toLinkedAccount) };
}

function toLinkedAccount(account: LinkedAccount): PrivyLinkedAccount {
  const a = account as unknown as Record<string, unknown>;
  const type = typeof a.type === "string" ? a.type : "unknown";
  if (type !== "wallet" && type !== "smart_wallet") return { type };
  return {
    type,
    ...(typeof a.address === "string" ? { address: a.address } : {}),
    ...(typeof a.chain_type === "string" ? { chainType: a.chain_type } : {}),
    // Only Privy embedded wallets have a server wallet id; external wallets never do.
    ...(type === "wallet" && typeof a.id === "string" && a.id.length > 0 ? { walletId: a.id } : {}),
  };
}

/** PEM (also with literal "\n" escapes, as env files often hold it) or bare base64 SPKI → DER bytes. */
export function parseSpkiPublicKey(text: string): Uint8Array<ArrayBuffer> {
  const normalized = text.replace(/\\n/g, "\n").trim();
  const body = normalized.replace(/-----(BEGIN|END) [A-Z ]+-----/g, "").replace(/\s+/g, "");
  const der = /^[A-Za-z0-9+/]+={0,2}$/.test(body) ? Buffer.from(body, "base64") : Buffer.alloc(0);
  // DER SEQUENCE, and at least as long as a compressed P-256 SPKI.
  if (der.length < 59 || der[0] !== 0x30) {
    throw new PeraError("invalid_env", "PRIVY_JWT_VERIFICATION_KEY is not an SPKI public key (PEM or base64)", {
      details: { variable: "PRIVY_JWT_VERIFICATION_KEY" },
    });
  }
  return new Uint8Array(der);
}

function staticKeySource(der: Uint8Array<ArrayBuffer>): KeySource {
  let key: Promise<CryptoKey> | undefined;
  return {
    resolve() {
      key ??= crypto.subtle.importKey("spki", der, ECDSA_P256, false, ["verify"]).catch((cause: unknown) => {
        key = undefined;
        throw new PeraError("invalid_env", "PRIVY_JWT_VERIFICATION_KEY is not a P-256 public key", {
          cause,
          details: { variable: "PRIVY_JWT_VERIFICATION_KEY" },
        });
      });
      return key;
    },
  };
}

interface Jwks {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
}

interface JwksOptions {
  url: string;
  fetchImpl: typeof fetch;
  now: () => number;
  cacheMs: number;
  cooldownMs: number;
  timeoutMs: number;
}

const pickKey = (keys: Map<string, CryptoKey>, kid: string | undefined): CryptoKey | undefined =>
  kid !== undefined ? keys.get(kid) : keys.size === 1 ? keys.values().next().value : undefined;

function jwksKeySource(o: JwksOptions): KeySource {
  let cache: Jwks | undefined;
  let inflight: Promise<Jwks> | undefined;
  let lastFailureAt = Number.NEGATIVE_INFINITY;

  const refresh = (): Promise<Jwks> => {
    inflight ??= fetchJwks(o)
      .then((jwks) => {
        cache = jwks;
        return jwks;
      })
      .catch((e: unknown) => {
        lastFailureAt = o.now();
        throw e;
      })
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  };

  return {
    async resolve({ kid }) {
      const now = o.now();
      const cached = cache ? pickKey(cache.keys, kid) : undefined;
      if (cache && cached && now - cache.fetchedAt < o.cacheMs) return cached;
      // An unknown kid right after a fetch is a bad token, not a rotation: do not let garbage tokens hammer Privy.
      if (cache && !cached && now - cache.fetchedAt < o.cooldownMs) throw invalidToken("unknown_key");
      if (now - lastFailureAt < o.cooldownMs) {
        if (cached) return cached;
        throw privyError(PRIVY_ERROR.unavailable, "Privy JWKS unavailable", { op: "identity.jwks", reason: "cooldown" });
      }
      try {
        const key = pickKey((await refresh()).keys, kid);
        if (!key) throw invalidToken("unknown_key");
        return key;
      } catch (e) {
        if (cached && isPeraError(e) && e.code === PRIVY_ERROR.unavailable) {
          log.warn({ code: e.code, details: e.details }, "privy jwks refresh failed; using cached keys");
          return cached;
        }
        throw e;
      }
    },
  };
}

async function fetchJwks(o: JwksOptions): Promise<Jwks> {
  let res: Response;
  try {
    res = await o.fetchImpl(o.url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(o.timeoutMs) });
  } catch (cause) {
    throw privyError(PRIVY_ERROR.unavailable, "Privy JWKS could not be fetched", { op: "identity.jwks", reason: "network" }, cause);
  }
  if (!res.ok) {
    const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
    throw privyError(retryable ? PRIVY_ERROR.unavailable : PRIVY_ERROR.invalidRequest, `Privy JWKS answered ${res.status}`, {
      op: "identity.jwks",
      status: res.status,
    });
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch (cause) {
    throw privyError(PRIVY_ERROR.unavailable, "Privy JWKS is not JSON", { op: "identity.jwks", reason: "invalid_json" }, cause);
  }
  const keys = new Map<string, CryptoKey>();
  for (const jwk of isRecord(body) && Array.isArray(body.keys) ? body.keys : []) {
    if (!isRecord(jwk) || jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string") continue;
    if ((jwk.use !== undefined && jwk.use !== "sig") || (jwk.alg !== undefined && jwk.alg !== "ES256")) continue;
    try {
      const key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }, ECDSA_P256, false, ["verify"]);
      keys.set(typeof jwk.kid === "string" ? jwk.kid : "", key);
    } catch {
      // A key WebCrypto cannot import cannot verify anything either; skip it.
    }
  }
  if (keys.size === 0) throw privyError(PRIVY_ERROR.unavailable, "Privy JWKS has no usable ES256 key", { op: "identity.jwks", reason: "no_keys" });
  return { keys, fetchedAt: o.now() };
}
