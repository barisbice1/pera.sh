import cors from "@fastify/cors";
import Fastify, { type FastifyInstance } from "fastify";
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

/** The HTTP app: dashboard REST (/v1), /mcp, /health. Logging goes through pino with redaction. */
export async function buildServer(deps: RouteDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024, trustProxy: true });
  registerErrorHandler(app);
  await app.register(cors, {
    origin: deps.ctx.env.DASHBOARD_ORIGINS,
    credentials: false,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["authorization", "content-type"],
    maxAge: 600,
  });
  app.get("/health", async () => ({ ok: true, network: "stellar:testnet" }));
  for (const register of ROUTES) await register(app, deps);
  return app;
}
