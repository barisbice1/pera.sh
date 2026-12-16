// Adapted from pera-wallet@09cf7f73:apps/api/src/mcp/route.ts
// Kept: stateless Streamable HTTP on POST /mcp, GET and DELETE answered 405 with Allow: POST, and a
// request without Origin passes (CLI clients send none). Changed: the allowed origins are exactly
// DASHBOARD_ORIGINS (no localhost rule); the pat_ check runs before the body is read; per-token limits;
// the SDK v2 web-standard handler (both protocol eras) instead of hijacking the raw response.
import { errorMessage, isPeraError, type Logger } from "@pera/core";
import { createMcpHandler, type AuthInfo, type SdkLogger } from "@modelcontextprotocol/server";
import type { FastifyReply, FastifyRequest } from "fastify";
import { statusFor } from "../http/errors";
import type { RegisterRoutes } from "../http/types";
import type { AgentCaller, ToolRegistry } from "../tools/types";
import { countToolCalls, createMcpRateLimiter, type McpRateLimiter } from "./rate-limit";
import { createMcpServer } from "./server";

export interface McpRouteOptions {
  /** The five policy tools (tools/index.ts in production, fakes in tests). */
  tools: ToolRegistry;
  /** Default: 30 tools/call per minute and 5 tool calls in flight per token, on ctx.clock. */
  limiter?: McpRateLimiter;
  /** approval_status progress interval; default 15 s. */
  progressIntervalMs?: number;
}

/** Request headers the MCP handler never needs: credentials, and framing for a body it does not get. */
const DROPPED_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "content-length", "transfer-encoding", "connection", "keep-alive", "upgrade", "host"]);

/** Id of a single JSON-RPC request in the body, for error responses; null for batches, notifications and garbage. */
function requestId(body: unknown): string | number | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const id = (body as { id?: unknown }).id;
  return typeof id === "string" || typeof id === "number" ? id : null;
}

/** /mcp errors are JSON-RPC error bodies, so MCP clients surface the message; data.code is the stable pera code. */
function rpcError(code: string, message: string, id: string | number | null, data: Record<string, unknown> = {}) {
  return { jsonrpc: "2.0" as const, error: { code: -32000, message, data: { code, ...data } }, id };
}

/** An authenticator refusal: its PeraError code and message under the code's HTTP status; anything else a 500 that says nothing. */
function sendRefusal(reply: FastifyReply, err: unknown, log: Logger): FastifyReply {
  if (isPeraError(err)) {
    const status = statusFor(err.code);
    if (status === 401) reply.header("www-authenticate", 'Bearer realm="pera", error="invalid_token"');
    if (status >= 500) log.error({ code: err.code, err: err.message }, "mcp auth failed");
    return reply.code(status).send(rpcError(err.code, err.message, null));
  }
  log.error({ err: errorMessage(err) }, "mcp auth failed");
  return reply.code(500).send(rpcError("internal", "Internal error.", null));
}

/**
 * The web Request the MCP handler reads: method, the /mcp path without the query string (a token there
 * is never read), and the headers minus credentials. Aborts when the client goes away.
 */
function toWebRequest(req: FastifyRequest, reply: FastifyReply, baseUrl: string): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (DROPPED_HEADERS.has(name)) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else if (typeof value === "string") headers.set(name, value);
  }
  const abort = new AbortController();
  reply.raw.once("close", () => abort.abort());
  return new Request(new URL("/mcp", baseUrl), { method: req.method, headers, signal: abort.signal });
}

/**
 * A request's hold on its concurrency slots: released once its response has closed and every tool call
 * it started has settled. A client that goes away does not stop a call already running, so that call
 * keeps its slot until it is done.
 */
function slotHold(release: () => void): { responseClosed: () => void; toolCall: () => () => void } {
  let open = 1; // the response
  const once = (fn: () => void): (() => void) => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      fn();
    };
  };
  const settle = (): void => {
    open -= 1;
    if (open === 0) release();
  };
  return {
    responseClosed: once(settle),
    toolCall: () => {
      open += 1;
      return once(settle);
    },
  };
}

/** The caller and the request's tool-call hook travel to the per-request server factory as validated auth info. */
const authInfoFor = (caller: AgentCaller, onToolCall: () => () => void): AuthInfo => ({
  token: caller.tokenHash,
  clientId: caller.tokenId,
  scopes: [],
  extra: { caller, onToolCall },
});

function callerFrom(authInfo: AuthInfo | undefined): AgentCaller {
  const caller = authInfo?.extra?.caller as Partial<AgentCaller> | undefined;
  if (!caller || typeof caller.userId !== "string" || typeof caller.tokenId !== "string" || typeof caller.tokenHash !== "string") {
    // Only reachable if the route stops passing authInfo; never serve a request without a caller.
    throw new Error("mcp: request without an authenticated caller");
  }
  return caller as AgentCaller;
}

function onToolCallFrom(authInfo: AuthInfo | undefined): (() => () => void) | undefined {
  const hook = authInfo?.extra?.onToolCall;
  return typeof hook === "function" ? (hook as () => () => void) : undefined;
}

function sdkLogger(log: Logger): SdkLogger {
  const text = (args: unknown[]) => args.map((a) => (a instanceof Error ? a.message : typeof a === "string" ? a : typeof a)).join(" ");
  return { debug: (...args) => log.debug({ sdk: text(args) }, "mcp sdk"), warn: (...args) => log.warn({ sdk: text(args) }, "mcp sdk") };
}

/** POST /mcp for one tool registry; registerMcpRoutes below uses the real one. */
export function createMcpRoutes(opts: McpRouteOptions): RegisterRoutes {
  return (app, deps) => {
    const { ctx, services, auth } = deps;
    const log = ctx.log.child({ name: "api.mcp" });
    const { tools } = opts;
    const limiter = opts.limiter ?? createMcpRateLimiter({ clock: ctx.clock });
    const allowedOrigins = new Set(ctx.env.DASHBOARD_ORIGINS.map((o) => o.toLowerCase()));
    const callers = new WeakMap<FastifyRequest, AgentCaller>();

    const handler = createMcpHandler(
      ({ authInfo }) => {
        const onToolCall = onToolCallFrom(authInfo);
        return createMcpServer({
          ctx,
          services,
          tools,
          caller: callerFrom(authInfo),
          log,
          ...(opts.progressIntervalMs ? { progressIntervalMs: opts.progressIntervalMs } : {}),
          ...(onToolCall ? { onToolCall } : {}),
        });
      },
      {
        legacy: "stateless",
        // Always SSE, in both eras: a submit can stay silent for about 90 s, and the SDK's keep-alive
        // comments (every 15 s) only flow on a stream, so idle-timeout proxies keep the call open.
        responseMode: "sse",
        logger: sdkLogger(log),
        onerror: (err) => log.warn({ err: err.message }, "mcp request refused by the sdk"),
      },
    );
    app.addHook("onClose", async () => handler.close());

    app.route({
      method: "POST",
      url: "/mcp",
      // Before the body is parsed: a foreign browser origin or a missing pat_ never gets that far.
      onRequest: async (req, reply) => {
        const origin = req.headers.origin;
        if (origin !== undefined && !allowedOrigins.has(origin.toLowerCase())) {
          return reply.code(403).send(rpcError("origin_not_allowed", "This origin may not call /mcp.", null));
        }
        try {
          callers.set(req, await auth.agent(req));
        } catch (err) {
          return sendRefusal(reply, err, log);
        }
      },
      handler: async (req, reply) => {
        const caller = callers.get(req);
        if (!caller) return reply.code(401).send(rpcError("token_invalid", "Missing agent token.", requestId(req.body)));
        const admission = limiter.admit(caller.tokenId, countToolCalls(req.body));
        if (!admission.ok && admission.reason === "batch_too_large") {
          // The same batch would never be admitted: a client error, not a rate limit to wait out.
          return reply.code(400).send(rpcError("batch_too_large", admission.message, requestId(req.body), { max_tool_calls: admission.maxToolCalls }));
        }
        if (!admission.ok) {
          return reply
            .code(429)
            .header("retry-after", String(admission.retryAfterSeconds))
            .send(rpcError("rate_limited", admission.message, requestId(req.body), { retry_after_seconds: admission.retryAfterSeconds }));
        }
        // Released once the response has ended (or the client has gone away) and every tool call it started has settled.
        const hold = slotHold(admission.release);
        reply.raw.once("close", hold.responseClosed);
        try {
          const response = await handler.fetch(toWebRequest(req, reply, ctx.env.PUBLIC_API_URL), { authInfo: authInfoFor(caller, hold.toolCall), parsedBody: req.body });
          return reply.send(response);
        } catch (err) {
          hold.responseClosed();
          log.error({ err: errorMessage(err) }, "mcp request failed");
          return reply.code(500).send(rpcError("internal", "Internal error.", requestId(req.body)));
        }
      },
    });

    const notAllowed = async (_req: FastifyRequest, reply: FastifyReply) =>
      reply.code(405).header("allow", "POST").send(rpcError("method_not_allowed", "Stateless MCP endpoint: use POST.", null));
    app.get("/mcp", notAllowed);
    app.delete("/mcp", notAllowed);
  };
}

/**
 * /mcp: Streamable HTTP, stateless, pat_ only (plan 5.8). The tool modules load when the route is
 * registered (buildServer awaits it), so tests of this module never import them.
 */
export const registerMcpRoutes: RegisterRoutes = async (app, deps) => {
  const { TOOLS } = await import("../tools");
  await createMcpRoutes({ tools: TOOLS })(app, deps);
};
