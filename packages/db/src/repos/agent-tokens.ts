// Adapted from pera-wallet@09cf7f73:packages/db/src/repos.ts
// Ported part: agent tokens. Changed: scopes removed (the policy and the grant's token list decide what a
// token may do, plan 5.8); lookup and last_used_at update are separate calls; every id lookup is scoped by user.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PeraError } from "@pera/core";
import type { DbOrTx, Row } from "../client";
import { advisoryXactLock, inTransaction } from "../lock";
import { all, first, iso, isoOrNull, num, str, timeParam, timeParamOrNull } from "../rows";

export const AGENT_TOKEN_PREFIX = "pat_";
/** Active (not revoked, not expired) tokens one user may hold; createAgentToken refuses the next one. */
export const MAX_ACTIVE_AGENT_TOKENS = 50;
/** Revoked or expired tokens listAgentTokens returns by default, newest first. Active ones are never cut. */
export const LISTED_INACTIVE_AGENT_TOKENS = 50;
const MAX_LISTED_INACTIVE = 500;

/** SQL predicate of a usable token (not revoked, not expired) at the time in parameter `param` ("$2"). */
const activeWhere = (param: string): string => `revoked_at is null and (expires_at is null or expires_at > ${param})`;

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
 * is kept. The field is named `secret` so the logger's redaction covers it (at the top level and up to
 * two levels down). `expiresAt` null means no expiry. The user's active tokens are counted under a
 * per-user lock: at `maxActive` (default MAX_ACTIVE_AGENT_TOKENS; null skips the limit) it throws
 * PeraError("too_many_agent_tokens").
 */
export async function createAgentToken(
  db: DbOrTx,
  p: { userId: string; name: string; expiresAt?: Date | string | null; now?: Date; maxActive?: number | null },
): Promise<{ token: AgentToken; secret: string }> {
  const now = timeParam(p.now ?? new Date());
  const maxActive = p.maxActive === undefined ? MAX_ACTIVE_AGENT_TOKENS : p.maxActive;
  const secret = `${AGENT_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const row = await inTransaction(db, async (tx) => {
    await advisoryXactLock(tx, `agent-tokens:${p.userId}`);
    if (maxActive !== null) {
      const active = await countActiveAgentTokens(tx, p.userId, now);
      if (active >= maxActive) {
        throw new PeraError("too_many_agent_tokens", `At most ${maxActive} active agent tokens: revoke one you no longer use first.`, {
          details: { active, max: maxActive },
        });
      }
    }
    return first(
      tx,
      `insert into agent_tokens (id, user_id, name, token_hash, created_at, expires_at)
       values ($1, $2, $3, $4, $5, $6) returning *`,
      [randomUUID(), p.userId, p.name, hashAgentToken(secret), now, timeParamOrNull(p.expiresAt)],
      toToken,
    );
  });
  return { token: row!, secret };
}

const countActiveAgentTokens = async (db: DbOrTx, userId: string, now: string): Promise<number> =>
  (await first(db, `select count(*)::int as n from agent_tokens where user_id = $1 and ${activeWhere("$2")}`, [userId, now], (r) => num(r.n))) ?? 0;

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

/**
 * Newest first: every active token (not revoked, not expired at `now`), so none is ever out of the
 * owner's sight and reach, and the newest `inactiveLimit` revoked or expired ones (default
 * LISTED_INACTIVE_AGENT_TOKENS, at most 500; none with `activeOnly`).
 */
export async function listAgentTokens(
  db: DbOrTx,
  userId: string,
  opts: { activeOnly?: boolean; now?: Date; inactiveLimit?: number } = {},
): Promise<AgentToken[]> {
  const requested = opts.inactiveLimit;
  const inactiveLimit = opts.activeOnly
    ? 0
    : requested === undefined || !Number.isFinite(requested)
      ? LISTED_INACTIVE_AGENT_TOKENS
      : Math.max(0, Math.min(MAX_LISTED_INACTIVE, Math.trunc(requested)));
  return all(
    db,
    `select * from (
       select * from agent_tokens where user_id = $1 and ${activeWhere("$2")}
       union all
       (select * from agent_tokens where user_id = $1 and not (${activeWhere("$2")})
        order by created_at desc, id desc limit $3)
     ) t
     order by created_at desc, id desc`,
    [userId, timeParam(opts.now ?? new Date()), inactiveLimit],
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
