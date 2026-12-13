// Adapted from pera-wallet@09cf7f73:packages/db/src/repos.ts
// Ported part: agent tokens. Changed: scopes removed (the policy and the grant's token list decide what a
// token may do, plan 5.8); lookup and last_used_at update are separate calls; every id lookup is scoped by user.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DbOrTx, Row } from "../client";
import { all, first, iso, isoOrNull, pageSize, str, timeParam, timeParamOrNull } from "../rows";

export const AGENT_TOKEN_PREFIX = "pat_";

/** A token's public record. `tokenHash` is not secret: grant rules list it publicly (agentTokenHashes). */
export interface AgentToken {
  id: string;
  userId: string;
  name: string;
  /** sha256 hex of the full `pat_…` string. */
  tokenHash: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

const toToken = (r: Row): AgentToken => ({
  id: str(r.id),
  userId: str(r.user_id),
  name: str(r.name),
  tokenHash: str(r.token_hash),
  createdAt: iso(r.created_at),
  expiresAt: isoOrNull(r.expires_at),
  lastUsedAt: isoOrNull(r.last_used_at),
  revokedAt: isoOrNull(r.revoked_at),
});

/** sha256 hex of a presented token; this is what the database and grant rules store. */
export function hashAgentToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Mints `pat_` + 32 random bytes (base64url). The secret is returned once and never stored; only its hash
 * is kept. The field is named `secret` so the logger's `*.secret` redaction covers it. `expiresAt` null
 * means no expiry.
 */
export async function createAgentToken(
  db: DbOrTx,
  p: { userId: string; name: string; expiresAt?: Date | string | null; now?: Date },
): Promise<{ token: AgentToken; secret: string }> {
  const secret = `${AGENT_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const row = await first(
    db,
    `insert into agent_tokens (id, user_id, name, token_hash, created_at, expires_at)
     values ($1, $2, $3, $4, $5, $6) returning *`,
    [randomUUID(), p.userId, p.name, hashAgentToken(secret), timeParam(p.now ?? new Date()), timeParamOrNull(p.expiresAt)],
    toToken,
  );
  return { token: row!, secret };
}

/** Resolves a presented `pat_…` token; null when unknown, revoked or expired. Call touchAgentToken after use. */
export async function findAgentTokenBySecret(db: DbOrTx, presented: string, now: Date = new Date()): Promise<AgentToken | null> {
  if (!presented.startsWith(AGENT_TOKEN_PREFIX)) return null;
  return first(
    db,
    `select * from agent_tokens
     where token_hash = $1 and revoked_at is null and (expires_at is null or expires_at > $2)`,
    [hashAgentToken(presented), timeParam(now)],
    toToken,
  );
}

export const getAgentToken = async (db: DbOrTx, userId: string, id: string): Promise<AgentToken | null> =>
  first(db, "select * from agent_tokens where id = $1 and user_id = $2", [id, userId], toToken);

/** Newest first; revoked tokens included unless `activeOnly` (then expired ones are dropped too). */
export async function listAgentTokens(
  db: DbOrTx,
  userId: string,
  opts: { activeOnly?: boolean; now?: Date; limit?: number } = {},
): Promise<AgentToken[]> {
  return all(
    db,
    `select * from agent_tokens
     where user_id = $1 and (not $2::boolean or (revoked_at is null and (expires_at is null or expires_at > $3)))
     order by created_at desc, id desc limit $4`,
    [userId, opts.activeOnly ?? false, timeParam(opts.now ?? new Date()), pageSize(opts.limit, 100, 500)],
    toToken,
  );
}

/** The user's tokens among `ids` (e.g. the assistants a new grant covers); other users' ids are ignored. */
export const listAgentTokensByIds = async (db: DbOrTx, userId: string, ids: readonly string[]): Promise<AgentToken[]> =>
  all(db, "select * from agent_tokens where user_id = $1 and id = any($2::text[]) order by created_at, id", [userId, [...ids]], toToken);

/** Null when the token is not this user's or was already revoked. */
export const revokeAgentToken = async (db: DbOrTx, p: { userId: string; id: string; now?: Date }): Promise<AgentToken | null> =>
  first(
    db,
    "update agent_tokens set revoked_at = $3 where id = $1 and user_id = $2 and revoked_at is null returning *",
    [p.id, p.userId, timeParam(p.now ?? new Date())],
    toToken,
  );

/** Records use of the token (last_used_at). */
export async function touchAgentToken(db: DbOrTx, p: { userId: string; id: string; now?: Date }): Promise<void> {
  await db.query("update agent_tokens set last_used_at = $3 where id = $1 and user_id = $2", [p.id, p.userId, timeParam(p.now ?? new Date())]);
}
