import { PeraError } from "@pera/core";
import { type Tool } from "@pera/core/types";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { registerErrorHandler } from "../http/errors";
import type { Authenticators } from "../http/types";
import { buildTestContext, fakeServices, type ServiceOverrides, type TestContext } from "../testing";
import { inputBase } from "../tools/common";
import type { AgentCaller, ToolRegistry, ToolResult } from "../tools/types";
import { createMcpRateLimiter, type McpRateLimiter } from "./rate-limit";
import { createMcpRoutes } from "./route";

const TOKEN_A = "pat_route_test_a";
const TOKEN_B = "pat_route_test_b";
const CALLER_A: AgentCaller = { userId: "user-a", tokenId: "token-a", tokenHash: "aa".repeat(32), tokenName: "agent a", client: null };
const CALLER_B: AgentCaller = { userId: "user-a", tokenId: "token-b", tokenHash: "bb".repeat(32), tokenName: "agent b", client: null };
const DENIED: ToolResult = { status: "denied", operation_id: "op-1", tool: "pay", rule: "pay_domain_not_allowed", reason: "The host is not on the pay list." };

function fakeTool(name: Tool): ToolRegistry[Tool] {
  const unused = (): never => {
    throw new Error(`${name}: not used by the route tests`);
  };
  return {
    name,
    title: `Fake ${name}`,
    description: `Fake ${name}.`,
    input: z.object({ ...inputBase }),
    requestFacts: unused,
    resolve: async () => unused(),
    steps: () => [],
    build: async () => unused(),
    cardTitle: () => name,
    finish: () => ({ status: "succeeded", result: null }),
  };
}

const TOOLS_FAKE: ToolRegistry = { sign: fakeTool("sign"), write: fakeTool("write"), swap: fakeTool("swap"), bridge: fakeTool("bridge"), pay: fakeTool("pay") };

let tc: TestContext;
const apps: FastifyInstance[] = [];

beforeAll(async () => {
  tc = await buildTestContext();
}, TEST_DB_TIMEOUT_MS);
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});
afterAll(async () => tc?.close());

/** Reads the Authorization header only, like the real authenticator (plan 5.8: pat_ only). */
function fakeAuth(): Authenticators & { agent: ReturnType<typeof vi.fn> } {
  const agent = vi.fn(async (req: { headers: Record<string, unknown> }) => {
    if (req.headers.authorization === `Bearer ${TOKEN_A}`) return CALLER_A;
    if (req.headers.authorization === `Bearer ${TOKEN_B}`) return CALLER_B;
    throw new PeraError("token_invalid", "Missing or invalid agent token.");
  });
  return {
    dashboard: async () => {
      throw new PeraError("pat_not_allowed", "not used here");
    },
    agent,
  } as unknown as Authenticators & { agent: ReturnType<typeof vi.fn> };
}

async function buildApp(overrides: ServiceOverrides = {}, opts: { auth?: Authenticators; limiter?: McpRateLimiter } = {}) {
  const app = Fastify({ logger: false });
  registerErrorHandler(app);
  const auth = opts.auth ?? fakeAuth();
  await createMcpRoutes({ tools: TOOLS_FAKE, ...(opts.limiter ? { limiter: opts.limiter } : {}) })(app, { ctx: tc.ctx, services: fakeServices(overrides), auth });
  await app.ready();
  apps.push(app);
  return { app, auth };
}

let nextId = 1;

function post(app: FastifyInstance, message: Record<string, unknown>, opts: { token?: string | null; headers?: Record<string, string>; url?: string } = {}) {
  const token = opts.token === undefined ? TOKEN_A : opts.token;
  return app.inject({
    method: "POST",
    url: opts.url ?? "/mcp",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...opts.headers,
    },
    payload: JSON.stringify({ jsonrpc: "2.0", ...message }),
  });
}

const toolsCall = (app: FastifyInstance, opts: Parameters<typeof post>[2] = {}) =>
  post(app, { id: nextId++, method: "tools/call", params: { name: "pay", arguments: { reason: "r" } } }, opts);
const toolsList = (app: FastifyInstance, opts: Parameters<typeof post>[2] = {}) => post(app, { id: nextId++, method: "tools/list", params: {} }, opts);

/** The JSON-RPC result of an SSE response (legacy era). */
function sseResult(body: string): Record<string, unknown> | undefined {
  const messages = body
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => JSON.parse(l.slice(5).trim()) as { result?: Record<string, unknown> });
  return messages.find((m) => m.result !== undefined)?.result;
}

describe("POST /mcp access", () => {
  it("answers GET, HEAD and DELETE with 405 and Allow: POST", async () => {
    const { app } = await buildApp();
    for (const method of ["GET", "DELETE"] as const) {
      const res = await app.inject({ method, url: "/mcp", headers: { authorization: `Bearer ${TOKEN_A}` } });
      expect(res.statusCode).toBe(405);
      expect(res.headers.allow).toBe("POST");
      expect(res.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32000, data: { code: "method_not_allowed" } }, id: null });
    }
    const head = await app.inject({ method: "HEAD", url: "/mcp" });
    expect(head.statusCode).toBe(405);
  });

  it("refuses a request without a token with 401 and never reaches the tools", async () => {
    const runTool = vi.fn(async () => DENIED);
    const { app } = await buildApp({ operations: { runTool } });
    const res = await toolsCall(app, { token: null });
    expect(res.statusCode).toBe(401);
    expect(res.headers["www-authenticate"]).toMatch(/^Bearer /);
    expect(res.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32000, message: "Missing or invalid agent token.", data: { code: "token_invalid" } }, id: null });
    expect(runTool).not.toHaveBeenCalled();
  });

  it("refuses a wrong token, and a token sent only in the query string", async () => {
    const runTool = vi.fn(async () => DENIED);
    const { app } = await buildApp({ operations: { runTool } });
    expect((await toolsCall(app, { token: "pat_not_a_real_token" })).statusCode).toBe(401);
    expect((await toolsCall(app, { token: null, url: `/mcp?token=${TOKEN_A}` })).statusCode).toBe(401);
    expect((await toolsCall(app, { token: null, url: `/mcp?access_token=${TOKEN_A}` })).statusCode).toBe(401);
    expect(runTool).not.toHaveBeenCalled();
  });

  it("serves a valid token, with or without an allowed Origin", async () => {
    const runTool = vi.fn(async () => DENIED);
    const { app } = await buildApp({ operations: { runTool } });
    const cli = await toolsCall(app);
    expect(cli.statusCode).toBe(200);
    expect(sseResult(cli.body)?.structuredContent).toEqual(DENIED);
    const dashboard = await toolsCall(app, { headers: { origin: "http://localhost:5173" } });
    expect(dashboard.statusCode).toBe(200);
    expect(runTool).toHaveBeenCalledTimes(2);
    expect(runTool.mock.calls[0]).toEqual([CALLER_A, "pay", { reason: "r" }]);
  });

  it("refuses an Origin outside DASHBOARD_ORIGINS with 403 before checking the token", async () => {
    const runTool = vi.fn(async () => DENIED);
    const auth = fakeAuth();
    const { app } = await buildApp({ operations: { runTool } }, { auth });
    for (const origin of ["https://evil.example", "http://localhost:5174", "https://localhost:5173", "null", ""]) {
      const res = await toolsCall(app, { headers: { origin } });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: { data: { code: "origin_not_allowed" } } });
    }
    expect(auth.agent).not.toHaveBeenCalled();
    expect(runTool).not.toHaveBeenCalled();
  });

  it("answers 500 without details when the authenticator fails unexpectedly", async () => {
    const auth = {
      dashboard: async () => {
        throw new Error("unused");
      },
      agent: async () => {
        throw new Error("relation agent_tokens does not exist; password=hunter2");
      },
    } as Authenticators;
    const { app } = await buildApp({}, { auth });
    const res = await toolsCall(app);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ error: { message: "Internal error.", data: { code: "internal" } } });
    expect(res.body).not.toContain("hunter2");
  });

  it("answers MCP-level problems with the SDK's JSON-RPC errors", async () => {
    const { app } = await buildApp();
    const notAcceptable = await toolsList(app, { headers: { accept: "application/json" } });
    expect(notAcceptable.statusCode).toBe(406);
    expect(notAcceptable.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 } });
    const garbage = await post(app, { nope: true });
    expect(garbage.statusCode).toBe(400);
    expect(garbage.json()).toMatchObject({ jsonrpc: "2.0", error: {} });
  });
});

describe("POST /mcp limits", () => {
  it("allows 30 tool calls per rolling minute per token, then 429 with Retry-After until the window moves", async () => {
    const runTool = vi.fn(async () => DENIED);
    const { app } = await buildApp({ operations: { runTool } });
    for (let i = 0; i < 30; i++) expect((await toolsCall(app)).statusCode).toBe(200);

    const id = nextId++;
    const limited = await post(app, { id, method: "tools/call", params: { name: "pay", arguments: { reason: "r" } } });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("60");
    expect(limited.json()).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32000, message: expect.stringMatching(/at most 30 tool calls per 60 s/), data: { code: "rate_limited", retry_after_seconds: 60 } },
      id,
    });
    expect(runTool).toHaveBeenCalledTimes(30);

    // tools/list is not a tool call; another token has its own window.
    expect((await toolsList(app)).statusCode).toBe(200);
    expect((await toolsCall(app, { token: TOKEN_B })).statusCode).toBe(200);

    tc.clock.advance(59_000);
    expect((await toolsCall(app)).headers["retry-after"]).toBe("1");
    tc.clock.advance(1_000);
    expect((await toolsCall(app)).statusCode).toBe(200);
  });

  it("allows 5 requests in flight per token and answers the 6th with 429", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runTool = vi.fn(async () => {
      await gate;
      return DENIED;
    });
    const limiter = createMcpRateLimiter({ clock: tc.clock });
    const { app } = await buildApp({ operations: { runTool } }, { limiter });

    const slow = Array.from({ length: 5 }, () => toolsCall(app));
    await vi.waitFor(() => expect(runTool).toHaveBeenCalledTimes(5));
    expect(limiter.usage(CALLER_A.tokenId).inFlight).toBe(5);

    const sixth = await toolsList(app);
    expect(sixth.statusCode).toBe(429);
    expect(sixth.headers["retry-after"]).toBe("1");
    expect(sixth.json()).toMatchObject({ error: { data: { code: "rate_limited" } } });
    expect((await toolsList(app, { token: TOKEN_B })).statusCode).toBe(200);

    release();
    for (const res of await Promise.all(slow)) expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(limiter.usage(CALLER_A.tokenId).inFlight).toBe(0));
    expect((await toolsList(app)).statusCode).toBe(200);
  });

  it("frees the slot of every finished response, refused tool calls included", async () => {
    const runTool = vi
      .fn()
      .mockResolvedValueOnce(DENIED)
      .mockRejectedValueOnce(new PeraError("invalid_request", "bad input"));
    const limiter = createMcpRateLimiter({ clock: tc.clock });
    const { app } = await buildApp({ operations: { runTool } }, { limiter });
    await toolsCall(app);
    await toolsCall(app);
    await toolsList(app);
    await post(app, { method: "notifications/initialized" });
    await vi.waitFor(() => expect(limiter.usage(CALLER_A.tokenId)).toEqual({ calls: 2, inFlight: 0 }));
  });
});
