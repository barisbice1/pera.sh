// Adapted from pera-wallet@09cf7f73:apps/mcp-shim/src/index.ts
// Kept: a stdio MCP server that forwards tools/list and tools/call to the remote Streamable HTTP
// endpoint with the agent token as a bearer, holding no keys and no policy. Changed: SDK v2; a call is
// sent again only if it just reads or surely never left (a write that failed in flight may have run);
// one connection serves concurrent calls and a failed request does not tear it down; pera's own errors
// pass through untouched; progress is forwarded; every call has a time limit.
import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type CallToolResult,
  type FetchLike,
  type ListToolsResult,
} from "@modelcontextprotocol/client";
import { ProtocolErrorCode, Server, type ServerContext, type Transport } from "@modelcontextprotocol/server";
import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";

/** Tools that only read: safe to send again after a transport error. Everything else may have run. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(["approval_status", "wallet"]);

/** approval_status waits up to 50 s on pera's side; 120 s leaves room for that and the network. */
export const CALL_TIMEOUT_MS = 120_000;
export const LIST_TIMEOUT_MS = 30_000;
/** How long the opening handshake waits for pera's instructions before using the built-in ones. */
export const STARTUP_WAIT_MS = 10_000;

/** Used when pera cannot be reached at start; pera's own instructions replace them otherwise. */
export const FALLBACK_INSTRUCTIONS = [
  "pera is an ask-first agent wallet on Stellar testnet (no real funds); the owner's key stays with the owner.",
  "sign, write, swap, bridge and pay go through the owner's policy on every call: ask, allow or deny.",
  "pending_approval means the owner approves in the pera dashboard; poll approval_status with the approval_id.",
  "unknown means it may have gone through: do not retry; check approval_status later.",
  "Call wallet first: balances, the policy, and whether this token can run tools without asking.",
].join("\n");

export type Log = (message: string) => void;

export interface UpstreamOptions {
  endpoint: URL;
  token: string;
  /** pera-mcp's own version, sent as MCP clientInfo. */
  version: string;
  /** Replaces global fetch (tests). */
  fetch?: FetchLike;
}

/**
 * The connection to pera's /mcp. pera's endpoint is stateless, so one client serves every call, and a
 * failed request (network error, timeout, 5xx) leaves it usable for the others; it is replaced only
 * once its transport has closed.
 */
export class Upstream {
  private pending: Promise<Client> | null = null;
  private current: Client | null = null;
  private closed = false;

  constructor(private readonly opts: UpstreamOptions) {}

  /** The connected client: opened on first use, and again after a failed attempt or once the old one closed. */
  connect(): Promise<Client> {
    if (this.closed) return Promise.reject(new SdkError(SdkErrorCode.NotConnected, "pera-mcp is shutting down"));
    if (this.current && !this.current.transport) this.drop(this.current);
    if (!this.pending) {
      const connecting = this.open();
      this.pending = connecting;
      connecting.then(
        (client) => {
          if (this.pending === connecting) this.current = client;
        },
        () => {
          if (this.pending === connecting) this.pending = null;
        },
      );
    }
    return this.pending;
  }

  private async open(): Promise<Client> {
    const client = new Client({ name: "pera-mcp", version: this.opts.version }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(this.opts.endpoint, {
      // A static bearer: on 401 the transport fails with UnauthorizedError instead of starting OAuth.
      authProvider: { token: async () => this.opts.token },
      ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
    });
    try {
      await client.connect(transport, { timeout: LIST_TIMEOUT_MS });
    } catch (err) {
      await client.close().catch(() => undefined);
      throw err;
    }
    return client;
  }

  /**
   * pera's server instructions: null when pera sends none or has not answered within waitMs (the
   * connection attempt goes on for the next request). Rejects when the connection fails.
   */
  async instructions(waitMs: number): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), waitMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([this.connect().then((c) => c.getInstructions() ?? null), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Forgets a client whose transport closed, so the next use opens a new connection. */
  drop(client: Client): void {
    if (this.current !== client) return;
    this.current = null;
    this.pending = null;
    void client.close().catch(() => undefined);
  }

  /** Closes the connection for good (the stdio side ended). */
  async close(): Promise<void> {
    this.closed = true;
    const pending = this.pending;
    this.pending = null;
    this.current = null;
    if (pending) await pending.then((c) => c.close()).catch(() => undefined);
  }
}

/** The client can no longer send: its transport is gone (closed, or the request found none). */
const isBroken = (client: Client, err: unknown): boolean =>
  !client.transport || (err instanceof SdkError && (err.code === SdkErrorCode.ConnectionClosed || err.code === SdkErrorCode.NotConnected));

/** How a forwarded request failed. */
type Failure =
  /** pera answered with a JSON-RPC error: passed on as it is. */
  | { kind: "protocol"; error: ProtocolError }
  /** pera (or the HTTP layer in front of it) refused the request before running it: 401, 429, other 4xx. */
  | { kind: "refused"; code: string; message: string; advice: string }
  /** No answer: network error, timeout, 5xx, a broken stream. A write may have run. */
  | { kind: "transport"; reason: string };

const clip = (s: string, max = 300): string => (s.length > max ? `${s.slice(0, max)}…` : s);
/** Ends a message from elsewhere with a full stop, so advice can follow it. */
const sentence = (s: string): string => (/[.!?…]$/.test(s) ? s : `${s}.`);

/** The message and pera code of a JSON-RPC error body (pera's /mcp refusals carry error.data.code). */
function rpcErrorBody(text: unknown): { code?: string; message?: string } {
  if (typeof text !== "string" || text.length === 0) return {};
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown; data?: { code?: unknown } } };
    const message = typeof body.error?.message === "string" ? body.error.message : undefined;
    const code = typeof body.error?.data?.code === "string" ? body.error.data.code : undefined;
    return { ...(code ? { code } : {}), ...(message ? { message } : {}) };
  } catch {
    return {};
  }
}

const TOKEN_REFUSED = "pera refused PERA_TOKEN: it is missing, unknown, revoked or expired.";
const NEW_TOKEN_ADVICE = " Ask the owner for a new agent token in the pera dashboard and update PERA_TOKEN.";

function classify(err: unknown): Failure {
  if (err instanceof ProtocolError) return { kind: "protocol", error: err };
  // A static bearer has no refresh: the transport reports a 401 as UnauthorizedError.
  if (err instanceof UnauthorizedError) return { kind: "refused", code: "token_invalid", message: TOKEN_REFUSED, advice: NEW_TOKEN_ADVICE };
  if (err instanceof SdkHttpError) {
    const status = err.status;
    if (status >= 400 && status < 500) {
      const body = rpcErrorBody(err.data.text);
      const code = body.code ?? (status === 401 ? "token_invalid" : status === 429 ? "rate_limited" : "request_refused");
      const message = sentence(clip(body.message ?? (status === 401 ? TOKEN_REFUSED : `pera answered HTTP ${status}.`)));
      const advice = status === 401 ? NEW_TOKEN_ADVICE : status === 404 || status === 405 ? " Check PERA_API_URL." : "";
      return { kind: "refused", code, message, advice };
    }
    return { kind: "transport", reason: `HTTP ${status}${err.statusText ? ` ${err.statusText}` : ""}` };
  }
  if (err instanceof SdkError) return { kind: "transport", reason: clip(`${err.code}: ${err.message}`) };
  if (err instanceof Error) {
    const cause = (err as { cause?: { code?: unknown } }).cause?.code;
    return { kind: "transport", reason: clip(typeof cause === "string" ? `${err.message} (${cause})` : err.message) };
  }
  return { kind: "transport", reason: "unknown error" };
}

/** One line for logs and tools/list errors; never contains the token. */
function describeFailure(failure: Failure): string {
  if (failure.kind === "protocol") return sentence(clip(failure.error.message));
  if (failure.kind === "refused") return `${failure.message}${failure.advice}`;
  return `pera-mcp could not reach pera (${failure.reason}).`;
}

const errorResult = (code: string, message: string): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ error: { code, message } }) }],
  isError: true,
});

/** A failed call as an isError result the assistant can act on. `sent`: the request may have reached pera. */
function failureResult(tool: string, failure: Exclude<Failure, { kind: "protocol" }>, sent: boolean): CallToolResult {
  if (failure.kind === "refused") return errorResult(failure.code, `${failure.message} Nothing ran.${failure.advice}`);
  if (!sent || READ_ONLY_TOOLS.has(tool)) {
    const what = READ_ONLY_TOOLS.has(tool) ? `${tool} only reads, so nothing changed` : `the ${tool} call was not sent, so nothing ran`;
    return errorResult("pera_unreachable", `pera-mcp could not reach pera (${failure.reason}); ${what}. Try again shortly.`);
  }
  return errorResult(
    "outcome_unknown",
    `The connection to pera failed before ${tool} answered (${failure.reason}). The call may have run. Do not repeat it blindly: ` +
      "check approval_status if you have an approval_id or operation_id; if you sent a client_request_id, repeating the call with the same one returns the first outcome instead of running it again; otherwise ask the owner to check the pera dashboard.",
  );
}

export interface ProxyServerOptions {
  upstream: Upstream;
  version: string;
  instructions?: string | null;
  callTimeoutMs?: number;
  log?: Log;
}

/** The stdio-facing server: tools/list and tools/call, both forwarded to pera. */
export function createProxyServer(opts: ProxyServerOptions): Server {
  const { upstream } = opts;
  const callTimeoutMs = opts.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const log: Log = opts.log ?? (() => undefined);
  const server = new Server({ name: "pera", version: opts.version }, { capabilities: { tools: {} }, instructions: opts.instructions ?? FALLBACK_INSTRUCTIONS });

  server.setRequestHandler("tools/list", async (_request, ctx: ServerContext): Promise<ListToolsResult> => {
    for (let attempt = 1; ; attempt++) {
      let client: Client | null = null;
      try {
        client = await upstream.connect();
        const { tools } = await client.listTools(undefined, { signal: ctx.mcpReq.signal, timeout: LIST_TIMEOUT_MS, cacheMode: "refresh" });
        return { tools };
      } catch (err) {
        if (client && isBroken(client, err)) upstream.drop(client);
        const failure = classify(err);
        if (failure.kind === "protocol") throw failure.error;
        if (failure.kind === "transport" && attempt === 1 && !ctx.mcpReq.signal.aborted) {
          log(`tools/list: ${failure.reason}; asking once more`);
          continue;
        }
        throw new ProtocolError(ProtocolErrorCode.InternalError, describeFailure(failure));
      }
    }
  });

  server.setRequestHandler("tools/call", async (request, ctx: ServerContext): Promise<CallToolResult> => {
    const { name } = request.params;
    const readOnly = READ_ONLY_TOOLS.has(name);
    const progressToken = request.params._meta?.progressToken;
    const params = { name, ...(request.params.arguments !== undefined ? { arguments: request.params.arguments } : {}) };
    let last: { failure: Exclude<Failure, { kind: "protocol" }>; sent: boolean } | null = null;

    // At most two attempts. A second one only if the call just reads or the first surely never left.
    for (let attempt = 1; attempt <= 2; attempt++) {
      let client: Client;
      try {
        client = await upstream.connect();
      } catch (err) {
        const failure = classify(err);
        // A JSON-RPC error in the handshake is about pera-mcp's connection, not this call.
        last = { failure: failure.kind === "protocol" ? { kind: "refused", code: "connect_refused", message: sentence(clip(failure.error.message)), advice: "" } : failure, sent: false };
        if (failure.kind !== "transport" || ctx.mcpReq.signal.aborted) break;
        if (attempt === 1) log(`${name}: ${failure.reason}; connecting once more (the call was not sent)`);
        continue;
      }
      // Read in the same tick as the send: without a transport the SDK rejects before writing anything.
      const live = client.transport !== undefined;
      try {
        const result = await client.request(
          { method: "tools/call", params },
          {
            timeout: callTimeoutMs,
            maxTotalTimeout: callTimeoutMs,
            signal: ctx.mcpReq.signal,
            ...(progressToken !== undefined
              ? {
                  onprogress: (p: { progress: number; total?: number; message?: string }) => {
                    ctx.mcpReq.notify({ method: "notifications/progress", params: { ...p, progressToken } }).catch(() => undefined);
                  },
                }
              : {}),
          },
        );
        return result as CallToolResult;
      } catch (err) {
        if (isBroken(client, err)) upstream.drop(client);
        const failure = classify(err);
        if (failure.kind === "protocol") throw failure.error;
        // Not connected is raised before anything is written; every other failure may follow the send.
        const sent = live && !(err instanceof SdkError && err.code === SdkErrorCode.NotConnected);
        last = { failure, sent };
        if (failure.kind !== "transport" || ctx.mcpReq.signal.aborted) break;
        const again = attempt === 1 && (readOnly || !sent);
        log(`${name}: ${failure.reason}${again ? `; sending it once more (${readOnly ? "read-only" : "it was not sent"})` : ""}`);
        if (!again) break;
      }
    }
    return failureResult(name, last!.failure, last!.sent);
  });

  return server;
}

export interface StartProxyOptions extends Omit<ProxyServerOptions, "instructions"> {
  /** Default: this process's stdin and stdout. */
  transport?: Transport;
}

/** Serves the proxy over stdio. The opening handshake waits briefly for pera's instructions. */
export function startProxy(opts: StartProxyOptions): StdioServerHandle {
  const log: Log = opts.log ?? (() => undefined);
  return serveStdio(
    async () => {
      let instructions: string | null = null;
      try {
        instructions = await opts.upstream.instructions(STARTUP_WAIT_MS);
        if (instructions === null) log("pera sent no instructions in time; using the built-in ones");
      } catch (err) {
        log(`${describeFailure(classify(err))} Using the built-in instructions.`);
      }
      return createProxyServer({ ...opts, instructions });
    },
    { ...(opts.transport ? { transport: opts.transport } : {}), onerror: (err) => log(`stdio: ${err.message}`) },
  );
}
