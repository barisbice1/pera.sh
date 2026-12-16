// Adapted from pera-wallet@09cf7f73:apps/api/src/routes/tokens.ts
// Ported part: mint (201, the token shown once), list and revoke, all scoped to the signed-in owner, with
// a 90-day default lifetime. Changed: no scopes; the answer carries the connection commands from connect.ts.

/**
 * Agent tokens (plan 5.8): the pat_ tokens assistants use on /mcp. The token itself is returned once,
 * by POST, and never stored (only its SHA-256). Lists never show the hash either: grant rules publish
 * it, but the dashboard has no use for it. GET lists every active token, so each one can be seen,
 * revoked and chosen for a grant, plus the newest revoked or expired ones; POST refuses a token past
 * MAX_ACTIVE_AGENT_TOKENS active ones (409 too_many_agent_tokens).
 */
import { PeraError } from "@pera/core";
import {
  createAgentToken,
  getAgentToken,
  LISTED_INACTIVE_AGENT_TOKENS,
  listAgentTokens,
  MAX_ACTIVE_AGENT_TOKENS,
  revokeAgentToken,
  type AgentToken,
} from "@pera/db";
import { connectionCommands, tryPrompt, type ConnectionCommands } from "../connect";
import { AgentTokenCreateBody, IdParams } from "../http/schemas";
import type { RegisterRoutes } from "../http/types";
import { clockDate } from "./route-helpers";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface AgentTokenView {
  id: string;
  name: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  /** revoked wins over expired. */
  status: "active" | "expired" | "revoked";
}

export interface CreatedAgentToken {
  id: string;
  name: string;
  /** The pat_ token. Shown once: pera keeps only its hash. */
  token: string;
  createdAt: string;
  expiresAt: string | null;
  commands: ConnectionCommands;
  /** null when the deployment has no demo resource. */
  tryPrompt: string | null;
}

/** The public fields of a token, picked one by one so the hash can never slip into a response. */
export function agentTokenView(t: AgentToken, now: Date): AgentTokenView {
  const status = t.revokedAt ? "revoked" : t.expiresAt && Date.parse(t.expiresAt) <= now.getTime() ? "expired" : "active";
  return { id: t.id, name: t.name, createdAt: t.createdAt, expiresAt: t.expiresAt, lastUsedAt: t.lastUsedAt, revokedAt: t.revokedAt, status };
}

export const registerAgentTokensRoutes: RegisterRoutes = (app, { ctx, auth }) => {
  app.get("/v1/agent-tokens", async (req): Promise<{ items: AgentTokenView[] }> => {
    const user = await auth.dashboard(req);
    const now = clockDate(ctx);
    const tokens = await listAgentTokens(ctx.db, user.userId, { now, inactiveLimit: LISTED_INACTIVE_AGENT_TOKENS });
    return { items: tokens.map((t) => agentTokenView(t, now)) };
  });

  app.post("/v1/agent-tokens", async (req, reply) => {
    const user = await auth.dashboard(req);
    const body = AgentTokenCreateBody.parse(req.body);
    const now = clockDate(ctx);
    const expiresAt = new Date(now.getTime() + body.expiresInDays * DAY_MS);
    const { token, secret } = await createAgentToken(ctx.db, { userId: user.userId, name: body.name, expiresAt, now, maxActive: MAX_ACTIVE_AGENT_TOKENS });
    const created: CreatedAgentToken = {
      id: token.id,
      name: token.name,
      token: secret,
      createdAt: token.createdAt,
      expiresAt: token.expiresAt,
      commands: connectionCommands({ publicApiUrl: ctx.env.PUBLIC_API_URL, token: secret }),
      tryPrompt: tryPrompt(ctx.env.DEMO_RESOURCE_URL),
    };
    // The token must not sit in a browser or proxy cache.
    return reply.status(201).header("cache-control", "no-store").send(created);
  });

  app.delete("/v1/agent-tokens/:id", async (req): Promise<AgentTokenView> => {
    const user = await auth.dashboard(req);
    const { id } = IdParams.parse(req.params);
    const now = clockDate(ctx);
    // Idempotent: revoking a revoked token answers its current state; another user's id is not found.
    const token = (await revokeAgentToken(ctx.db, { userId: user.userId, id, now })) ?? (await getAgentToken(ctx.db, user.userId, id));
    if (!token) throw new PeraError("token_not_found", "No such agent token.");
    return agentTokenView(token, now);
  });
};
