/**
 * docs/openapi.json from the route schemas and the captured examples. Request parameters and bodies
 * come from DASHBOARD_ROUTES' zod schemas (z.toJSONSchema), response schemas from the zod schemas
 * that exist (policy, grant rules, approvals, MCP tool results and wallet), every other response body
 * from its captured examples. The events routes and /mcp are not in DASHBOARD_ROUTES and are
 * described here from apps/api/src/routes/events.ts and mcp/route.ts.
 */
import { GRANT_END_REASONS, GRANT_STATUSES, TERMINAL_APPROVAL_STATUSES } from "@pera/db";
import { GrantRulesSchema, PolicySchema } from "@pera/policy";
import { z } from "zod";
import { MCP_PROTOCOL_VERSION, type RecordedExchange } from "../dev-mock/client";
import { DEFAULT_DEV_MOCK_PORT } from "../dev-mock/server";
import {
  APPROVAL_MAX_WAIT_SECONDS,
  ApprovalCardSchema,
  ApprovalListSchema,
  ApprovalViewSchema,
  CardItemSchema,
  DASHBOARD_ROUTES,
  DecodedEffectsSchema,
  encodeEventCursor,
  EVENT_TYPES,
  HEARTBEAT_MS,
  JsonValueSchema,
  MAX_EVENTS_PAGE,
  MAX_REPLAY,
  MCP_CALLS_PER_WINDOW,
  MCP_MAX_CONCURRENT,
  MCP_SERVER_INFO,
  MCP_WINDOW_MS,
  PrepareResultSchema,
  RequestFactsSchema,
  SignaturesResultSchema,
  SigningRequestSchema,
  TICKET_TTL_MS,
  ToolResultSchema,
  WalletViewSchema,
  type EventType,
  type RouteSpec,
} from "../dev-mock/internals";
import type { Capture } from "./capture";
import { codesFor, ERROR_RULES } from "./errors";

type Json = Record<string, unknown>;

/** Response bodies with a zod schema; the generator also checks every captured example against them. */
export const PolicyViewSchema = z.strictObject({ version: z.number().int().min(0), policy: PolicySchema });
export const PublicGrantViewSchema = z.strictObject({
  rules: GrantRulesSchema,
  rulesHash: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.enum(GRANT_STATUSES),
  manageDataTx: z.string().nullable(),
  explorer: z.string().nullable(),
});

export const RESPONSE_SCHEMAS: Readonly<Record<string, { ref: string; schema: z.ZodType }>> = {
  "GET /v1/policy": { ref: "PolicyView", schema: PolicyViewSchema },
  "PUT /v1/policy": { ref: "PolicyView", schema: PolicyViewSchema },
  "GET /v1/public/grants/:hash": { ref: "PublicGrantView", schema: PublicGrantViewSchema },
  "GET /v1/approvals": { ref: "ApprovalList", schema: ApprovalListSchema },
  "GET /v1/approvals/:id": { ref: "ApprovalView", schema: ApprovalViewSchema },
  "POST /v1/approvals/:id/prepare": { ref: "PrepareResult", schema: PrepareResultSchema },
  "POST /v1/approvals/:id/signatures": { ref: "SignaturesResult", schema: SignaturesResultSchema },
  "POST /v1/approvals/:id/reject": { ref: "ApprovalView", schema: ApprovalViewSchema },
};

/** zod → JSON Schema 2020-12 (OpenAPI 3.1's dialect), without the $schema line. */
export function jsonSchema(schema: z.ZodType, io: "input" | "output" = "input"): Json {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { io, target: "draft-2020-12", unrepresentable: "any" }) as Json;
  return rest;
}

/**
 * Response components converted from zod as one set ("output" side), so a schema nested in another
 * is a $ref to its own component, never a copy: an approval's card, the card's effects and facts.
 */
const ZOD_COMPONENTS: Readonly<Record<string, z.ZodType>> = {
  JsonValue: JsonValueSchema,
  CardItem: CardItemSchema,
  DecodedEffects: DecodedEffectsSchema,
  RequestFacts: RequestFactsSchema,
  SigningRequest: SigningRequestSchema,
  ToolResult: ToolResultSchema,
  ApprovalCard: ApprovalCardSchema,
  ApprovalView: ApprovalViewSchema,
  ApprovalList: ApprovalListSchema,
  PrepareResult: PrepareResultSchema,
  SignaturesResult: SignaturesResultSchema,
};

function zodComponents(): Record<string, Json> {
  const registry = z.registry<{ id?: string }>();
  for (const [id, schema] of Object.entries(ZOD_COMPONENTS)) registry.add(schema, { id });
  const { schemas } = z.toJSONSchema(registry, { io: "output", target: "draft-2020-12", unrepresentable: "any", uri: (id) => `#/components/schemas/${id}` });
  // zod files a recursive schema that has no name under "__shared", behind a $ref OpenAPI cannot follow.
  if ("__shared" in schemas) throw new Error("openapi: a recursive response schema has no component name: add it to ZOD_COMPONENTS");
  return Object.fromEntries(
    Object.entries(schemas).map(([id, converted]) => {
      const { $schema: _dialect, $id: _id, ...rest } = converted as Json;
      return [id, rest];
    }),
  );
}

const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const responseRef = (name: string): Json => ({ $ref: `#/components/responses/${name}` });

/** Fastify's :id → OpenAPI's {id}. */
export const openApiPath = (path: string): string => path.replace(/:([A-Za-z_]+)/g, "{$1}");

const pascal = (s: string): string =>
  s
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join("");

/** GET /v1/approvals/:id → getApprovalsById. */
export function operationIdOf(method: string, path: string): string {
  const parts = path
    .split("/")
    .filter((p) => p && p !== "v1")
    .map((p) => (p.startsWith(":") ? `By${pascal(p.slice(1))}` : pascal(p)));
  return method.toLowerCase() + parts.join("");
}

const tagOf = (path: string): string => {
  const first = path.split("/").filter((p) => p && p !== "v1")[0] ?? "";
  return first === "public" ? "grants" : first;
};

const humanize = (label: string): string => {
  const words = label.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return words[0]!.toUpperCase() + words.slice(1);
};

/** Examples keyed by label (unique within one map). */
function examplesOf<T>(items: readonly T[], label: (item: T) => string, value: (item: T) => unknown): Json | undefined {
  if (items.length === 0) return undefined;
  const out: Json = {};
  for (const item of items) {
    let key = label(item);
    for (let i = 2; key in out; i++) key = `${label(item)}${i}`;
    out[key] = { summary: humanize(label(item)), value: value(item) };
  }
  return out;
}

const STATUS_TEXT: Record<number, string> = { 200: "OK", 201: "Created", 400: "Bad request", 401: "Unauthorized", 403: "Forbidden", 404: "Not found", 405: "Method not allowed", 409: "Conflict" };

// ── Errors ────────────────────────────────────────────────────────────────

const GENERIC_ERRORS: Record<number, { name: string; text: string }> = {
  400: { name: "BadRequest", text: "The request does not fit: invalid_request (zod issues in details) or a code below." },
  401: { name: "Unauthorized", text: "The Privy identity token is missing, invalid or expired: refresh it and retry." },
  403: { name: "Forbidden", text: "An agent token (pat_) was sent to /v1: the dashboard API takes the owner's identity token only." },
  404: { name: "NotFound", text: "Nothing with this id belongs to the owner (a well-formed id nobody owns is a 404, never a 400), or no such route." },
  409: { name: "Conflict", text: "The wallet, the card, the grant or the chain moved: read it again, then retry." },
};

function errorResponseDescription(status: number, table: Record<string, number>): string {
  const generic = GENERIC_ERRORS[status];
  const codes = codesFor(table, status);
  return `${generic ? generic.text : (STATUS_TEXT[status] ?? `HTTP ${status}`)}${codes.length > 0 ? ` Codes with this status: ${codes.join(", ")}.` : ""}`;
}

function errorComponents(table: Record<string, number>, examples: Map<number, RecordedExchange[]>): Json {
  const responses: Json = {};
  for (const [status, { name }] of Object.entries(GENERIC_ERRORS)) {
    const s = Number(status);
    const content: Json = { schema: ref("Error") };
    const ex = examplesOf(examples.get(s) ?? [], (e) => e.label, (e) => e.body);
    if (ex) content.examples = ex;
    responses[name] = { description: errorResponseDescription(s, table), content: { "application/json": content } };
  }
  const others = [...new Set(Object.values(table))].filter((s) => !(s in GENERIC_ERRORS)).sort((a, b) => a - b);
  responses.Error = {
    description: [
      "Any other error, in the same envelope; x-pera-error-codes maps every code to its status.",
      ...others.map((s) => `${s}: ${codesFor(table, s).join(", ")}.`),
      "504 means the outcome is not known yet: send the same signed transaction again or check later; never sign anew.",
    ].join("\n\n"),
    content: { "application/json": { schema: ref("Error") } },
  };
  return responses;
}

function genericErrorStatuses(spec: RouteSpec): number[] {
  const statuses = spec.auth === "dashboard" ? [400, 401, 403] : [400];
  if (spec.params) statuses.push(404);
  if (spec.method !== "GET" && spec.auth === "dashboard") statuses.push(409);
  return statuses;
}

/** Responses of one operation: captured ones with their examples, the generic errors by reference, default. */
function responsesFor(key: string, exchanges: readonly RecordedExchange[], generic: readonly number[], table: Record<string, number>, successSchema?: string): Json {
  const responses: Json = {};
  const byStatus = new Map<number, RecordedExchange[]>();
  for (const e of exchanges) byStatus.set(e.status, [...(byStatus.get(e.status) ?? []), e]);
  const success = successSchema ?? RESPONSE_SCHEMAS[key]?.ref;
  for (const [status, list] of [...byStatus.entries()].sort(([a], [b]) => a - b)) {
    const content: Json = {};
    if (status >= 400) content.schema = ref("Error");
    else if (success) content.schema = ref(success);
    content.examples = examplesOf(list, (e) => e.label, (e) => e.body);
    responses[String(status)] = {
      description: status >= 400 ? errorResponseDescription(status, table) : (STATUS_TEXT[status] ?? `HTTP ${status}`),
      content: { "application/json": content },
    };
  }
  for (const status of generic) if (!(String(status) in responses)) responses[String(status)] = responseRef(GENERIC_ERRORS[status]!.name);
  responses.default = responseRef("Error");
  return responses;
}

// ── /v1 routes from DASHBOARD_ROUTES ──────────────────────────────────────

/** A query value as its schema reads it: OpenAPI examples hold the parsed value, not the raw text. */
function queryValue(raw: unknown, schema: Json): unknown {
  if (typeof raw !== "string") return raw;
  if ((schema.type === "integer" || schema.type === "number") && /^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  if (schema.type === "boolean" && (raw === "true" || raw === "false")) return raw === "true";
  return raw;
}

/** A body the route's schema refused (400 invalid_request) is no example of a request; its error response still is. */
const refusedBySchema = (e: RecordedExchange): boolean => e.status === 400 && (e.body as { error?: { code?: string } } | null)?.error?.code === "invalid_request";

function parametersOf(where: "path" | "query", schema: z.ZodType | undefined, exchanges: readonly RecordedExchange[]): Json[] {
  if (!schema) return [];
  const json = jsonSchema(schema);
  const properties = (json.properties ?? {}) as Record<string, Json>;
  const required = new Set((json.required as string[] | undefined) ?? []);
  return Object.entries(properties).map(([name, property]) => {
    const { description, ...rest } = property;
    const param: Json = { name, in: where, required: where === "path" || required.has(name), schema: rest };
    if (typeof description === "string") param.description = description;
    if (where === "query") {
      const ex = examplesOf(
        exchanges.filter((e) => e.query?.[name] !== undefined),
        (e) => e.label,
        (e) => queryValue(e.query![name], rest),
      );
      if (ex) param.examples = ex;
    }
    return param;
  });
}

function routeOperation(spec: RouteSpec, exchanges: readonly RecordedExchange[], table: Record<string, number>): Json {
  const key = `${spec.method} ${spec.path}`;
  const op: Json = {
    tags: [tagOf(spec.path)],
    operationId: operationIdOf(spec.method, spec.path),
    summary: spec.summary,
    security: spec.auth === "dashboard" ? [{ privyIdentityToken: [] }] : [],
  };
  const parameters = [...parametersOf("path", spec.params, exchanges), ...parametersOf("query", spec.query, exchanges)];
  if (parameters.length > 0) op.parameters = parameters;
  if (spec.body) {
    const content: Json = { schema: jsonSchema(spec.body) };
    const ex = examplesOf(
      exchanges.filter((e) => e.requestBody !== undefined && !refusedBySchema(e)),
      (e) => e.label,
      (e) => e.requestBody,
    );
    if (ex) content.examples = ex;
    op.requestBody = { required: true, content: { "application/json": content } };
  }
  op.responses = responsesFor(key, exchanges, genericErrorStatuses(spec), table);
  return op;
}

// ── Events ────────────────────────────────────────────────────────────────

const EVENT_DESCRIPTIONS: Record<EventType, string> = {
  "approval.requested": "A card waits for the owner: a new one, or one back to pending because a step must be built again. payload: approvalId, operationId, tool, title.",
  "approval.resolved": `A card was decided. payload: approvalId, operationId, tool, status (${TERMINAL_APPROVAL_STATUSES.join(", ")}).`,
  "operation.succeeded": "A tool call finished, asked or auto (an auto bridge reports submitted until the mint). payload: operationId, tool, mode, status, txHashes, approvalId when asked.",
  "grant.recorded": "The owner's grant record landed on chain. payload: grantId, rulesHash, manageDataTx, expiresAt.",
  "grant.activated": "The grant is active: calls inside its rules run without asking. payload: grantId, expiresAt.",
  "grant.ended": `A grant ended. payload: grantId, reason (${GRANT_END_REASONS.join(", ")}).`,
  "bridge.burned": "A bridge's burn landed on Stellar; the mint on Base Sepolia follows. payload: operationId, burnTx, amount, evmAddress.",
  "bridge.minted": "The relayer minted on Base Sepolia (status minted, mintTx) or gave up (status failed, error; the USDC stays burned). payload: operationId, status, mintTx, evmAddress, amount, error.",
  "wallet.funded": "Friendbot funded the wallet. payload: address.",
  "wallet.other_chain": "GET /v1/me found a Privy wallet of the owner on another chain. payload: walletId, chainType, address.",
};

interface StreamEventValue {
  id: string;
  type: string;
  ts: string;
  payload: unknown;
}

const sseFrame = (id: string, event: string, data: unknown): string => `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function eventsPaths(capture: Capture, find: (method: string, route: string) => RecordedExchange[], table: Record<string, number>): Json {
  const identity = [{ privyIdentityToken: [] }];
  const list = find("GET", "/v1/events");
  const ticket = find("POST", "/v1/events/ticket");
  const stream = find("GET", "/v1/events/stream");
  const cursorParam = (description: string, examples: readonly RecordedExchange[]): Json => {
    const param: Json = { name: "cursor", in: "query", required: false, description, schema: { type: "string", minLength: 1, maxLength: 64_000 } };
    const ex = examplesOf(
      examples.filter((e) => e.query?.cursor !== undefined && e.status < 400),
      (e) => e.label,
      (e) => e.query!.cursor,
    );
    if (ex) param.examples = ex;
    return param;
  };

  // One example frame per event type the capture produced, and the replay as the stream sent it.
  const everything = capture.exchanges.find((e) => e.label === "_allEvents")?.body as { items: StreamEventValue[] } | undefined;
  const firstOfType = new Map<string, StreamEventValue>();
  for (const e of everything?.items ?? []) if (!firstOfType.has(e.type)) firstOfType.set(e.type, e);
  const streamExamples: Json = {
    replay: {
      summary: "Opened with a cursor: the missed events, then live ones",
      value: `: connected\n\n${capture.stream.map((f) => sseFrame(f.id, f.event, f.data)).join("")}`,
    },
  };
  for (const type of EVENT_TYPES) {
    const e = firstOfType.get(type);
    if (e) streamExamples[type] = { summary: EVENT_DESCRIPTIONS[type].split(". payload")[0], value: sseFrame(encodeEventCursor({ ts: e.ts, ids: [e.id] }), e.type, e) };
  }

  return {
    "/v1/events": {
      get: {
        tags: ["events"],
        operationId: "getEvents",
        summary: "The owner's events: the latest ones, or those after a cursor (oldest first)",
        description:
          "Without a cursor: the latest events. With one: the events after it, oldest first. nextCursor is the point after the last event returned (the cursor sent when there is nothing new); SSE event ids are the same kind of cursor, so a page and the stream can hand over to each other.",
        security: identity,
        parameters: [
          cursorParam("A nextCursor from an earlier page, or the id of the last SSE event, passed back unchanged (opaque).", list),
          { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: MAX_EVENTS_PAGE } },
        ],
        responses: responsesFor("GET /v1/events", list, [400, 401, 403], table, "EventsPage"),
      },
    },
    "/v1/events/ticket": {
      post: {
        tags: ["events"],
        operationId: "postEventsTicket",
        summary: `A one-use ticket (${TICKET_TTL_MS / 1000} s) for GET /v1/events/stream`,
        description: "EventSource cannot send an Authorization header and tokens never travel in a query string: the dashboard asks for a ticket with its identity token, then opens the stream with it. Answered with Cache-Control: no-store.",
        security: identity,
        responses: responsesFor("POST /v1/events/ticket", ticket, [401, 403], table, "EventTicket"),
      },
    },
    "/v1/events/stream": {
      get: {
        tags: ["events"],
        operationId: "getEventsStream",
        summary: "Server-sent events: the owner's events as they happen",
        description: [
          `Opened with a ticket from POST /v1/events/ticket (works once, within ${TICKET_TTL_MS / 1000} s); no Authorization header. With cursor, the events after it are replayed first, then live ones; without, only live ones.`,
          "Each event is `id: <cursor>`, `event: <type>`, `data: <the event as JSON>` (id, type, ts, payload, as in GET /v1/events). To reconnect, get a new ticket and pass the last id as cursor: nothing is lost.",
          `A \`: ping\` comment every ${HEARTBEAT_MS / 1000} s keeps proxies from closing the stream. A connection replays at most ${MAX_REPLAY} events, and a reader that falls too far behind is cut off; both reconnect from their last id. CORS answers only DASHBOARD_ORIGINS.`,
          "Event types:",
          ...EVENT_TYPES.map((t) => `- \`${t}\`: ${EVENT_DESCRIPTIONS[t]}`),
        ].join("\n\n"),
        security: [],
        parameters: [
          { name: "ticket", in: "query", required: true, description: "The one-use ticket.", schema: { type: "string" } },
          cursorParam("Resume after this point: the id of the last event received, or a nextCursor.", []),
        ],
        responses: {
          200: { description: "The stream (text/event-stream). It stays open until the client leaves or the server shuts down.", content: { "text/event-stream": { schema: { type: "string" }, examples: streamExamples } } },
          ...responsesFor("GET /v1/events/stream", stream, [400], table),
        },
      },
    },
  };
}

// ── /mcp ──────────────────────────────────────────────────────────────────

function mcpPath(capture: Capture, find: (method: string, route: string) => RecordedExchange[]): Json {
  const posts = find("POST", "/mcp");
  const ok = posts.filter((e) => e.status === 200);
  const refused = (status: number) => posts.filter((e) => e.status === status);
  const sse = (message: unknown) => capture.mcpFraming.replace("data: {…}", `data: ${JSON.stringify(message)}`);
  // A refusal comes in the /v1 envelope when Fastify refuses the body before the route, else as JSON-RPC.
  const envelopeOrRpc: Json = { oneOf: [ref("Error"), ref("JsonRpcErrorBody")] };
  const refusal = (status: number, description: string, schema: Json, extra: Json = {}): Json => {
    const content: Json = { schema };
    const ex = examplesOf(refused(status), (e) => e.label, (e) => e.body);
    if (ex) content.examples = ex;
    return { description, ...extra, content: { "application/json": content } };
  };
  const rpcErrorResponse = (status: number, description: string, extra: Json = {}): Json => refusal(status, description, ref("JsonRpcErrorBody"), extra);
  const notAllowed = find("GET", "/mcp");
  const methodNotAllowed = (method: "get" | "delete"): Json => ({
    tags: ["mcp"],
    operationId: `${method}Mcp`,
    summary: "Not served: the endpoint is stateless and takes POST only",
    security: [],
    responses: {
      405: {
        description: "Method not allowed (Allow: POST).",
        headers: { Allow: { schema: { type: "string", const: "POST" } } },
        content: { "application/json": { schema: ref("JsonRpcErrorBody"), ...(notAllowed.length > 0 ? { examples: examplesOf(notAllowed, (e) => e.label, (e) => e.body) } : {}) } },
      },
    },
  });

  return {
    "/mcp": {
      post: {
        tags: ["mcp"],
        operationId: "postMcp",
        summary: "MCP for assistants: JSON-RPC 2.0 over Streamable HTTP, stateless",
        description: [
          `The Model Context Protocol server "${MCP_SERVER_INFO.name}" ${MCP_SERVER_INFO.version}. Stateless Streamable HTTP: every request is a JSON-RPC 2.0 message (or batch) POSTed here, no session and no initialize needed first; both protocol eras are answered (send MCP-Protocol-Version, e.g. ${MCP_PROTOCOL_VERSION}). Send \`Content-Type: application/json\` and \`Accept: application/json, text/event-stream\` (on the revisions up to 2025-11-25 both types, else 406).`,
          "JSON-RPC answers come as a text/event-stream (200) with one `message` event per JSON-RPC response, JSON-RPC errors included (an unknown tool is an error message in that stream, and so is an unknown method up to 2025-11-25; on 2026-07-28 an unknown method is a 404); a submit can stay silent for about 90 s, so the stream carries keep-alive comments meanwhile. A notification (no id) gets 202 with no body.",
          "Tools: sign, write, swap, bridge and pay go through the owner's policy and answer with a ToolResult (result.structuredContent, schema #/components/schemas/ToolResult): succeeded, submitted, pending_approval (with approval_id and approve_url), denied, failed and so on; never a JSON-RPC error for a policy outcome. " +
            `approval_status follows a call that went to the owner (waits up to ${APPROVAL_MAX_WAIT_SECONDS} s with wait_seconds); wallet answers #/components/schemas/WalletView. tools/list carries each tool's input schema.`,
          "Authorization: `Bearer pat_…`, an agent token from POST /v1/agent-tokens; a Privy identity token is refused here (401 token_invalid). A browser request is refused unless its Origin is one of DASHBOARD_ORIGINS; clients without Origin (CLIs) pass.",
          `Limits per token: ${MCP_CALLS_PER_WINDOW} tools/call per ${MCP_WINDOW_MS / 1000} s and ${MCP_MAX_CONCURRENT} in flight (429 rate_limited, Retry-After); a batch with more tools/call than may run at once is 400 batch_too_large.`,
          "Refusals carry an HTTP error status and come in one of two bodies. pera's own (token, origin, limits) are JSON-RPC error bodies whose error.data.code is pera's stable code (x-pera-error-codes). A body the API cannot read is refused before the MCP server in the /v1 envelope (#/components/schemas/Error): malformed JSON (400 invalid_request), a body over the API's size limit (413 body_too_large), a media type other than JSON or plain text (415 unsupported_media_type). The MCP SDK's own protocol refusals are JSON-RPC errors that never carry data.code. Without data: plain text (415), a body that is no JSON-RPC message (400), and on the revisions up to 2025-11-25 a missing Accept type (406) or an unsupported MCP-Protocol-Version (400). On 2026-07-28 a request that breaks that revision's rules (Mcp-Method or another standard header missing or at odds with the body, no _meta envelope, an unsupported revision) is a 400 with the SDK's own details in data, and an unknown method is a 404.",
        ].join("\n\n"),
        security: [{ agentToken: [] }],
        parameters: [
          { name: "MCP-Protocol-Version", in: "header", required: false, schema: { type: "string" }, example: MCP_PROTOCOL_VERSION },
          { name: "Origin", in: "header", required: false, description: "Browsers only: one of DASHBOARD_ORIGINS, else 403 origin_not_allowed.", schema: { type: "string" } },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: ref("JsonRpcRequest"),
              examples: examplesOf(
                posts.filter((e) => e.status === 200 || e.status === 202),
                (e) => e.label,
                (e) => e.requestBody,
              ),
            },
          },
        },
        responses: {
          200: {
            description: "A text/event-stream; each `data:` line is a JSON-RPC response (#/components/schemas/JsonRpcResponse).",
            content: { "text/event-stream": { schema: { type: "string" }, examples: examplesOf(ok, (e) => e.label, (e) => sse(e.body)) } },
          },
          202: { description: "A notification (a message without id): accepted, no body." },
          400: refusal(
            400,
            "pera: a batch with more tools/call messages than may run at once (batch_too_large; data.max_tool_calls). The /v1 envelope: malformed JSON (invalid_request). The MCP SDK, without data: a body that is no JSON-RPC message (-32600), an empty body (-32700), an unsupported MCP-Protocol-Version up to 2025-11-25 (-32000). The MCP SDK on 2026-07-28, with its own details in data: Mcp-Method or another standard header missing or at odds with the body (-32020), no _meta envelope (-32602), an unsupported revision (-32022).",
            envelopeOrRpc,
          ),
          401: rpcErrorResponse(401, "No agent token, or one that is unknown, revoked or expired (token_invalid). WWW-Authenticate: Bearer realm=\"pera\", error=\"invalid_token\".", {
            headers: { "WWW-Authenticate": { schema: { type: "string" } } },
          }),
          403: rpcErrorResponse(403, "A browser Origin outside DASHBOARD_ORIGINS (origin_not_allowed)."),
          404: rpcErrorResponse(404, "2026-07-28: an unknown method (-32601), from the MCP SDK. Up to 2025-11-25 that error comes in the 200 stream."),
          406: rpcErrorResponse(406, "Up to 2025-11-25: Accept lacks application/json or text/event-stream; the MCP SDK, without data."),
          413: refusal(413, "A body over the API's size limit, refused before the MCP server (body_too_large).", ref("Error")),
          415: refusal(
            415,
            "The /v1 envelope: a media type other than JSON or plain text, refused before the MCP server (unsupported_media_type). The MCP SDK, without data: plain text.",
            envelopeOrRpc,
          ),
          429: rpcErrorResponse(429, "Over the per-token limits (rate_limited; data.retry_after_seconds).", { headers: { "Retry-After": { schema: { type: "integer" } } } }),
          500: rpcErrorResponse(500, "Internal error (internal)."),
          default: {
            description: "Any other refusal: the /v1 envelope when the API refused the request before the MCP route, else a JSON-RPC error body.",
            content: { "application/json": { schema: envelopeOrRpc } },
          },
        },
      },
      get: methodNotAllowed("get"),
      delete: methodNotAllowed("delete"),
    },
  };
}

// ── Components ────────────────────────────────────────────────────────────

function schemas(): Json {
  const fromZod = zodComponents();
  return {
    ...fromZod,
    ToolResult: { ...fromZod.ToolResult, description: "structuredContent of sign, write, swap, bridge, pay and approval_status results." },
    Error: {
      type: "object",
      description: "Every /v1 error. The code is stable (x-pera-error-codes); the message is for people and may change.",
      required: ["error"],
      additionalProperties: false,
      properties: {
        error: {
          type: "object",
          required: ["code", "message"],
          additionalProperties: false,
          properties: {
            code: { type: "string" },
            message: { type: "string" },
            details: { description: "Code-specific context (for invalid_request: the zod issues). Never secrets." },
          },
        },
      },
    },
    Policy: { ...jsonSchema(PolicySchema), description: "The owner's policy (plan 5.2). Caps are stroops as decimal strings, keyed by asset contract." },
    PolicyView: {
      type: "object",
      required: ["version", "policy"],
      additionalProperties: false,
      properties: {
        version: { type: "integer", minimum: 0, description: "Stored version (1, 2, …); 0 while the deployment default applies." },
        policy: { ...ref("Policy"), description: "The policy in force; bridgeDestination comes only from a confirmed registration." },
      },
    },
    GrantRules: { ...jsonSchema(GrantRulesSchema), description: "The rule JSON an auto grant signs: its sha256 is the pera.grant value on the owner's account." },
    PublicGrantView: {
      type: "object",
      required: ["rules", "rulesHash", "status", "manageDataTx", "explorer"],
      additionalProperties: false,
      properties: {
        rules: ref("GrantRules"),
        rulesHash: { type: "string", pattern: "^[0-9a-f]{64}$" },
        status: { type: "string", enum: [...GRANT_STATUSES] },
        manageDataTx: { type: ["string", "null"] },
        explorer: { type: ["string", "null"] },
      },
    },
    StreamEvent: {
      type: "object",
      required: ["id", "type", "ts", "payload"],
      properties: {
        id: { type: "string" },
        type: { type: "string", enum: [...EVENT_TYPES] },
        ts: { type: "string", format: "date-time" },
        payload: { type: "object", description: "Per type: see GET /v1/events/stream." },
      },
    },
    EventsPage: {
      type: "object",
      required: ["items", "nextCursor"],
      properties: { items: { type: "array", items: ref("StreamEvent") }, nextCursor: { type: ["string", "null"] } },
    },
    EventTicket: {
      type: "object",
      required: ["ticket", "expiresAt"],
      properties: { ticket: { type: "string" }, expiresAt: { type: "string", format: "date-time" } },
    },
    WalletView: { ...jsonSchema(WalletViewSchema, "output"), description: "structuredContent of the wallet tool." },
    JsonRpcRequest: {
      type: "object",
      required: ["jsonrpc", "method"],
      properties: { jsonrpc: { const: "2.0" }, id: { type: ["string", "integer"] }, method: { type: "string" }, params: { type: "object" } },
    },
    JsonRpcResponse: {
      type: "object",
      required: ["jsonrpc", "id"],
      properties: {
        jsonrpc: { const: "2.0" },
        id: { type: ["string", "integer", "null"] },
        result: { type: "object", description: "tools/call: content, structuredContent (ToolResult or WalletView) and isError." },
        error: { type: "object", properties: { code: { type: "integer" }, message: { type: "string" }, data: {} } },
      },
    },
    JsonRpcErrorBody: {
      type: "object",
      description:
        "A JSON-RPC 2.0 error sent with an HTTP error status. pera's own refusals carry data.code; the MCP SDK's protocol refusals carry no data, or on 2026-07-28 the SDK's own details in data, never data.code.",
      required: ["jsonrpc", "error", "id"],
      properties: {
        jsonrpc: { const: "2.0" },
        id: { type: ["string", "integer", "null"] },
        error: {
          type: "object",
          required: ["code", "message"],
          properties: {
            code: { type: "integer" },
            message: { type: "string" },
            data: {
              type: "object",
              description: "pera's own refusals (token, origin, limits): code, and the limit's details. The MCP SDK's 2026-07-28 refusals: its own details (e.g. mismatch, envelope, supported), no code.",
              properties: { code: { type: "string", description: "pera's stable code (x-pera-error-codes); only on pera's own refusals." } },
            },
          },
        },
      },
    },
  };
}

const TAGS: Array<{ name: string; description: string }> = [
  { name: "me", description: "The signed-in owner: bootstrap on every login, then everything the dashboard shows." },
  { name: "wallet", description: "Testnet funding with Friendbot." },
  { name: "owner-tx", description: "Transactions pera builds and the owner signs in the browser (Privy signRawHash): the USDC trustline, the grant clear, the kill." },
  { name: "policy", description: "The owner's policy: caps, allowlists and the tools a grant may run without asking." },
  { name: "bridge-destination", description: "The one EVM address bridged USDC may go to, registered with a SEP-53 signature." },
  { name: "approvals", description: "Cards for calls the policy sent to the owner: prepare, sign, send the signatures, or reject." },
  { name: "grants", description: "Time-boxed auto grants: draft, record on chain, add pera's signer, activate; kill or clean up." },
  { name: "agent-tokens", description: "pat_ tokens for assistants (MCP)." },
  { name: "operations", description: "The history of every tool call, deny included." },
  { name: "events", description: "Notifications: pages of events, and a server-sent event stream opened with a one-use ticket." },
  { name: "mcp", description: "The assistant side: MCP over Streamable HTTP with a pat_ token." },
];

const DESCRIPTION = `The pera API on Stellar testnet: the dashboard's REST surface (/v1), its event stream, and MCP for assistants (/mcp).

**Authentication.** /v1 takes the owner's Privy identity token as \`Authorization: Bearer <token>\`, never the access token: pera verifies identity tokens only. Agent tokens (pat_…) work on /mcp alone and get 403 pat_not_allowed on every /v1 route. GET /v1/public/grants/{hash} needs no token, and the event stream takes a one-use ticket instead of a header.

**Errors.** Every /v1 error is \`{ "error": { "code", "message", "details"? } }\`. The code is stable; \`x-pera-error-codes\` maps every code to its HTTP status, \`x-pera-error-rules\` covers codes it does not list. /mcp answers its own refusals (token, origin, limits) as JSON-RPC error bodies with the code in \`error.data.code\`; POST /mcp lists the others.

**Conventions.** Policy caps and balances are stroops (7 decimals) as decimal strings; times are ISO 8601 in UTC. Request bodies are strict: an unknown field is a 400.

**Examples.** Captured by running the API offline on its test kit (fake Privy, fake Stellar chain, fake x402 and Circle; scripts/lib/openapi/capture.ts). Random values (ids, the owner's address and everything signed with it, hashes, XDR, signatures, tokens, tickets) are replaced by placeholders that stay the same across examples. A response without a schema is described by its examples.

Generated by \`pnpm openapi\` (scripts/gen-openapi.ts); \`pnpm openapi --check\` fails when this file is out of date.`;

export interface DocumentInput {
  capture: Capture;
  errorCodes: Record<string, number>;
  version: string;
}

export function buildDocument({ capture, errorCodes, version }: DocumentInput): Json {
  // Labels starting with "_" were captured for this builder, not as examples of their route.
  const find = (method: string, route: string) => capture.exchanges.filter((e) => e.method === method && e.route === route && !e.label.startsWith("_"));
  const paths: Json = {};
  for (const spec of DASHBOARD_ROUTES) {
    const exchanges = find(spec.method, spec.path);
    if (!exchanges.some((e) => e.status < 400)) throw new Error(`openapi: no captured example for ${spec.method} ${spec.path}: add it to scripts/lib/openapi/capture.ts`);
    const path = openApiPath(spec.path);
    paths[path] = { ...(paths[path] as Json | undefined), [spec.method.toLowerCase()]: routeOperation(spec, exchanges, errorCodes) };
  }
  Object.assign(paths, eventsPaths(capture, find, errorCodes), mcpPath(capture, find));

  const errorExamples = new Map<number, RecordedExchange[]>();
  for (const e of capture.exchanges) {
    if (e.status >= 400 && e.route !== "/mcp" && e.route.startsWith("/v1/") && !e.label.startsWith("_")) errorExamples.set(e.status, [...(errorExamples.get(e.status) ?? []), e]);
  }
  const componentSchemas = schemas();
  for (const [key, { ref: name }] of Object.entries(RESPONSE_SCHEMAS)) {
    if (!(name in componentSchemas)) throw new Error(`openapi: ${key} answers #/components/schemas/${name}, which the document does not define`);
  }

  return {
    openapi: "3.1.0",
    info: { title: "pera API", version, summary: "Dashboard REST, events and MCP for an ask-first agent wallet on Stellar testnet", description: DESCRIPTION },
    servers: [
      { url: `http://127.0.0.1:${DEFAULT_DEV_MOCK_PORT}`, description: "pnpm dev:mock: the real API offline, on fake Privy, chain, x402 and Circle (docs/dev-mock.md)" },
      { url: "http://localhost:3000", description: "pnpm dev:api with the default PORT" },
    ],
    tags: TAGS,
    paths,
    components: {
      securitySchemes: {
        privyIdentityToken: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "Privy identity token",
          description: "The owner's Privy identity token, never the access token. In pnpm dev:mock, the fake kit token it prints.",
        },
        agentToken: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "pat_",
          description: "An agent token from POST /v1/agent-tokens (shown once). Only /mcp takes it.",
        },
      },
      schemas: componentSchemas,
      responses: errorComponents(errorCodes, errorExamples),
    },
    "x-pera-error-codes": errorCodes,
    "x-pera-error-rules": ERROR_RULES,
  };
}
