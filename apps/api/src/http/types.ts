import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../context";
import type { Services } from "../services/types";
import type { AgentCaller } from "../tools/types";

/** The signed-in owner on /v1/* (Privy identity token, plan 5.1; G6). */
export interface DashboardUser {
  userId: string;
  privyUserId: string;
  /** null until POST /v1/me/bootstrap stored the Stellar wallet. */
  wallet: { address: string; privyWalletId: string } | null;
}

export interface Authenticators {
  /**
   * /v1/*: Bearer Privy identity token → user (upserted). pat_ tokens are refused with 403
   * pat_not_allowed (plan 5.8: an assistant can never change the policy, tokens or grants).
   */
  dashboard(req: FastifyRequest): Promise<DashboardUser>;
  /** /mcp: Bearer pat_… only; anything else 401 token_invalid. Touches last_used_at. */
  agent(req: FastifyRequest): Promise<AgentCaller>;
}

export interface RouteDeps {
  ctx: AppContext;
  services: Services;
  auth: Authenticators;
}

/** Every route module exports one of these; server.ts calls them in order. */
export type RegisterRoutes = (app: FastifyInstance, deps: RouteDeps) => void | Promise<void>;
