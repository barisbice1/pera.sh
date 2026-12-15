import { Client, ProtocolError, type FetchLike } from "@modelcontextprotocol/client";
import { createMcpHandler, InMemoryTransport, McpServer, type ServerContext, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FALLBACK_INSTRUCTIONS, startProxy, Upstream } from "./proxy.js";

const TOKEN = "pat_proxy_test";
const ENDPOINT = new URL("https://pera.test/mcp");
const REMOTE_INSTRUCTIONS = "pera test instructions\nsecond line";

/** Shows `json` in tools/list and accepts anything, like pera's own tools (the pipeline validates). */
const jsonOnly = (json: Record<string, unknown>): StandardSchemaWithJSON<unknown, unknown> => ({
  "~standard": { version: 1, vendor: "test", validate: (value: unknown) => ({ value }), jsonSchema: { input: () => json, output: () => json } },
});

const PAY_INPUT = { type: "object", properties: { reason: { type: "string" }, url: { type: "string" }, client_request_id: { type: "string" } }, required: ["reason", "url"] };
const RESULT_OUTPUT = { type: "object", properties: { status: { type: "string" }, operation_id: { type: "string" } }, required: ["status", "operation_id"] };
const PAY_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

/**
 * network-before: the request never reaches pera. network-after: pera runs it and the answer is lost.
 * hang: no answer until aborted. delay: held until release(), then served. { status }: that HTTP answer.
 */
type Plan = "network-before" | "network-after" | "hang" | "delay" | { status: number; body?: string };

interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | null;
  rpcMethod: string | null;
}

/**
 * An in-process pera /mcp: the SDK's stateless handler behind a fetch function, with a bearer check
 * and scripted failures for tools/call (before pera sees the call, or after it ran and the answer was lost).
 */
function fakeRemote() {
  const runs: Record<string, number> = { pay: 0, approval_status: 0, wallet: 0 };
  const requests: RecordedRequest[] = [];
  const plans: Record<string, Plan[]> = {};
  const hanging: (() => void)[] = [];
  let down = false;
  let notFound = false;
  let initError: string | null = null;
  let payResult: Record<string, unknown> = { status: "pending_approval", operation_id: "op-1", approval_id: "apr-1" };
  let payIsError = false;

  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "pera", version: "9.9.9" }, { capabilities: { tools: {} }, instructions: REMOTE_INSTRUCTIONS });
      server.registerTool(
        "pay",
        { title: "Pay", description: "Pays an x402 resource.", inputSchema: jsonOnly(PAY_INPUT), outputSchema: jsonOnly(RESULT_OUTPUT), annotations: PAY_ANNOTATIONS },
        async (args: unknown) => {
          runs.pay! += 1;
          return { content: [{ type: "text", text: JSON.stringify(payResult) }], structuredContent: { ...payResult, echo: args }, ...(payIsError ? { isError: true } : {}) };
        },
      );
      server.registerTool(
        "approval_status",
        { title: "Approval status", description: "Status.", inputSchema: jsonOnly({ type: "object", properties: { approval_id: { type: "string" } } }), annotations: { readOnlyHint: true, openWorldHint: true } },
        async (_args: unknown, ctx: ServerContext) => {
          runs.approval_status! += 1;
          const progressToken = ctx.mcpReq._meta?.progressToken;
          if (progressToken !== undefined) {
            for (const progress of [15, 30]) await ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken, progress, total: 50, message: "Waiting for the owner." } });
          }
          const result = { status: "waiting", operation_id: "op-1" };
          return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
        },
      );
      server.registerTool("wallet", { title: "Wallet", description: "Wallet.", annotations: { readOnlyHint: true, openWorldHint: true } }, async () => {
        runs.wallet! += 1;
        return { content: [{ type: "text", text: JSON.stringify({ address: "GABC" }) }] };
      });
      return server;
    },
    { legacy: "stateless" },
  );

  const fetch: FetchLike = async (url, init) => {
    const request = new Request(url, init);
    const body = request.method === "POST" ? ((await request.clone().json().catch(() => null)) as { method?: string; id?: number } | null) : null;
    requests.push({ method: request.method, url: request.url, authorization: request.headers.get("authorization"), rpcMethod: body?.method ?? null });
    if (down) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    if (notFound) return new Response("<html>Not Found</html>", { status: 404, headers: { "content-type": "text/html" } });
    if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) {
      return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Missing or invalid agent token.", data: { code: "token_invalid" } }, id: null }), {
        status: 401,
        headers: { "content-type": "application/json", "www-authenticate": 'Bearer realm="pera"' },
      });
    }
    if (initError !== null && body?.method === "initialize") {
      return Response.json({ jsonrpc: "2.0", id: body.id ?? null, error: { code: -32603, message: initError } });
    }
    const plan = body?.method ? plans[body.method]?.shift() : undefined;
    if (plan === "network-before") throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    if (plan === "hang") {
      await new Promise<void>((resolve) => {
        hanging.push(resolve);
        request.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    if (plan === "delay") {
      await new Promise<void>((resolve) => {
        hanging.push(resolve);
        request.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    if (typeof plan === "object") return new Response(plan.body ?? "", { status: plan.status, headers: { "content-type": "application/json" } });
    const response = await handler.fetch(request);
    if (plan === "network-after") {
      // pera ran the call; the answer never arrives.
      await response.text();
      throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    }
    return response;
  };

  return {
    fetch,
    runs,
    requests,
    /** Scripts the next tools/call requests. */
    plan: (...next: Plan[]) => (plans["tools/call"] ??= []).push(...next),
    planFor: (method: string, ...next: Plan[]) => (plans[method] ??= []).push(...next),
    setDown: (value: boolean) => {
      down = value;
    },
    setNotFound: (value: boolean) => {
      notFound = value;
    },
    setInitError: (message: string | null) => {
      initError = message;
    },
    setPayResult: (result: Record<string, unknown>, isError = false) => {
      payResult = result;
      payIsError = isError;
    },
    release: () => hanging.splice(0).forEach((r) => r()),
    close: () => handler.close(),
  };
}

type Remote = ReturnType<typeof fakeRemote>;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function start(opts: { remote?: Remote; token?: string; callTimeoutMs?: number } = {}) {
  const remote = opts.remote ?? fakeRemote();
  const logs: string[] = [];
  const upstream = new Upstream({ endpoint: ENDPOINT, token: opts.token ?? TOKEN, version: "0.0.0-test", fetch: remote.fetch });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = startProxy({ upstream, version: "0.0.0-test", transport: serverSide, log: (m) => logs.push(m), ...(opts.callTimeoutMs ? { callTimeoutMs: opts.callTimeoutMs } : {}) });
  const client = new Client({ name: "test-assistant", version: "1.0.0" });
  await client.connect(clientSide);
  cleanups.push(async () => {
    remote.release();
    await client.close().catch(() => undefined);
    await handle.close().catch(() => undefined);
    await upstream.close();
    await remote.close();
  });
  return { client, remote, logs, upstream };
}

interface CallResult {
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

const call = (client: Client, name: string, args: Record<string, unknown> = {}) =>
  client.request({ method: "tools/call", params: { name, arguments: args } }, { timeout: 10_000 }) as Promise<CallResult>;

const errorOf = (r: CallResult): { code: string; message: string } => (JSON.parse(r.content[0]!.text) as { error: { code: string; message: string } }).error;

describe("pera-mcp proxy", () => {
  it("answers initialize as pera with pera's own instructions", async () => {
    const { client } = await start();
    expect(client.getServerVersion()?.name).toBe("pera");
    expect(client.getServerCapabilities()?.tools).toBeDefined();
    expect(client.getInstructions()).toBe(REMOTE_INSTRUCTIONS);
  });

  it("falls back to built-in instructions when pera is unreachable at start, and connects once it is back", async () => {
    const remote = fakeRemote();
    remote.setDown(true);
    const { client, logs } = await start({ remote });
    expect(client.getInstructions()).toBe(FALLBACK_INSTRUCTIONS);
    expect(logs).toContain("pera-mcp could not reach pera (fetch failed (ECONNREFUSED)). Using the built-in instructions.");
    remote.setDown(false);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["pay", "approval_status", "wallet"]);
  });

  it("forwards tools/list with pera's schemas and annotations", async () => {
    const { client } = await start();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["pay", "approval_status", "wallet"]);
    const pay = tools.find((t) => t.name === "pay")!;
    expect(pay.title).toBe("Pay");
    expect(pay.description).toBe("Pays an x402 resource.");
    expect(pay.annotations).toEqual(PAY_ANNOTATIONS);
    expect(pay.inputSchema).toMatchObject(PAY_INPUT);
    expect(pay.outputSchema).toMatchObject(RESULT_OUTPUT);
    expect(tools.find((t) => t.name === "wallet")!.annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
  });

  it("sends the token as a bearer header on every request, never in the URL", async () => {
    const { client, remote } = await start();
    await client.listTools();
    await call(client, "pay", { reason: "r", url: "https://x.test" });
    expect(remote.requests.length).toBeGreaterThanOrEqual(3);
    for (const r of remote.requests) {
      expect(r.authorization).toBe(`Bearer ${TOKEN}`);
      expect(r.url).toBe(ENDPOINT.href);
    }
  });

  it("forwards a tools/call result unchanged, isError included", async () => {
    const { client, remote } = await start();
    const args = { reason: "  coffee  ", url: "https://x.test", client_request_id: "c-1" };
    const pending = await call(client, "pay", args);
    expect(pending.isError).toBeUndefined();
    expect(pending.structuredContent).toEqual({ status: "pending_approval", operation_id: "op-1", approval_id: "apr-1", echo: args });
    expect(JSON.parse(pending.content[0]!.text)).toEqual({ status: "pending_approval", operation_id: "op-1", approval_id: "apr-1" });

    remote.setPayResult({ status: "denied", operation_id: "op-2" }, true);
    const denied = await call(client, "pay", args);
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent).toMatchObject({ status: "denied", operation_id: "op-2" });
    expect(remote.runs.pay).toBe(2);
  });

  it("passes a JSON-RPC error from pera on as a JSON-RPC error", async () => {
    const { client } = await start();
    const err = await call(client, "transfer_everything").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProtocolError);
    expect((err as ProtocolError).code).toBe(-32602);
    expect((err as ProtocolError).message).toMatch(/transfer_everything/);
  });

  it("forwards pera's progress notifications for a waiting approval_status", async () => {
    const { client } = await start();
    const seen: { progress: number; total?: number; message?: string }[] = [];
    const result = (await client.request(
      { method: "tools/call", params: { name: "approval_status", arguments: { approval_id: "apr-1" } } },
      { timeout: 10_000, onprogress: (p) => seen.push(p) },
    )) as CallResult;
    expect(result.structuredContent).toEqual({ status: "waiting", operation_id: "op-1" });
    expect(seen).toEqual([
      { progress: 15, total: 50, message: "Waiting for the owner." },
      { progress: 30, total: 50, message: "Waiting for the owner." },
    ]);
  });
});

describe("pera-mcp proxy failures", () => {
  it("sends a read-only tool once more after a transport error", async () => {
    const { client, remote, logs } = await start();
    remote.plan("network-before");
    const wallet = await call(client, "wallet");
    expect(wallet.isError).toBeUndefined();
    expect(remote.runs.wallet).toBe(1);

    // The answer was lost after pera ran it: read-only, so asking again is harmless.
    remote.plan("network-after");
    const status = await call(client, "approval_status", { approval_id: "apr-1" });
    expect(status.structuredContent).toEqual({ status: "waiting", operation_id: "op-1" });
    expect(remote.runs.approval_status).toBe(2);
    expect(logs).toContain("approval_status: fetch failed (ECONNRESET); sending it once more (read-only)");
  });

  it("keeps the connection for other calls when one call fails", async () => {
    const { client, remote } = await start();
    remote.plan("delay", "network-before");
    const pay = call(client, "pay", { reason: "r", url: "https://x.test" });
    await vi.waitFor(() => expect(remote.requests.filter((r) => r.rpcMethod === "tools/call")).toHaveLength(1));
    // wallet fails once and is sent again while pay is still in flight on the same connection.
    expect((await call(client, "wallet")).isError).toBeUndefined();
    remote.release();
    expect((await pay).structuredContent).toMatchObject({ status: "pending_approval", operation_id: "op-1" });
    expect(remote.runs).toMatchObject({ pay: 1, wallet: 1 });
    expect(remote.requests.filter((r) => r.rpcMethod === "initialize")).toHaveLength(1);
  });

  it("opens a new connection once the old one has closed", async () => {
    const { client, remote, upstream } = await start();
    const first = await upstream.connect();
    await first.close();
    const second = await upstream.connect();
    expect(second).not.toBe(first);
    expect(second.transport).toBeDefined();
    await second.close();
    const pay = await call(client, "pay", { reason: "r", url: "https://x.test" });
    expect(pay.structuredContent).toMatchObject({ status: "pending_approval" });
    expect(remote.runs.pay).toBe(1);
    expect(remote.requests.filter((r) => r.rpcMethod === "initialize")).toHaveLength(3);
  });

  it("sends a call again when the connection closed before it left, even a write", async () => {
    const { client, remote, logs, upstream } = await start();
    const first = await upstream.connect();
    // The connection closes while pera-mcp is between connect() and the send.
    const connect = upstream.connect.bind(upstream);
    vi.spyOn(upstream, "connect").mockImplementationOnce(async () => {
      await first.close();
      return first;
    });
    const pay = await call(client, "pay", { reason: "r", url: "https://x.test" });
    expect(pay.structuredContent).toMatchObject({ status: "pending_approval" });
    expect(logs).toContain("pay: Not connected; sending it once more (it was not sent)");
    expect(remote.runs.pay).toBe(1);
    expect((await connect()).transport).toBeDefined();
  });

  it("never sends a write again after a transport error, and says the call may have run", async () => {
    const { client, remote } = await start();
    remote.plan("network-after");
    const result = await call(client, "pay", { reason: "r", url: "https://x.test" });
    expect(remote.runs.pay).toBe(1);
    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.code).toBe("outcome_unknown");
    expect(error.message).toMatch(/may have run/);
    expect(error.message).toMatch(/approval_status/);
    expect(error.message).toMatch(/client_request_id/);
  });

  it("treats a 5xx from a proxy in front of pera as a transport error", async () => {
    const { client, remote } = await start();
    remote.plan({ status: 502, body: "<html>bad gateway</html>" });
    expect((await call(client, "wallet")).isError).toBeUndefined();
    expect(remote.runs.wallet).toBe(1);

    remote.plan({ status: 503 });
    const pay = await call(client, "pay", { reason: "r", url: "https://x.test" });
    expect(errorOf(pay)).toMatchObject({ code: "outcome_unknown", message: expect.stringContaining("HTTP 503") });
    expect(remote.runs.pay).toBe(0);
  });

  it("reports pera's rate limit as not run and does not retry it", async () => {
    const { client, remote } = await start();
    const body = JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Rate limit: at most 30 tool calls per 60 s per token. Retry in 12 s.", data: { code: "rate_limited", retry_after_seconds: 12 } },
      id: 3,
    });
    remote.plan({ status: 429, body }, { status: 429, body });
    const wallet = await call(client, "wallet");
    expect(errorOf(wallet)).toEqual({ code: "rate_limited", message: "Rate limit: at most 30 tool calls per 60 s per token. Retry in 12 s. Nothing ran." });
    const pay = await call(client, "pay", { reason: "r", url: "https://x.test" });
    expect(errorOf(pay).code).toBe("rate_limited");
    expect(remote.runs).toEqual({ pay: 0, approval_status: 0, wallet: 0 });
    // Both scripted 429s were used: neither call was sent twice.
    expect(remote.requests.filter((r) => r.rpcMethod === "tools/call")).toHaveLength(2);
  });

  it("reports a refused token without retrying, for calls and for tools/list", async () => {
    const { client, remote, logs } = await start({ token: "pat_revoked" });
    expect(client.getInstructions()).toBe(FALLBACK_INSTRUCTIONS);
    expect(logs).toEqual([
      "pera refused PERA_TOKEN: it is missing, unknown, revoked or expired. Ask the owner for a new agent token in the pera dashboard and update PERA_TOKEN. Using the built-in instructions.",
    ]);
    const pay = await call(client, "pay", { reason: "r", url: "https://x.test" });
    const error = errorOf(pay);
    expect(error.code).toBe("token_invalid");
    expect(error.message).toMatch(/PERA_TOKEN/);
    expect(error.message).toMatch(/Nothing ran/);
    const listed = await client.listTools().catch((e: unknown) => e);
    expect(listed).toBeInstanceOf(ProtocolError);
    expect((listed as ProtocolError).message).toMatch(/PERA_TOKEN/);
    expect(remote.runs.pay).toBe(0);
    expect(remote.requests.every((r) => r.rpcMethod !== "tools/call")).toBe(true);
    expect(logs.join("\n")).not.toContain("pat_revoked");
  });

  it("points at PERA_API_URL when the endpoint is not there", async () => {
    const remote = fakeRemote();
    remote.setNotFound(true);
    const { client, logs } = await start({ remote });
    expect(logs).toEqual(["pera answered HTTP 404. Check PERA_API_URL. Using the built-in instructions."]);
    const wallet = await call(client, "wallet");
    expect(errorOf(wallet)).toEqual({ code: "request_refused", message: "pera answered HTTP 404. Nothing ran. Check PERA_API_URL." });
    expect(remote.requests.filter((r) => r.rpcMethod === "initialize")).toHaveLength(2);
  });

  it("reports a JSON-RPC error in pera's handshake as nothing ran", async () => {
    const remote = fakeRemote();
    remote.setInitError("pera is starting up");
    const { client, logs } = await start({ remote });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/pera is starting up\. Using the built-in instructions\.$/);
    const pay = await call(client, "pay", { reason: "r", url: "https://x.test" });
    expect(errorOf(pay)).toMatchObject({ code: "connect_refused", message: expect.stringMatching(/pera is starting up\. Nothing ran\.$/) });
    expect(remote.runs.pay).toBe(0);
    remote.setInitError(null);
    expect((await call(client, "pay", { reason: "r", url: "https://x.test" })).structuredContent).toMatchObject({ status: "pending_approval" });
  });

  it("asks pera for tools/list once more after a transport error, not twice", async () => {
    const { client, remote, logs } = await start();
    remote.planFor("tools/list", "network-before");
    expect((await client.listTools()).tools).toHaveLength(3);
    expect(logs).toContain("tools/list: fetch failed (ECONNRESET); asking once more");

    remote.planFor("tools/list", { status: 502 }, { status: 502 });
    const listed = await client.listTools().catch((e: unknown) => e);
    expect(listed).toBeInstanceOf(ProtocolError);
    expect((listed as ProtocolError).message).toMatch(/could not reach pera \(HTTP 502/);
    expect(remote.requests.filter((r) => r.rpcMethod === "tools/list")).toHaveLength(4);
  });

  it("says nothing ran when pera cannot be reached before a write is sent", async () => {
    const remote = fakeRemote();
    remote.setDown(true);
    const { client } = await start({ remote });
    const pay = await call(client, "pay", { reason: "r", url: "https://x.test" });
    expect(errorOf(pay)).toMatchObject({ code: "pera_unreachable", message: expect.stringMatching(/not sent, so nothing ran/) });
    const wallet = await call(client, "wallet");
    expect(errorOf(wallet)).toMatchObject({ code: "pera_unreachable", message: expect.stringMatching(/only reads/) });
    const listed = await client.listTools().catch((e: unknown) => e);
    expect((listed as ProtocolError).message).toMatch(/could not reach pera/);
  });

  it("gives up on a call that outlives the time limit", async () => {
    const { client, remote } = await start({ callTimeoutMs: 150 });
    remote.plan("hang");
    const pay = await call(client, "pay", { reason: "r", url: "https://x.test" });
    expect(errorOf(pay).code).toBe("outcome_unknown");
    expect(errorOf(pay).message).toMatch(/REQUEST_TIMEOUT/);

    remote.plan("hang", "hang");
    const wallet = await call(client, "wallet");
    expect(errorOf(wallet).code).toBe("pera_unreachable");
    expect(remote.requests.filter((r) => r.rpcMethod === "tools/call")).toHaveLength(3);
  });
});
