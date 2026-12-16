/**
 * A small client over Fastify's inject() for the mock world: every seeding step is an ordinary HTTP
 * request to the real API, so the seeded state is exactly what the dashboard and an assistant would
 * produce. Each exchange can be recorded; the OpenAPI generator turns the recordings into examples.
 */
import type { buildServer } from "@pera/api";

/** The API's Fastify instance (fastify itself is not a dependency of this package). */
export type ApiApp = Awaited<ReturnType<typeof buildServer>>;
/** What inject() answers. */
export type InjectResponse = Awaited<ReturnType<ApiApp["inject"]>>;

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

/** One request and its answer, with the route pattern it was sent to. */
export interface RecordedExchange {
  /** Example name, camelCase (e.g. "firstLogin"). */
  label: string;
  method: HttpMethod;
  /** Fastify route pattern, e.g. /v1/approvals/:id/prepare. */
  route: string;
  /** Path parameters and query parameters as sent. */
  params?: Record<string, string>;
  query?: Record<string, string>;
  /** What the request authenticated with. */
  auth: "identity" | "agent" | "none" | "other";
  requestBody?: unknown;
  /** For /mcp: the JSON-RPC method and, for tools/call, the tool name. */
  rpc?: { method: string; tool?: string };
  status: number;
  contentType: string | null;
  /** Parsed JSON, or the raw text for anything else. */
  body: unknown;
}

export type Recorder = (exchange: RecordedExchange) => void;

export interface RequestOptions {
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  /** Bearer token; null sends no Authorization header. */
  token: string | null;
  /** Example name; leave it out to keep the exchange out of the recording. */
  label?: string;
  /** Statuses the caller expects; anything else throws with the answer, so a broken seed step is loud. */
  expect?: number | readonly number[];
  /** How the token authenticates, for the recording (default: identity for a token, none without). */
  auth?: RecordedExchange["auth"];
  headers?: Record<string, string>;
}

export interface ApiAnswer<T> {
  status: number;
  body: T;
  headers: InjectResponse["headers"];
}

/** The MCP protocol version the client speaks (the SDK answers both eras; this one keeps one result per request). */
export const MCP_PROTOCOL_VERSION = "2025-06-18";

export interface ToolCallAnswer {
  status: number;
  /** structuredContent when the tool returned it, else the JSON of the first text block, else null. */
  result: unknown;
  isError: boolean;
  /** The JSON-RPC error when the call never reached a tool (bad token, rate limit, unknown tool). */
  rpcError: unknown;
}

function fillPath(route: string, params: Record<string, string> = {}): string {
  return route.replace(/:([A-Za-z_]+)/g, (_m, name: string) => {
    const value = params[name];
    if (value === undefined) throw new Error(`mock client: no value for :${name} in ${route}`);
    return encodeURIComponent(value);
  });
}

function parseBody(res: InjectResponse): unknown {
  const type = String(res.headers["content-type"] ?? "");
  if (type.includes("application/json")) {
    try {
      return res.json();
    } catch {
      return res.body;
    }
  }
  return res.body;
}

/** The JSON-RPC messages of an SSE body (data: lines), or the JSON body itself. */
export function rpcMessages(res: Pick<InjectResponse, "body" | "headers">): Record<string, unknown>[] {
  const type = String(res.headers["content-type"] ?? "");
  if (type.includes("text/event-stream")) {
    return res.body
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter((data) => data.length > 0)
      .map((data) => JSON.parse(data) as Record<string, unknown>);
  }
  try {
    const parsed = JSON.parse(res.body) as unknown;
    return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [parsed as Record<string, unknown>];
  } catch {
    return [];
  }
}

export class MockClient {
  private nextRpcId = 1;

  constructor(
    private readonly app: ApiApp,
    private readonly recorder?: Recorder,
  ) {}

  async request<T = unknown>(method: HttpMethod, route: string, opts: RequestOptions): Promise<ApiAnswer<T>> {
    const path = fillPath(route, opts.params);
    const search = opts.query ? `?${new URLSearchParams(opts.query).toString()}` : "";
    const url = `${path}${search}`;
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.token !== null) headers.authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    const res = await this.app.inject({ method, url, headers, ...(opts.body === undefined ? {} : { payload: JSON.stringify(opts.body) }) });
    const body = parseBody(res);
    const expected = opts.expect === undefined ? null : Array.isArray(opts.expect) ? opts.expect : [opts.expect];
    if (expected && !expected.includes(res.statusCode)) {
      throw new Error(`mock client: ${method} ${url} answered ${res.statusCode}, expected ${expected.join(" or ")}: ${res.body.slice(0, 2000)}`);
    }
    if (opts.label !== undefined) {
      this.recorder?.({
        label: opts.label,
        method,
        route,
        ...(opts.params ? { params: opts.params } : {}),
        ...(opts.query ? { query: opts.query } : {}),
        auth: opts.auth ?? (opts.token === null ? "none" : "identity"),
        ...(opts.body === undefined ? {} : { requestBody: opts.body }),
        status: res.statusCode,
        contentType: res.headers["content-type"] === undefined ? null : String(res.headers["content-type"]),
        body,
      });
    }
    return { status: res.statusCode, body: body as T, headers: res.headers };
  }

  /**
   * One JSON-RPC request to POST /mcp with a pat_ token, the way an MCP client sends it (stateless:
   * no initialize needed). Returns the HTTP status and the JSON-RPC response message.
   */
  async rpc(token: string | null, method: string, params: Record<string, unknown>, opts: { label?: string; headers?: Record<string, string> } = {}) {
    const id = this.nextRpcId++;
    const message = { jsonrpc: "2.0", id, method, params };
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      ...opts.headers,
    };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    const res = await this.app.inject({ method: "POST", url: "/mcp", headers, payload: JSON.stringify(message) });
    const messages = rpcMessages(res);
    const response = messages.find((m) => m.id === id) ?? messages.find((m) => "error" in m) ?? null;
    if (opts.label !== undefined) {
      const tool = method === "tools/call" && typeof params.name === "string" ? params.name : undefined;
      this.recorder?.({
        label: opts.label,
        method: "POST",
        route: "/mcp",
        auth: token === null ? "none" : token.startsWith("pat_") ? "agent" : "other",
        requestBody: message,
        rpc: { method, ...(tool ? { tool } : {}) },
        status: res.statusCode,
        contentType: res.headers["content-type"] === undefined ? null : String(res.headers["content-type"]),
        body: response,
      });
    }
    return { status: res.statusCode, response };
  }

  /** tools/call for one tool, as the seeded assistant. */
  async callTool(token: string, name: string, args: Record<string, unknown>, opts: { label?: string } = {}): Promise<ToolCallAnswer> {
    const { status, response } = await this.rpc(token, "tools/call", { name, arguments: args }, opts);
    const result = (response?.result ?? null) as { structuredContent?: unknown; content?: Array<{ type: string; text?: string }>; isError?: boolean } | null;
    if (!result) return { status, result: null, isError: true, rpcError: response?.error ?? response };
    let value: unknown = result.structuredContent ?? null;
    if (value === null) {
      const text = result.content?.find((c) => c.type === "text")?.text;
      if (text !== undefined) {
        try {
          value = JSON.parse(text) as unknown;
        } catch {
          value = text;
        }
      }
    }
    return { status, result: value, isError: result.isError === true, rpcError: null };
  }
}
