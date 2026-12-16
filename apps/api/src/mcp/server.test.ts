import { PeraError } from "@pera/core";
import { TOOLS, type Tool } from "@pera/core/types";
import { listOperations, upsertUser, type Grant } from "@pera/db";
import { TEST_DB_TIMEOUT_MS } from "@pera/db/testing";
import type { GrantRules } from "@pera/policy";
import { StrKey } from "@stellar/stellar-sdk";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ApiEnv } from "../env";
import { registerErrorHandler } from "../http/errors";
import type { Authenticators } from "../http/types";
import { createApprovalsService } from "../services/approvals";
import { createOperationsService } from "../services/operations";
import { createSigningService } from "../services/signing";
import type { GrantView, Services } from "../services/types";
import {
  activateTestGrant,
  buildTestContext,
  fakeServices,
  recordingEvents,
  TEST_DEMO_CONTRACT_ID,
  TEST_DEMO_HOST,
  type ServiceOverrides,
  type TestContext,
} from "../testing";
import { decimalAmount, inputBase } from "../tools/common";
import type { AgentCaller, ToolRegistry, ToolResult } from "../tools/types";
import { createMcpRoutes } from "./route";
import { MCP_INSTRUCTIONS } from "./server";
import { SOROSWAP_TEST_TOKEN_LABEL } from "./wallet";

const TOKEN = "pat_server_test";
/** Soroswap's testnet "USDC" (a SEP-41 test token, not Circle's), configured as SOROSWAP_USDC_ID for this file. */
const SOROSWAP_TEST_USDC = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";

const CALLER: AgentCaller = { userId: "user-1", tokenId: "token-1", tokenHash: "ab".repeat(32), tokenName: "test agent", client: null };

function fakeTool(name: Tool, shape: z.ZodRawShape): ToolRegistry[Tool] {
  const unused = (): never => {
    throw new Error(`${name}: not used by the /mcp tests`);
  };
  return {
    name,
    title: `Fake ${name}`,
    description: `Fake ${name} tool for the /mcp tests.`,
    input: z.object({ ...inputBase, ...shape }),
    requestFacts: unused,
    resolve: async () => unused(),
    steps: () => [],
    build: async () => unused(),
    cardTitle: () => name,
    finish: () => ({ status: "succeeded", result: null }),
  };
}

const FAKE_TOOLS: ToolRegistry = {
  sign: fakeTool("sign", { message: z.string().min(1) }),
  write: fakeTool("write", { contract_id: z.string(), function: z.string(), args: z.array(z.unknown()).optional() }),
  swap: fakeTool("swap", { asset_in: z.string(), asset_out: z.string(), amount: decimalAmount }),
  bridge: fakeTool("bridge", { amount: decimalAmount }),
  pay: fakeTool("pay", { url: z.url() }),
};

/** Bearer TOKEN → the given caller; anything else 401 token_invalid, like the real authenticator. */
function fakeAuth(caller: AgentCaller): Authenticators {
  return {
    dashboard: async () => {
      throw new PeraError("pat_not_allowed", "not used here");
    },
    agent: async (req) => {
      if (req.headers.authorization === `Bearer ${TOKEN}`) return caller;
      throw new PeraError("token_invalid", "Missing or invalid agent token.");
    },
  };
}

interface RpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

interface ToolCallResult {
  content: { type: string; text: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

interface ListedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown> & { properties?: Record<string, Record<string, unknown>>; required?: string[] };
  outputSchema?: Record<string, unknown> & { oneOf?: { properties: { status: Record<string, unknown> } }[]; properties?: Record<string, unknown> };
  annotations?: Record<string, unknown>;
}

let tc: TestContext;
const apps: FastifyInstance[] = [];

beforeAll(async () => {
  tc = await buildTestContext({ env: { SOROSWAP_USDC_ID: SOROSWAP_TEST_USDC } });
}, TEST_DB_TIMEOUT_MS);
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});
afterAll(async () => tc?.close());

async function buildApp(
  overrides: ServiceOverrides,
  opts: { caller?: AgentCaller; tools?: ToolRegistry; progressIntervalMs?: number; env?: Partial<ApiEnv> } = {},
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  registerErrorHandler(app);
  const services: Services = fakeServices(overrides);
  const ctx = opts.env ? { ...tc.ctx, env: { ...tc.ctx.env, ...opts.env } } : tc.ctx;
  await createMcpRoutes({ tools: opts.tools ?? FAKE_TOOLS, ...(opts.progressIntervalMs ? { progressIntervalMs: opts.progressIntervalMs } : {}) })(app, {
    ctx,
    services,
    auth: fakeAuth(opts.caller ?? CALLER),
  });
  await app.ready();
  apps.push(app);
  return app;
}

/** The JSON-RPC messages of a response: SSE `data:` lines, or one JSON body (SDK refusals). */
function messagesOf(contentType: string, body: string): RpcMessage[] {
  if (contentType.startsWith("text/event-stream")) {
    return body
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => JSON.parse(l.slice(5).trim()) as RpcMessage);
  }
  return contentType.startsWith("application/json") && body ? [JSON.parse(body) as RpcMessage] : [];
}

let nextId = 1;

async function rpc(app: FastifyInstance, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const id = nextId++;
  const res = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${TOKEN}`,
      "mcp-protocol-version": "2025-06-18",
      ...headers,
    },
    payload: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const contentType = String(res.headers["content-type"] ?? "");
  const messages = messagesOf(contentType, res.body);
  const response = messages.find((m) => m.id === id);
  return { status: res.statusCode, contentType, messages, response, notifications: messages.filter((m) => m.id === undefined) };
}

async function callTool(app: FastifyInstance, name: string, args: unknown, extra: { meta?: Record<string, unknown>; headers?: Record<string, string> } = {}) {
  const out = await rpc(app, "tools/call", { name, arguments: args, ...(extra.meta ? { _meta: extra.meta } : {}) }, extra.headers);
  expect(out.status).toBe(200);
  return { ...out, result: out.response?.result as unknown as ToolCallResult };
}

const textJson = (r: ToolCallResult): unknown => JSON.parse(r.content[0]!.text);

async function listTools(app: FastifyInstance): Promise<ListedTool[]> {
  const out = await rpc(app, "tools/list");
  expect(out.status).toBe(200);
  return (out.response?.result as { tools: ListedTool[] }).tools;
}

describe("MCP server over POST /mcp", () => {
  it("answers initialize with pera's server info, instructions and the tools capability", async () => {
    const app = await buildApp({});
    const out = await rpc(app, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } });
    const result = out.response?.result as { serverInfo: { name: string }; capabilities: { tools?: unknown }; instructions: string };
    expect(result.serverInfo.name).toBe("pera");
    expect(result.capabilities.tools).toBeDefined();
    expect(result.instructions).toBe(MCP_INSTRUCTIONS);
    const lines = MCP_INSTRUCTIONS.split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(5);
    expect(lines.length).toBeLessThanOrEqual(8);
    expect(MCP_INSTRUCTIONS).toMatch(/ask-first agent wallet on Stellar testnet/);
    expect(MCP_INSTRUCTIONS).toMatch(/pending_approval[^\n]*dashboard[^\n]*approval_status/);
    expect(MCP_INSTRUCTIONS).toMatch(/unknown[^\n]*do not retry/);
  });

  it("lists the five policy tools, approval_status and wallet with their annotations and schemas", async () => {
    const app = await buildApp({});
    const tools = await listTools(app);
    expect(tools.map((t) => t.name)).toEqual([...TOOLS, "approval_status", "wallet"]);

    const statuses = ["succeeded", "submitted", "pending_approval", "denied", "failed", "unknown", "waiting", "rejected", "expired"];
    const outputStatuses = (t: ListedTool): string[] =>
      (t.outputSchema?.oneOf ?? []).flatMap((v) => {
        const s = v.properties.status;
        return (s.const !== undefined ? [s.const] : (s.enum as string[])) as string[];
      });

    for (const name of TOOLS) {
      const t = tools.find((x) => x.name === name)!;
      expect(t.title).toBe(`Fake ${name}`);
      expect(t.description).toBe(`Fake ${name} tool for the /mcp tests.`);
      expect(t.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
      expect(t.inputSchema).toEqual(z.toJSONSchema(FAKE_TOOLS[name].input, { io: "input", target: "draft-2020-12" }));
      expect(t.inputSchema.type).toBe("object");
      expect(t.inputSchema.required).toContain("reason");
      expect(t.inputSchema.properties?.reason).toMatchObject({ type: "string", minLength: 1, maxLength: 280 });
      expect(t.inputSchema.properties?.client_request_id).toMatchObject({ type: "string" });
      expect(t.outputSchema?.type).toBe("object");
      expect(outputStatuses(t).sort()).toEqual([...statuses].sort());
    }
    expect(tools.find((t) => t.name === "pay")!.inputSchema.properties?.url).toMatchObject({ type: "string", format: "uri" });

    const status = tools.find((t) => t.name === "approval_status")!;
    expect(status.annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
    expect(status.inputSchema.additionalProperties).toBe(false);
    expect(Object.keys(status.inputSchema.properties ?? {}).sort()).toEqual(["approval_id", "operation_id", "wait_seconds"]);
    expect(status.inputSchema.properties?.wait_seconds).toMatchObject({ type: "integer", minimum: 0, maximum: 50 });
    expect(status.inputSchema.required ?? []).toEqual([]);
    expect(outputStatuses(status).sort()).toEqual([...statuses].sort());

    const wallet = tools.find((t) => t.name === "wallet")!;
    expect(wallet.annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
    expect(wallet.inputSchema.type).toBe("object");
    expect(wallet.inputSchema.required ?? []).toEqual([]);
    expect(Object.keys(wallet.outputSchema?.properties ?? {})).toEqual(
      expect.arrayContaining(["address", "network", "balances", "policy", "grant", "mode", "runs_without_asking", "mode_reason", "notes"]),
    );
  });

  it("returns every ToolResult status as structuredContent and as text, with isError only for denied and failed", async () => {
    const results: ToolResult[] = [
      { status: "succeeded", operation_id: "op-1", tool: "pay", mode: "auto", tx_hashes: ["aa".repeat(32)], explorer: ["https://stellar.expert/x"], result: { paid: true } },
      { status: "submitted", operation_id: "op-2", tool: "bridge", mode: "auto", tx_hashes: ["bb".repeat(32)], explorer: [], result: null },
      { status: "pending_approval", operation_id: "op-3", tool: "write", approval_id: "apr-3", approve_url: "http://localhost:5173/approvals/apr-3", expires_at: "2026-12-14T12:15:00.000Z", rule: "no_grant", reason: "No active grant." },
      { status: "denied", operation_id: "op-4", tool: "pay", rule: "pay_domain_not_allowed", reason: "The host is not on the pay list." },
      { status: "failed", operation_id: "op-5", tool: "swap", error: { code: "tx_failed", message: "op_underfunded" }, tx_hashes: [] },
      { status: "unknown", operation_id: "op-6", tool: "sign", message: "Submitted; the outcome is not known yet.", tx_hashes: ["cc".repeat(32)] },
      { status: "waiting", operation_id: "op-7", tool: "pay", approval_id: "apr-7", approval_status: "pending", expires_at: "2026-12-14T12:15:00.000Z" },
      { status: "rejected", operation_id: "op-8", tool: "pay", approval_id: "apr-8" },
      { status: "expired", operation_id: "op-9", tool: "pay", approval_id: "apr-9" },
    ];
    let next = 0;
    const runTool = vi.fn(async () => results[next++]!);
    const app = await buildApp({ operations: { runTool } });

    for (const expected of results) {
      const args = { reason: "  pay for the weather  ", url: "http://demo.pera.test:4021/weather" };
      const { result } = await callTool(app, expected.tool, args);
      expect(result.structuredContent).toEqual(expected);
      expect(result.content).toHaveLength(1);
      expect(result.content[0]!.type).toBe("text");
      expect(textJson(result)).toEqual(expected);
      expect(result.isError === true).toBe(expected.status === "denied" || expected.status === "failed");
    }
    expect(runTool).toHaveBeenCalledTimes(results.length);
    // The pipeline parses the input itself: arguments arrive exactly as sent, for the named tool and caller.
    expect(runTool.mock.calls[0]).toEqual([CALLER, "pay", { reason: "  pay for the weather  ", url: "http://demo.pera.test:4021/weather" }]);
    expect((runTool.mock.calls[1] as unknown[])[1]).toBe("bridge");
  });

  it("hands the pipeline the MCP clientInfo of a 2026-07-28 request", async () => {
    const result: ToolResult = { status: "denied", operation_id: "op-1", tool: "sign", rule: "r", reason: "x" };
    const runTool = vi.fn(async () => result);
    const app = await buildApp({ operations: { runTool } });
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "2.1.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const modern = await callTool(app, "sign", { reason: "r", message: "hello" }, { meta, headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "sign" } });
    expect(modern.result.structuredContent).toEqual(result);
    // Streamed in the modern era too, so SSE keep-alives cover a long, silent call.
    expect(modern.contentType).toMatch(/^text\/event-stream/);
    expect((runTool.mock.calls[0] as unknown[])[0]).toEqual({ ...CALLER, client: { name: "claude-code", version: "2.1.0" } });

    await callTool(app, "sign", { reason: "r", message: "hello" });
    expect((runTool.mock.calls[1] as unknown[])[0]).toEqual(CALLER);
  });

  it("turns a PeraError from runTool into an isError result with its code, message and details", async () => {
    const issues = [{ path: ["reason"], message: "reason is required: say why, it is shown to the owner" }];
    const runTool = vi
      .fn()
      .mockRejectedValueOnce(new PeraError("invalid_request", "The input does not match the pay tool.", { details: { issues } }))
      .mockRejectedValueOnce(new PeraError("wallet_missing", "The user has no Stellar wallet yet: open the dashboard once to create it."));
    const app = await buildApp({ operations: { runTool } });

    const bad = await callTool(app, "pay", { url: "http://demo.pera.test:4021/weather" });
    expect(bad.response?.error).toBeUndefined();
    expect(bad.result.isError).toBe(true);
    expect(bad.result.structuredContent).toBeUndefined();
    expect(textJson(bad.result)).toEqual({ error: { code: "invalid_request", message: "The input does not match the pay tool.", details: { issues } } });

    const missing = await callTool(app, "pay", { reason: "r", url: "http://demo.pera.test:4021/weather" });
    expect(missing.result.isError).toBe(true);
    expect(textJson(missing.result)).toEqual({ error: { code: "wallet_missing", message: "The user has no Stellar wallet yet: open the dashboard once to create it." } });
  });

  it("hides an unexpected error behind a generic message, without its text or a stack", async () => {
    const runTool = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.5:5432 password=hunter2");
    });
    const app = await buildApp({ operations: { runTool } });
    const { result, response } = await callTool(app, "write", { reason: "r", contract_id: TEST_DEMO_CONTRACT_ID, function: "ping" });
    expect(response?.error).toBeUndefined();
    expect(result.isError).toBe(true);
    const body = textJson(result) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("internal");
    expect(body.error.message).toMatch(/may or may not have run/);
    const raw = JSON.stringify(result);
    for (const leak of ["hunter2", "ECONNREFUSED", "10.0.0.5", "    at "]) expect(raw).not.toContain(leak);
  });

  it("turns a result that breaks its own schema into an internal error that warns against repeating it", async () => {
    // A pipeline bug: a succeeded pay without tx_hashes. The SDK would answer a bare "Output validation error".
    const broken = { status: "succeeded", operation_id: "op-9", tool: "pay", mode: "auto", explorer: [], result: null } as unknown as ToolResult;
    const app = await buildApp({ operations: { runTool: vi.fn(async () => broken) }, approvals: { status: vi.fn(async () => broken) } });
    const pay = await callTool(app, "pay", { reason: "r", url: "http://demo.pera.test:4021/weather" });
    expect(pay.result.isError).toBe(true);
    expect(pay.result.structuredContent).toBeUndefined();
    const body = textJson(pay.result) as { error: { code: string; message: string }; result: unknown };
    expect(body.error.code).toBe("internal");
    expect(body.error.message).toMatch(/may or may not have run: do not repeat it blindly/);
    expect(body.result).toEqual(broken);
    expect(JSON.stringify(pay.result)).not.toContain("Output validation");

    const status = await callTool(app, "approval_status", { operation_id: "op-9" });
    expect(textJson(status.result)).toMatchObject({ error: { code: "internal", message: "pera hit an internal error. Try again in a moment." } });
  });

  it("answers an unknown tool with a JSON-RPC error", async () => {
    const app = await buildApp({});
    const out = await rpc(app, "tools/call", { name: "transfer_everything", arguments: {} });
    expect(out.response?.error?.code).toBe(-32602);
  });

  it("leaves a registry tool out of tools/list when its input is not a zod schema", async () => {
    const tools: ToolRegistry = { ...FAKE_TOOLS, sign: { ...FAKE_TOOLS.sign, input: undefined as never } };
    const app = await buildApp({}, { tools });
    expect((await listTools(app)).map((t) => t.name)).toEqual(["write", "swap", "bridge", "pay", "approval_status", "wallet"]);
    const out = await rpc(app, "tools/call", { name: "sign", arguments: { reason: "r" } });
    expect(out.response?.error?.code).toBe(-32602);
  });
});

describe("control characters in tool arguments", () => {
  const denied: ToolResult = { status: "denied", operation_id: "op-1", tool: "write", rule: "write_allowlist", reason: "The contract is not on the owner's write allowlist." };

  it("refuses NUL and the other C0 control characters in any key or string of a policy tool's arguments, before the pipeline", async () => {
    const runTool = vi.fn(async () => denied);
    const app = await buildApp({ operations: { runTool } });
    const write = (extra: Record<string, unknown>) => ({ reason: "r", contract_id: TEST_DEMO_CONTRACT_ID, function: "ping", ...extra });
    const cases: [Tool, Record<string, unknown>, string][] = [
      ["write", write({ reason: "a\u0000b" }), "reason: no control characters other than tab and line breaks"],
      ["write", write({ client_request_id: "req\u0000" }), "client_request_id: no control characters other than tab and line breaks"],
      ["write", write({ args: { note: ["fine", "x\u0000"] } }), "args.note.1: no control characters other than tab and line breaks"],
      ["write", write({ args: { "no\u0000te": "x" } }), "args: no control characters in field names"],
      ["write", { ...write({}), "reason\u0007": "x" }, "arguments: no control characters in field names"],
      ["sign", { reason: "r", kind: "message", message: "ring \u0007" }, "message: no control characters other than tab and line breaks"],
      ["pay", { reason: "r", url: "https://demo.pera.test/\u001b[2J" }, "url: no control characters other than tab and line breaks"],
    ];
    for (const [tool, args, message] of cases) {
      const { result, response } = await callTool(app, tool, args);
      expect(response?.error, message).toBeUndefined();
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(textJson(result)).toEqual({ error: { code: "invalid_request", message } });
    }
    expect(runTool).not.toHaveBeenCalled();
  });

  it("lets tab, LF and CR through in strings: reasons and messages are text", async () => {
    const runTool = vi.fn(async () => denied);
    const app = await buildApp({ operations: { runTool } });
    const args = { reason: "line one\n\tline two\r\n", kind: "message", message: "Sign in to example.com\r\nNonce: 1\t2" };
    const { result } = await callTool(app, "sign", args);
    expect(result.structuredContent).toEqual(denied);
    expect(runTool).toHaveBeenCalledWith(CALLER, "sign", args);
  });

  it("refuses DEL and the C1 control characters the same way, in strings and field names", async () => {
    const runTool = vi.fn(async () => denied);
    const app = await buildApp({ operations: { runTool } });
    const write = (extra: Record<string, unknown>) => ({ reason: "r", contract_id: TEST_DEMO_CONTRACT_ID, function: "ping", ...extra });
    const cases: [Tool, Record<string, unknown>, string][] = [
      ["write", write({ reason: "pay the bill \u007f" }), "reason: no control characters other than tab and line breaks"],
      ["write", write({ reason: "pay the bill\u0085now" }), "reason: no control characters other than tab and line breaks"],
      ["write", write({ reason: "pay the bill\u009b31mnow" }), "reason: no control characters other than tab and line breaks"],
      ["write", write({ client_request_id: "req\u007f" }), "client_request_id: no control characters other than tab and line breaks"],
      ["write", write({ args: { "no\u009bte": "x" } }), "args: no control characters in field names"],
      ["sign", { reason: "r", kind: "message", message: "next line\u0085" }, "message: no control characters other than tab and line breaks"],
    ];
    for (const [tool, args, message] of cases) {
      const { result } = await callTool(app, tool, args);
      expect(result.isError, message).toBe(true);
      expect(textJson(result)).toEqual({ error: { code: "invalid_request", message } });
    }
    expect(runTool).not.toHaveBeenCalled();
  });
});

describe("control characters, through the real pipeline", () => {
  /** A contract off the owner's write allowlist: a clean call ends denied, with its operations row. */
  const OFF_LIST = StrKey.encodeContract(Buffer.alloc(32, 0x42));
  const writeTool: ToolRegistry["write"] = {
    ...fakeTool("write", { contract_id: z.string(), function: z.string(), args: z.record(z.string(), z.json()).optional() }),
    requestFacts: (input) => {
      const { contract_id, function: fn } = input as { contract_id: string; function: string };
      return { tool: "write", contract: contract_id, fn };
    },
  };
  const tools: ToolRegistry = { ...FAKE_TOOLS, write: writeTool };

  async function pipelineApp() {
    const owner = await tc.createOwner({ fund: false });
    const { caller } = await tc.createAgent(owner.userId);
    const events = recordingEvents({ clock: tc.clock });
    const grants = fakeServices({}).grants;
    const signing = createSigningService(tc.ctx, { grants, events });
    const approvals = createApprovalsService(tc.ctx, { events, tools });
    const operations = createOperationsService(tc.ctx, { events, grants, signing, approvals, tools });
    const app = await buildApp({ operations, approvals }, { caller, tools });
    const rows = async () => (await listOperations(tc.db, { userId: owner.userId })).items;
    return { app, caller, operations, rows };
  }

  it("refuses NUL as invalid_request before any operations row, and records the same call without it", async () => {
    const { app, caller, operations, rows } = await pipelineApp();
    const write = (extra: Record<string, unknown>) => ({ reason: "ping it", contract_id: OFF_LIST, function: "ping", ...extra });
    for (const extra of [{ reason: "a\u0000b" }, { client_request_id: "req\u0000" }, { args: { note: "x\u0000" } }]) {
      const { result } = await callTool(app, "write", write(extra));
      expect(result.isError, JSON.stringify(extra)).toBe(true);
      expect(textJson(result)).toMatchObject({ error: { code: "invalid_request" } });
    }
    // The pipeline's own parse refuses reason and client_request_id too, for callers other than /mcp.
    await expect(operations.runTool(caller, "write", write({ reason: "a\u0000b" }))).rejects.toMatchObject({ code: "invalid_request" });
    await expect(operations.runTool(caller, "write", write({ client_request_id: "req\u0000" }))).rejects.toMatchObject({ code: "invalid_request" });
    expect(await rows()).toEqual([]);

    const status = await callTool(app, "approval_status", { approval_id: "\u0000" });
    expect(textJson(status.result)).toEqual({ error: { code: "invalid_request", message: "approval_id: no control characters" } });

    // Tab and line breaks are text: the call runs and is recorded as it came.
    const clean = await callTool(app, "write", write({ reason: "ping it\nnow", args: { note: "line one\nline two" } }));
    expect(clean.result.structuredContent).toMatchObject({ status: "denied", rule: "write_allowlist" });
    const [row, ...more] = await rows();
    expect(more).toEqual([]);
    expect(row).toMatchObject({ reason: "ping it\nnow", verdict: "deny", request: { reason: "ping it\nnow", contract_id: OFF_LIST, args: { note: "line one\nline two" } } });
  });
});

describe("approval_status", () => {
  const waiting: ToolResult = { status: "waiting", operation_id: "op-1", tool: "pay", approval_id: "apr-1", approval_status: "pending", expires_at: "2026-12-14T12:15:00.000Z" };

  it("looks an approval up by approval_id without waiting by default", async () => {
    const status = vi.fn(async () => waiting);
    const app = await buildApp({ approvals: { status } });
    const { result } = await callTool(app, "approval_status", { approval_id: " apr-1 " });
    expect(status).toHaveBeenCalledWith(CALLER, { approvalId: "apr-1" }, 0);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual(waiting);
    expect(textJson(result)).toEqual(waiting);
  });

  it("looks an auto bridge up by operation_id and waits as long as asked", async () => {
    const submitted: ToolResult = { status: "submitted", operation_id: "op-9", tool: "bridge", mode: "auto", tx_hashes: ["dd".repeat(32)], explorer: [], result: { mint: "pending" } };
    const status = vi.fn(async () => submitted);
    const app = await buildApp({ approvals: { status } });
    const { result } = await callTool(app, "approval_status", { operation_id: "op-9", wait_seconds: 50 });
    expect(status).toHaveBeenCalledWith(CALLER, { operationId: "op-9" }, 50);
    expect(result.structuredContent).toEqual(submitted);
  });

  it("refuses both ids, no id, unknown fields and waits outside 0-50 without calling the service", async () => {
    const status = vi.fn(async () => waiting);
    const app = await buildApp({ approvals: { status } });
    const cases: [unknown, RegExp][] = [
      [{ approval_id: "apr-1", operation_id: "op-1" }, /exactly one of approval_id or operation_id/],
      [{}, /exactly one of approval_id or operation_id/],
      [undefined, /exactly one of approval_id or operation_id/],
      [{ wait_seconds: 5 }, /exactly one/],
      [{ approval_id: "apr-1", wait_seconds: 51 }, /wait_seconds/],
      [{ approval_id: "apr-1", wait_seconds: -1 }, /wait_seconds/],
      [{ approval_id: "apr-1", wait_seconds: 2.5 }, /wait_seconds/],
      [{ approval_id: "apr-1", wait_seconds: "10" }, /wait_seconds/],
      [{ approval_id: "   " }, /approval_id/],
      [{ approval_id: "apr-1", approvalId: "apr-1" }, /approvalId/],
      [{ approval_id: "\u0000" }, /^approval_id: no control characters$/],
      [{ approval_id: "apr\t1" }, /^approval_id: no control characters$/],
      [{ operation_id: "op\u001f1" }, /^operation_id: no control characters$/],
      [{ operation_id: "op\u007f1" }, /^operation_id: no control characters$/],
      [{ approval_id: "apr\u00851" }, /^approval_id: no control characters$/],
    ];
    for (const [args, message] of cases) {
      const { result, response } = await callTool(app, "approval_status", args);
      expect(response?.error).toBeUndefined();
      expect(result.isError).toBe(true);
      const body = textJson(result) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("invalid_request");
      expect(body.error.message).toMatch(message);
    }
    expect(status).not.toHaveBeenCalled();
  });

  it("reports a PeraError such as approval_not_found as an isError result", async () => {
    const status = vi.fn(async () => {
      throw new PeraError("approval_not_found", "No such approval.");
    });
    const app = await buildApp({ approvals: { status } });
    const { result } = await callTool(app, "approval_status", { approval_id: "someone-elses" });
    expect(result.isError).toBe(true);
    expect(textJson(result)).toEqual({ error: { code: "approval_not_found", message: "No such approval." } });
  });

  it("sends progress notifications while it waits when the client asked for them", async () => {
    const status = vi.fn(() => new Promise<ToolResult>((resolve) => setTimeout(() => resolve(waiting), 120)));
    const app = await buildApp({ approvals: { status } }, { progressIntervalMs: 20 });
    const { result, messages, notifications } = await callTool(app, "approval_status", { approval_id: "apr-1", wait_seconds: 50 }, { meta: { progressToken: "p-1" } });
    expect(result.structuredContent).toEqual(waiting);
    const progress = notifications.filter((m) => m.method === "notifications/progress");
    expect(progress.length).toBeGreaterThanOrEqual(2);
    for (const p of progress) expect(p.params).toMatchObject({ progressToken: "p-1", total: 50 });
    const values = progress.map((p) => p.params!.progress as number);
    expect(values).toEqual([...values].sort((a, b) => a - b));
    expect(new Set(values).size).toBe(values.length);
    // Every notification precedes the result on the stream.
    expect(messages.findIndex((m) => m.result !== undefined)).toBe(messages.length - 1);
  });

  it("sends no progress without a progressToken or without a wait", async () => {
    const status = vi.fn(() => new Promise<ToolResult>((resolve) => setTimeout(() => resolve(waiting), 80)));
    const app = await buildApp({ approvals: { status } }, { progressIntervalMs: 10 });
    const noToken = await callTool(app, "approval_status", { approval_id: "apr-1", wait_seconds: 50 });
    expect(noToken.notifications).toEqual([]);
    const noWait = await callTool(app, "approval_status", { approval_id: "apr-1" }, { meta: { progressToken: "p-2" } });
    expect(noWait.notifications).toEqual([]);
    expect(noWait.result.structuredContent).toEqual(waiting);
  });
});

describe("wallet", () => {
  function grantView(grant: Grant<GrantRules>, overrides: Partial<GrantView> = {}): GrantView {
    return {
      id: grant.id,
      status: grant.status,
      endReason: grant.endReason,
      rules: grant.rules,
      rulesHash: grant.rulesHash,
      signerId: grant.signerId,
      expiresAt: grant.expiresAt,
      manageDataTx: grant.manageDataTx,
      createdAt: grant.createdAt,
      recordedAt: grant.recordedAt,
      activatedAt: grant.activatedAt,
      endedAt: grant.endedAt,
      explorer: null,
      ...overrides,
    };
  }

  async function walletOf(app: FastifyInstance) {
    const { result } = await callTool(app, "wallet", {});
    expect(result.isError).toBeUndefined();
    expect(textJson(result)).toEqual(result.structuredContent);
    return result.structuredContent as Record<string, unknown> & {
      balances: Record<string, unknown>[] | null;
      policy: Record<string, unknown>;
      grant: Record<string, unknown> | null;
      notes: string[];
    };
  }

  it("shows the address, balances, the policy in decimals, no grant and ask mode for a new owner", async () => {
    const owner = await tc.createOwner({ usdc: "125000000" });
    const { caller } = await tc.createAgent(owner.userId);
    tc.chain.setTokenBalance(SOROSWAP_TEST_USDC, owner.wallet.address, 25_000_000n);
    const current = vi.fn(async () => null);
    const app = await buildApp({ grants: { current } }, { caller });

    const view = await walletOf(app);
    expect(current).toHaveBeenCalledWith(owner.userId);
    const xlm = String(tc.chain.xlmOf(owner.wallet.address));
    expect(xlm).toBe("100000000000");
    expect(view).toEqual({
      address: owner.wallet.address,
      network: "stellar:testnet",
      explorer: expect.stringContaining(owner.wallet.address),
      account_exists: true,
      balances: [
        { asset: "XLM", kind: "native", contract_id: tc.ctx.registry.xlmSac, amount: "10000", stroops: xlm, decimals: 7 },
        {
          asset: "USDC",
          kind: "classic",
          contract_id: tc.ctx.registry.usdcSac,
          issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
          amount: "12.5",
          stroops: "125000000",
          decimals: 7,
          trustline: true,
        },
        { asset: SOROSWAP_TEST_TOKEN_LABEL, kind: "token", contract_id: SOROSWAP_TEST_USDC, amount: "2.5", stroops: "25000000", decimals: 7 },
      ],
      policy: {
        auto_tools: [],
        caps: [
          { asset: "XLM", contract_id: tc.ctx.registry.xlmSac, per_call: "10", daily: "100" },
          { asset: "USDC", contract_id: tc.ctx.registry.usdcSac, per_call: "1", daily: "5" },
        ],
        write_contracts: [TEST_DEMO_CONTRACT_ID],
        pay_domains: [TEST_DEMO_HOST],
        pay_payees: [],
        bridge_destination: null,
      },
      grant: null,
      mode: "ask",
      runs_without_asking: [],
      mode_reason: "No grant: every call waits for the owner's approval.",
      notes: [],
    });
  });

  it("reports auto mode for a token the active grant names", async () => {
    const owner = await tc.createOwner({ usdc: "10000000" });
    const { caller } = await tc.createAgent(owner.userId);
    const { grant } = await activateTestGrant(tc, owner, { autoTools: ["pay", "swap"], agentTokenHashes: [caller.tokenHash] });
    const app = await buildApp({ grants: { current: async () => grantView(grant) } }, { caller });

    const view = await walletOf(app);
    expect(view.policy.auto_tools).toEqual(["pay", "swap"]);
    expect(view.grant).toEqual({ id: grant.id, status: "active", end_reason: null, expires_at: grant.rules.expiresAt, auto_tools: ["pay", "swap"], includes_this_token: true });
    expect(view.mode).toBe("auto");
    expect(view.runs_without_asking).toEqual(["pay", "swap"]);
    expect(view.mode_reason).toMatch(/pay, swap can run without asking/);
  });

  it("stays in ask mode for a token outside the grant, an expired or ended grant, or no tool auto in both", async () => {
    const owner = await tc.createOwner();
    const { caller } = await tc.createAgent(owner.userId);
    const { caller: other } = await tc.createAgent(owner.userId, { name: "other agent" });
    const { grant } = await activateTestGrant(tc, owner, { autoTools: ["pay"], agentTokenHashes: [other.tokenHash] });
    let view: GrantView = grantView(grant);
    const app = await buildApp({ grants: { current: async () => view } }, { caller });

    let w = await walletOf(app);
    expect(w.grant).toMatchObject({ status: "active", includes_this_token: false });
    expect(w.mode).toBe("ask");
    expect(w.runs_without_asking).toEqual([]);
    expect(w.mode_reason).toMatch(/does not name this assistant's token/);

    const named = { ...grant.rules, agentTokenHashes: [caller.tokenHash] };
    view = grantView(grant, { rules: { ...named, expiresAt: new Date(tc.clock.now() - 1_000).toISOString() } });
    w = await walletOf(app);
    expect(w.mode).toBe("ask");
    expect(w.mode_reason).toMatch(/expired at/);

    view = grantView(grant, { rules: named, status: "ended", endReason: "kill_switch" });
    w = await walletOf(app);
    expect(w.grant).toMatchObject({ status: "ended", end_reason: "kill_switch", includes_this_token: true });
    expect(w.mode).toBe("ask");
    expect(w.mode_reason).toMatch(/ended \(kill_switch\)/);

    view = grantView(grant, { rules: { ...named, autoTools: ["swap"] } });
    w = await walletOf(app);
    expect(w.mode).toBe("ask");
    expect(w.mode_reason).toMatch(/no tool is auto in both/);
  });

  it("answers wallet_missing before the owner opened the dashboard", async () => {
    const { user } = await upsertUser(tc.db, { privyUserId: "did:privy:no-wallet-yet", now: new Date(tc.clock.now()) });
    const { caller } = await tc.createAgent(user.id);
    const app = await buildApp({ grants: { current: async () => null } }, { caller });
    const { result } = await callTool(app, "wallet", {});
    expect(result.isError).toBe(true);
    expect((textJson(result) as { error: { code: string } }).error.code).toBe("wallet_missing");
  });

  it("leaves the Soroswap test token out without SOROSWAP_USDC_ID and notes a token balance it cannot read", async () => {
    const owner = await tc.createOwner();
    const { caller } = await tc.createAgent(owner.userId);
    const unconfigured = await buildApp({ grants: { current: async () => null } }, { caller, env: { SOROSWAP_USDC_ID: undefined } });
    let w = await walletOf(unconfigured);
    expect(w.balances!.map((b) => b.asset)).toEqual(["XLM", "USDC"]);
    expect(w.notes).toEqual([]);

    // A token contract the chain does not know: balance(id) fails, the entry stays with a null amount.
    const unknownToken = StrKey.encodeContract(Buffer.alloc(32, 0x5a));
    const unreadable = await buildApp({ grants: { current: async () => null } }, { caller, env: { SOROSWAP_USDC_ID: unknownToken } });
    w = await walletOf(unreadable);
    expect(w.balances![2]).toEqual({ asset: SOROSWAP_TEST_TOKEN_LABEL, kind: "token", contract_id: unknownToken, amount: null, stroops: null, decimals: 7 });
    expect(w.notes).toEqual([`The ${SOROSWAP_TEST_TOKEN_LABEL} balance could not be read from its contract right now.`]);
  });

  it("shows an unfunded account and turns unreadable balances into a note", async () => {
    const owner = await tc.createOwner({ fund: false });
    const { caller } = await tc.createAgent(owner.userId);
    const app = await buildApp({ grants: { current: async () => null } }, { caller });

    let w = await walletOf(app);
    expect(w.account_exists).toBe(false);
    expect(w.balances!.slice(0, 2)).toMatchObject([
      { asset: "XLM", amount: "0", stroops: "0" },
      { asset: "USDC", amount: "0", stroops: "0", trustline: false },
    ]);
    expect(w.notes).toEqual(["The account does not exist on testnet yet: the owner funds it from the dashboard."]);

    const spy = vi.spyOn(tc.chain, "balances").mockRejectedValueOnce(new PeraError("horizon_error", "Horizon answered 503"));
    try {
      w = await walletOf(app);
    } finally {
      spy.mockRestore();
    }
    expect(w.account_exists).toBeNull();
    expect(w.balances).toBeNull();
    expect(w.notes).toEqual(["Balances are unavailable right now (horizon_error)."]);
    expect(w.policy).toMatchObject({ write_contracts: [TEST_DEMO_CONTRACT_ID] });
  });
});
