// Adapted from pera-wallet@09cf7f73:apps/api/src/app.ts
// Changed: the context is injected (no global env, migration or vault provisioning here), CORS allows
// only DASHBOARD_ORIGINS without credentials, request logs carry no header or query string, and the
// passkey, anchor, yield and /admin routes are gone.
import cors, { type FastifyCorsOptions } from "@fastify/cors";
import Fastify, { type FastifyInstance } from "fastify";
import { PeraError } from "@pera/core";
import { presentsAgentToken } from "./http/auth";
import { registerErrorHandler } from "./http/errors";
import type { RegisterRoutes, RouteDeps } from "./http/types";
import { registerMcpRoutes } from "./mcp/route";
import { registerAgentTokensRoutes } from "./routes/agent-tokens";
import { registerApprovalsRoutes } from "./routes/approvals";
import { registerBridgeDestinationRoutes } from "./routes/bridge-destination";
import { registerEventsRoutes } from "./routes/events";
import { registerGrantsRoutes } from "./routes/grants";
import { registerMeRoutes } from "./routes/me";
import { registerOperationsRoutes } from "./routes/operations";
import { registerOwnerTxRoutes } from "./routes/owner-tx";
import { registerPolicyRoutes } from "./routes/policy";
import { registerWalletRoutes } from "./routes/wallet";

const ROUTES: RegisterRoutes[] = [
  registerMeRoutes,
  registerWalletRoutes,
  registerOwnerTxRoutes,
  registerPolicyRoutes,
  registerBridgeDestinationRoutes,
  registerApprovalsRoutes,
  registerGrantsRoutes,
  registerAgentTokensRoutes,
  registerOperationsRoutes,
  registerEventsRoutes,
  registerMcpRoutes,
];

/** Request bodies are small JSON (signatures, policies, tool calls with an XDR): 256 KiB is plenty. */
export const BODY_LIMIT_BYTES = 256 * 1024;

/**
 * The dashboard origins and nothing else. The array form makes @fastify/cors reflect an allowed Origin
 * and send no Access-Control-Allow-Origin at all to any other. No credentials: the dashboard sends its
 * identity token in a header with `credentials: 'omit'` (plan 6.2), never a cookie.
 */
export function corsOptions(origins: readonly string[]): FastifyCorsOptions {
  return {
    origin: [...origins],
    credentials: false,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["authorization", "content-type"],
    maxAge: 600,
  };
}

/**
 * Bodyless POST routes (prepare, reject, fund, activate, kill, …) are often called with
 * content-type: application/json and no body; Fastify's JSON parser answers that with 400. An empty
 * body now reaches the route as no body (undefined), as if the header were absent; a route that needs
 * a body still refuses it through its schema. Everything else goes to Fastify's own parser, which keeps
 * its __proto__ and constructor poisoning checks.
 */
function acceptEmptyJsonBodies(app: FastifyInstance): void {
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    const text = typeof body === "string" ? body : body.toString("utf8");
    if (text.trim() === "") return done(null, undefined);
    return parseJson(req, text, done);
  });
}

const pathOf = (url: string): string => url.split("?", 1)[0] ?? url;
const isV1 = (path: string): boolean => path === "/v1" || path.startsWith("/v1/");

/** The HTTP app: dashboard REST (/v1), /mcp, /health. Callers listen; tests inject. */
export async function buildServer(deps: RouteDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: BODY_LIMIT_BYTES, trustProxy: true });
  registerErrorHandler(app, deps.ctx.log);
  acceptEmptyJsonBodies(app);
  await app.register(cors, corsOptions(deps.ctx.env.DASHBOARD_ORIGINS));

  // Plan 5.8: an assistant's pat_ token gets 403 on every /v1 route, the ones that take no token
  // included. Each dashboard route also refuses it through auth.dashboard; this guard does not
  // depend on a route remembering to.
  app.addHook("onRequest", async (req) => {
    if (isV1(req.routeOptions.url ?? pathOf(req.url)) && presentsAgentToken(req)) {
      throw new PeraError("pat_not_allowed", "Agent tokens (pat_) only work on /mcp; the dashboard API takes the owner's Privy identity token.");
    }
  });

  app.addHook("onSend", async (req, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    // Owner data must not sit in a shared cache; a route that may be cached sets its own header.
    if (isV1(pathOf(req.url)) && !reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
    return payload;
  });

  // Method, path without the query string (it may hold a stream ticket), status and time; never a header.
  app.addHook("onResponse", async (req, reply) => {
    const path = pathOf(req.url);
    const entry = { reqId: req.id, method: req.method, path, route: req.routeOptions.url, status: reply.statusCode, ms: Math.round(reply.elapsedTime) };
    if (path === "/health") deps.ctx.log.debug(entry, "request");
    else deps.ctx.log.info(entry, "request");
  });

  app.get("/health", async () => ({ ok: true, network: "stellar:testnet" }));
  for (const register of ROUTES) await register(app, deps);
  return app;
}
