// Adapted from pera-wallet@09cf7f73:apps/api/src/auth.ts
// Passkey sessions, scopes, API_BEARER_TOKEN, /admin and ?token= are gone: /v1/* takes the owner's
// Privy identity token, /mcp takes a pat_ token, and each route calls the authenticator it needs.
import { isPeraError, PeraError } from "@pera/core";
import { AGENT_TOKEN_PREFIX, findAgentTokenBySecret, getWallet, hashAgentToken, touchAgentToken, upsertUser } from "@pera/db";
import { PRIVY_ERROR, type PrivyIdentity } from "@pera/privy";
import type { FastifyRequest } from "fastify";
import type { AppContext } from "../context";
import type { AgentCaller, OwnerWallet } from "../tools/types";
import type { Authenticators, DashboardUser } from "./types";

/** RFC 6750 header form; the scheme name is case-insensitive. */
const BEARER_RE = /^Bearer +(\S+) *$/i;

/**
 * The token of an `Authorization: Bearer <token>` header, or null. Tokens are only ever read here and
 * passed on: never logged, stored or echoed in an error.
 */
export function bearerToken(req: Pick<FastifyRequest, "headers">): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  return BEARER_RE.exec(header)?.[1] ?? null;
}

/** pat_ tokens belong to assistants (plan 5.8). */
export const isAgentToken = (token: string): boolean => token.startsWith(AGENT_TOKEN_PREFIX);

/** True when the request presents an agent token; /v1/* answers 403 to it everywhere (server.ts). */
export function presentsAgentToken(req: Pick<FastifyRequest, "headers">): boolean {
  const token = bearerToken(req);
  return token !== null && isAgentToken(token);
}

const unauthorized = (): PeraError =>
  new PeraError("unauthorized", "Sign in first: send the Privy identity token as `Authorization: Bearer <token>`.");

const patNotAllowed = (): PeraError =>
  new PeraError("pat_not_allowed", "Agent tokens (pat_) only work on /mcp; the dashboard API takes the owner's Privy identity token.");

const tokenInvalid = (): PeraError =>
  new PeraError("token_invalid", "Send a valid agent token as `Authorization: Bearer pat_…`; this one is missing, unknown, revoked or expired.");

/**
 * /v1/*: the owner's Privy identity token (plan 5.1). Only verifyIdentityToken is ever called with it:
 * an access token would let a server trade it for the owner's signing key, so pera never accepts one
 * (G6). Privy outages stay privy_unavailable (503): the token may be fine, so the dashboard must not
 * treat them as a sign-out.
 */
async function authenticateDashboard(ctx: AppContext, req: FastifyRequest): Promise<DashboardUser> {
  const token = bearerToken(req);
  if (token === null) throw unauthorized();
  if (isAgentToken(token)) throw patNotAllowed();
  let identity: PrivyIdentity;
  try {
    identity = await ctx.privy.verifyIdentityToken(token);
  } catch (e) {
    if (isPeraError(e) && e.code === PRIVY_ERROR.invalidIdentityToken) {
      // Only the reason ("expired", "invalid", …) travels on; never the token or Privy's raw error.
      const reason = typeof e.details?.reason === "string" ? e.details.reason : undefined;
      throw new PeraError("invalid_identity_token", "The Privy identity token is invalid or expired: refresh it and retry.", reason ? { details: { reason } } : {});
    }
    throw e;
  }
  const now = new Date(ctx.clock.now());
  const { user } = await upsertUser(ctx.db, { privyUserId: identity.userId, now });
  const wallet = await getWallet(ctx.db, user.id);
  return {
    userId: user.id,
    privyUserId: user.privyUserId,
    wallet: wallet ? { address: wallet.address, privyWalletId: wallet.privyWalletId } : null,
  };
}

/**
 * /mcp: a pat_ token only (plan 5.8). The lookup is by SHA-256, and findAgentTokenBySecret already
 * refuses revoked and expired tokens at the API clock's time; last_used_at records the use.
 */
async function authenticateAgent(ctx: AppContext, req: FastifyRequest): Promise<AgentCaller> {
  const token = bearerToken(req);
  if (token === null || !isAgentToken(token)) throw tokenInvalid();
  const now = new Date(ctx.clock.now());
  const found = await findAgentTokenBySecret(ctx.db, token, now);
  if (!found) throw tokenInvalid();
  await touchAgentToken(ctx.db, { userId: found.userId, id: found.id, now });
  return { userId: found.userId, tokenId: found.id, tokenHash: hashAgentToken(token), tokenName: found.name, client: null };
}

/** One authentication per request, however many times a route asks (a failure is remembered too). */
function oncePerRequest<T>(fn: (req: FastifyRequest) => Promise<T>): (req: FastifyRequest) => Promise<T> {
  const seen = new WeakMap<FastifyRequest, Promise<T>>();
  return (req) => {
    let pending = seen.get(req);
    if (!pending) {
      pending = fn(req);
      seen.set(req, pending);
    }
    return pending;
  };
}

/** Dashboard (Privy identity token) and agent (pat_) authentication, plan 5.1 / 5.8. */
export function createAuthenticators(ctx: AppContext): Authenticators {
  return {
    dashboard: oncePerRequest((req) => authenticateDashboard(ctx, req)),
    agent: oncePerRequest((req) => authenticateAgent(ctx, req)),
  };
}

/** The signed-in owner's Stellar wallet; PeraError("wallet_missing") (409) before POST /v1/me/bootstrap. */
export function requireWallet(user: DashboardUser): OwnerWallet {
  if (!user.wallet) {
    throw new PeraError("wallet_missing", "No Stellar wallet yet: create it in the dashboard, then call POST /v1/me/bootstrap.");
  }
  return { userId: user.userId, address: user.wallet.address, privyWalletId: user.wallet.privyWalletId };
}
