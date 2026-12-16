import type { Socket } from "node:net";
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

/** A JSON-RPC batch of `calls` pay calls (batches are of the 2025-03-26 era). */
function batch(app: FastifyInstance, calls: number) {
  const messages = Array.from({ length: calls }, () => ({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: "pay", arguments: { reason: "r" } } }));
  return app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-03-26",
      authorization: `Bearer ${TOKEN_A}`,
    },
    payload: JSON.stringify(messages),
  });
}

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

  it("holds one slot per tools/call of a batch: at most 5 tool calls in flight per token, however they are sent", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running = 0;
    let peak = 0;
    const runTool = vi.fn(async () => {
      running += 1;
      peak = Math.max(peak, running);
      await gate;
      running -= 1;
      return DENIED;
    });
    const limiter = createMcpRateLimiter({ clock: tc.clock });
    const { app } = await buildApp({ operations: { runTool } }, { limiter });

    const four = batch(app, 4);
    await vi.waitFor(() => expect(runTool).toHaveBeenCalledTimes(4));
    expect(limiter.usage(CALLER_A.tokenId).inFlight).toBe(4);
    // 4 + 2 > 5: the whole batch is refused and none of its calls runs.
    const two = await batch(app, 2);
    expect(two.statusCode).toBe(429);
    expect(two.headers["retry-after"]).toBe("1");
    expect(two.json()).toMatchObject({ error: { message: expect.stringMatching(/at most 5 tool calls in flight/), data: { code: "rate_limited" } }, id: null });
    const one = toolsCall(app);
    await vi.waitFor(() => expect(runTool).toHaveBeenCalledTimes(5));
    expect((await toolsList(app)).statusCode).toBe(429);

    release();
    expect((await four).statusCode).toBe(200);
    expect((await one).statusCode).toBe(200);
    expect(peak).toBe(5);
    await vi.waitFor(() => expect(limiter.usage(CALLER_A.tokenId)).toEqual({ calls: 5, inFlight: 0 }));
  });

  it("refuses a batch of more than 5 tools/call with 400 batch_too_large and runs none of it", async () => {
    const runTool = vi.fn(async () => DENIED);
    const limiter = createMcpRateLimiter({ clock: tc.clock });
    const { app } = await buildApp({ operations: { runTool } }, { limiter });
    const res = await batch(app, 6);
    expect(res.statusCode).toBe(400);
    expect(res.headers["retry-after"]).toBeUndefined();
    expect(res.json()).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32000, message: expect.stringMatching(/^One request may carry at most 5 tool calls/), data: { code: "batch_too_large", max_tool_calls: 5 } },
      id: null,
    });
    expect(runTool).not.toHaveBeenCalled();
    expect(limiter.usage(CALLER_A.tokenId)).toEqual({ calls: 0, inFlight: 0 });

    expect((await batch(app, 5)).statusCode).toBe(200);
    expect(runTool).toHaveBeenCalledTimes(5);
  });

  it("keeps the slots of a client that went away until the tool calls it started have settled", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running = 0;
    const held = <T>(result: T) =>
      vi.fn(async () => {
        running += 1;
        await gate;
        running -= 1;
        return result;
      });
    const runTool = held(DENIED);
    const waiting: ToolResult = { status: "waiting", operation_id: "op-1", tool: "pay", approval_id: "apr-1", approval_status: "pending", expires_at: "2026-12-14T12:15:00.000Z" };
    const status = held(waiting);
    const limiter = createMcpRateLimiter({ clock: tc.clock });
    const { app } = await buildApp({ operations: { runTool }, approvals: { status } }, { limiter });
    const sockets = new Set<Socket>();
    app.server.on("connection", (socket: Socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const pay = { name: "pay", arguments: { reason: "r" } };
    const send = (call: Record<string, unknown>, signal?: AbortSignal) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: `Bearer ${TOKEN_A}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: call }),
        ...(signal ? { signal } : {}),
      });

    // Four policy calls and an approval_status wait, then the client goes away from all five.
    const calls = [pay, pay, pay, pay, { name: "approval_status", arguments: { approval_id: "apr-1", wait_seconds: 50 } }];
    const aborts = calls.map(() => new AbortController());
    const gone = calls.map((call, i) => send(call, aborts[i]!.signal).then((res) => res.body?.cancel()).catch(() => undefined));
    await vi.waitFor(() => expect(running).toBe(5));
    for (const a of aborts) a.abort();
    await Promise.all(gone);
    await vi.waitFor(() => expect(sockets.size).toBe(0));
    // The five calls still run, so their slots stay taken: the token cannot start a sixth.
    expect(running).toBe(5);
    expect(limiter.usage(CALLER_A.tokenId).inFlight).toBe(5);
    const sixth = await send(pay);
    expect(sixth.status).toBe(429);
    await sixth.body?.cancel();
    expect(runTool).toHaveBeenCalledTimes(4);
    expect(status).toHaveBeenCalledTimes(1);

    release();
    await vi.waitFor(() => expect(limiter.usage(CALLER_A.tokenId).inFlight).toBe(0));
    const after = await send(pay);
    expect(after.status).toBe(200);
    await after.text();
    expect(runTool).toHaveBeenCalledTimes(5);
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
