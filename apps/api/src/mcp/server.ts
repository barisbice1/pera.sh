// Adapted from pera-wallet@09cf7f73:apps/api/src/mcp/server.ts
// Kept: one McpServer per request, bound to the caller, and the result's JSON repeated in a text block
// because some clients (Hermes) hand the model `content` only. Changed: the five policy tools come from
// the registry and run through the operation pipeline; approval_status and wallet are the only other
// tools; results are ToolResult (plan 5.8) and every error is an isError result without a stack.
import { errorMessage, isPeraError, type Logger } from "@pera/core";
import { TOOLS, type Tool } from "@pera/core/types";
import { McpServer, type CallToolResult, type ServerContext, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AppContext } from "../context";
import type { Services } from "../services/types";
import { CONTROL_CHARS, TEXT_CONTROL_CHARS } from "../tools/common";
import type { AgentCaller, ToolDefinition, ToolRegistry, ToolResult } from "../tools/types";
import { readWallet, WalletViewSchema } from "./wallet";

export const MCP_SERVER_INFO = { name: "pera", version: "0.1.0" } as const;

/** Server instructions (plan 5.8): what an assistant must know before its first call. */
export const MCP_INSTRUCTIONS = [
  "pera is an ask-first agent wallet on Stellar testnet (no real funds). The owner's key stays with the owner; pera holds none.",
  "sign, write, swap, bridge and pay go through the owner's policy on every call, which answers ask, allow or deny.",
  "Give every call a short, honest reason: the owner reads it on the approval card.",
  "pending_approval means the owner approves in the pera dashboard (approve_url); poll approval_status with the approval_id.",
  "denied is final for that request: change the request, do not repeat it.",
  "unknown means it may have gone through: do not retry; check approval_status later.",
  "Call wallet first: balances, the policy, and whether this token can run tools without asking.",
].join("\n");

/** approval_status reports progress this often while it waits (plan 5.4). */
export const APPROVAL_PROGRESS_INTERVAL_MS = 15_000;
export const APPROVAL_MAX_WAIT_SECONDS = 50;

/** The five policy tools change state on testnet and are never safe to repeat blindly. */
const POLICY_TOOL_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const;

const ToolName = z.enum(TOOLS);
const executed = {
  operation_id: z.string(),
  tool: ToolName,
  mode: z.enum(["ask", "auto"]),
  tx_hashes: z.array(z.string()),
  explorer: z.array(z.string()),
  result: z.unknown(),
  approval_id: z.string().optional(),
};

/**
 * structuredContent of the five tools and approval_status: the ToolResult union (tools/types.ts).
 * Loose objects, so the advertised JSON Schema does not reject a field the pipeline adds later.
 */
export const ToolResultSchema = z.discriminatedUnion("status", [
  z.looseObject({ status: z.literal("succeeded"), ...executed }),
  z.looseObject({ status: z.literal("submitted").describe("Auto bridge: burned on Stellar, the mint on Base is pending; poll approval_status with operation_id."), ...executed }),
  z.looseObject({
    status: z.literal("pending_approval").describe("The owner must approve in the dashboard; poll approval_status with approval_id."),
    operation_id: z.string(),
    tool: ToolName,
    approval_id: z.string(),
    approve_url: z.string(),
    expires_at: z.string(),
    rule: z.string(),
    reason: z.string(),
  }),
  z.looseObject({ status: z.literal("denied").describe("The policy refused it; final for this request."), operation_id: z.string(), tool: ToolName, rule: z.string(), reason: z.string() }),
  z.looseObject({
    status: z.literal("failed"),
    operation_id: z.string(),
    tool: ToolName,
    error: z.looseObject({ code: z.string(), message: z.string() }),
    tx_hashes: z.array(z.string()),
    approval_id: z.string().optional(),
  }),
  z.looseObject({
    status: z.literal("unknown").describe("It may have gone through: do not retry; check approval_status later."),
    operation_id: z.string(),
    tool: ToolName,
    message: z.string(),
    tx_hashes: z.array(z.string()),
    approval_id: z.string().optional(),
  }),
  z.looseObject({
    status: z.literal("waiting").describe("approval_status only: still with the owner, or in flight."),
    operation_id: z.string(),
    tool: ToolName,
    approval_id: z.string(),
    approval_status: z.string(),
    expires_at: z.string(),
  }),
  z.looseObject({ status: z.literal(["rejected", "expired"]), operation_id: z.string(), tool: ToolName, approval_id: z.string() }),
]);

// Compile-time guard: every ToolResult the pipeline can return passes ToolResultSchema.
const _resultsFit = (r: ToolResult): z.input<typeof ToolResultSchema> => r;
void _resultsFit;

/** An approval or operation id: any NUL or other control character is refused before a lookup. */
const statusId = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((s) => !CONTROL_CHARS.test(s), { error: "no control characters" });

const ApprovalStatusInput = z
  .strictObject({
    approval_id: statusId.optional().describe("approval_id from a pending_approval result."),
    operation_id: statusId.optional().describe("operation_id, for a call that never had an approval (an auto bridge whose mint is pending)."),
    wait_seconds: z
      .number()
      .int()
      .min(0)
      .max(APPROVAL_MAX_WAIT_SECONDS)
      .optional()
      .describe(`Wait up to this many seconds (0-${APPROVAL_MAX_WAIT_SECONDS}) for the status to change before answering. Default 0.`),
  })
  .superRefine((v, ctx) => {
    if ((v.approval_id === undefined) === (v.operation_id === undefined)) {
      ctx.addIssue({ code: "custom", message: "give exactly one of approval_id or operation_id" });
    }
  });

/**
 * A schema that shows `json` in tools/list and accepts any arguments. The pipeline parses tool input
 * itself (plan 5.3 step 1) and answers invalid_request in one format; the SDK's own validation would
 * add a second, differently worded error path.
 */
function advertisedOnly(json: Record<string, unknown>): StandardSchemaWithJSON<unknown, unknown> {
  return {
    "~standard": {
      version: 1,
      vendor: "pera",
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: () => json, output: () => json },
    },
  };
}

const inputSchemas = new WeakMap<ToolDefinition, Record<string, unknown> | null>();

/** The tool's zod input as JSON Schema, once per definition; null when it is not a usable zod schema. */
function toolInputJson(tool: ToolDefinition, log: Logger): Record<string, unknown> | null {
  const cached = inputSchemas.get(tool);
  if (cached !== undefined) return cached;
  let json: Record<string, unknown> | null = null;
  try {
    json = z.toJSONSchema(tool.input, { io: "input", target: "draft-2020-12", unrepresentable: "any" }) as Record<string, unknown>;
  } catch (err) {
    log.error({ tool: tool.name, err: errorMessage(err) }, "mcp tool left out: its input is not a zod schema");
  }
  inputSchemas.set(tool, json);
  return json;
}

const textOf = (value: unknown): CallToolResult["content"] => [{ type: "text", text: JSON.stringify(value) }];

function jsonSafe(details: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (details === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(details)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

const INTERNAL_WRITE =
  "pera hit an internal error. The call may or may not have run: do not repeat it blindly; check approval_status if you have an approval_id or operation_id, or ask the owner to look at the dashboard.";
const INTERNAL_READ = "pera hit an internal error. Try again in a moment.";

/**
 * ToolResult → MCP result: the same JSON as structuredContent and as text; isError for denied and failed.
 * A result that breaks its own schema (a pipeline bug) never reaches the SDK, which would swap it for a
 * bare "Output validation error" that an assistant might answer by repeating a call that went through:
 * it becomes an internal error that says so, with the result attached.
 */
export function toolResultContent(result: ToolResult, log: Logger, tool: string, readOnly: boolean): CallToolResult {
  const checked = ToolResultSchema.safeParse(result);
  if (!checked.success) {
    log.error({ tool, status: (result as { status?: unknown }).status, paths: checked.error.issues.map((i) => i.path.join(".")) }, "mcp tool result does not match its schema");
    const raw = jsonSafe(result as unknown as Record<string, unknown>);
    return { content: textOf({ error: { code: "internal", message: readOnly ? INTERNAL_READ : INTERNAL_WRITE }, ...(raw ? { result: raw } : {}) }), isError: true };
  }
  const isError = result.status === "denied" || result.status === "failed";
  return { content: textOf(result), structuredContent: result, ...(isError ? { isError: true } : {}) };
}

/** A thrown error → isError result: PeraError code, message and details; anything else a generic message (logged, never sent). */
function errorContent(err: unknown, log: Logger, tool: string, readOnly: boolean): CallToolResult {
  if (isPeraError(err)) {
    const details = jsonSafe(err.details);
    return { content: textOf({ error: { code: err.code, message: err.message, ...(details ? { details } : {}) } }), isError: true };
  }
  log.error({ tool, err: errorMessage(err) }, "mcp tool failed");
  return { content: textOf({ error: { code: "internal", message: readOnly ? INTERNAL_READ : INTERNAL_WRITE } }), isError: true };
}

const invalidRequestMessage = (message: string): CallToolResult => ({ content: textOf({ error: { code: "invalid_request", message } }), isError: true });

const invalidRequest = (error: z.ZodError): CallToolResult =>
  invalidRequestMessage(error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; "));

/**
 * The first key or string in tool arguments that carries a control character (C0, DEL or C1), as
 * "<path>: <why>"; null when there is none. Strings may hold tab, LF and CR (reasons and messages are
 * text); keys none. NUL would fail the operations row's write in Postgres, and the others (C1's escape
 * introducers and line break among them) have no place on an approval card or in a log, so such
 * arguments are refused before the pipeline records anything. Breadth-first over a flat
 * list with parent links: deep nesting exhausts neither the stack nor memory, and only the reported
 * path is ever spelled out.
 */
export function controlCharacterIssue(args: unknown): string | null {
  const values: unknown[] = [args];
  const parents: number[] = [-1];
  const keys: string[] = [""];
  const pathOf = (index: number): string => {
    const parts: string[] = [];
    for (let at = index; at > 0; at = parents[at]!) parts.push(keys[at]!);
    return parts.length === 0 ? "arguments" : parts.reverse().join(".");
  };
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (typeof value === "string") {
      if (TEXT_CONTROL_CHARS.test(value)) return `${pathOf(i)}: no control characters other than tab and line breaks`;
    } else if (typeof value === "object" && value !== null) {
      // Arrays too: their keys are the indexes.
      for (const [key, item] of Object.entries(value)) {
        if (CONTROL_CHARS.test(key)) return `${pathOf(i)}: no control characters in field names`;
        values.push(item);
        parents.push(i);
        keys.push(key);
      }
    }
  }
  return null;
}

/** The caller with the MCP clientInfo (2026-07-28 requests carry it on every call), clipped; evidence only. */
function withClientInfo(caller: AgentCaller, server: McpServer): AgentCaller {
  const info = server.server.getClientVersion();
  if (!info || typeof info.name !== "string" || info.name.length === 0) return caller;
  const version = typeof info.version === "string" && info.version.length > 0 ? { version: info.version.slice(0, 50) } : {};
  return { ...caller, client: { name: info.name.slice(0, 100), ...version } };
}

/**
 * Sends notifications/progress every intervalMs while approval_status waits, when the client asked
 * for progress (a progressToken) and there is a wait. Returns the function that stops it.
 */
function reportProgress(ctx: ServerContext, waitSeconds: number, intervalMs: number): () => void {
  const progressToken = ctx.mcpReq._meta?.progressToken;
  if (progressToken === undefined || waitSeconds <= 0) return () => {};
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    const waited = (ticks * intervalMs) / 1000;
    const params = { progressToken, progress: waited, ...(waited <= waitSeconds ? { total: waitSeconds } : {}), message: "Waiting for the owner." };
    ctx.mcpReq.notify({ method: "notifications/progress", params }).catch(() => undefined);
  }, intervalMs);
  const stop = (): void => {
    clearInterval(timer);
    ctx.mcpReq.signal.removeEventListener("abort", stop);
  };
  ctx.mcpReq.signal.addEventListener("abort", stop, { once: true });
  return stop;
}

export interface CreateMcpServerInput {
  ctx: AppContext;
  services: Services;
  tools: ToolRegistry;
  /** The authenticated pat_ caller; every tool acts for caller.userId only. */
  caller: AgentCaller;
  /** Default 15 s (plan 5.4); tests pass a few milliseconds. */
  progressIntervalMs?: number;
  log?: Logger;
  /**
   * Called as each tool call starts; the function it returns is called once that call has settled. /mcp
   * holds the request's concurrency slots until then, also after the client has gone away.
   */
  onToolCall?: () => () => void;
}

/** One MCP server for one request (stateless): the five policy tools, approval_status and wallet. */
export function createMcpServer(input: CreateMcpServerInput): McpServer {
  const { ctx, services, tools, caller } = input;
  const log = input.log ?? ctx.log;
  const progressIntervalMs = input.progressIntervalMs ?? APPROVAL_PROGRESS_INTERVAL_MS;
  const server = new McpServer(MCP_SERVER_INFO, { instructions: MCP_INSTRUCTIONS, capabilities: { tools: {} } });
  /** Runs one tool call, reported to onToolCall from its start until it settles. */
  const tracked = async <T>(run: () => Promise<T>): Promise<T> => {
    const settled = input.onToolCall?.();
    try {
      return await run();
    } finally {
      settled?.();
    }
  };

  for (const name of TOOLS) {
    const tool = tools[name];
    const json = toolInputJson(tool, log);
    if (json === null) continue;
    server.registerTool(
      name,
      { title: tool.title, description: tool.description, inputSchema: advertisedOnly(json), outputSchema: ToolResultSchema, annotations: POLICY_TOOL_ANNOTATIONS },
      async (args: unknown) =>
        tracked(async () => {
          const issue = controlCharacterIssue(args);
          if (issue !== null) return invalidRequestMessage(issue);
          try {
            return toolResultContent(await services.operations.runTool(withClientInfo(caller, server), name satisfies Tool, args), log, name, false);
          } catch (err) {
            return errorContent(err, log, name, false);
          }
        }),
    );
  }

  server.registerTool(
    "approval_status",
    {
      title: "Approval status",
      description:
        "Status of a call that went to the owner: pass approval_id from a pending_approval result, or operation_id for an auto bridge whose mint is pending. " +
        `Can wait up to wait_seconds (0-${APPROVAL_MAX_WAIT_SECONDS}) for a change, with progress notifications while it waits. ` +
        "Returns the tools' result shapes: waiting, succeeded, submitted, failed, unknown, rejected or expired. Read-only: it never approves or retries anything.",
      inputSchema: advertisedOnly(z.toJSONSchema(ApprovalStatusInput, { io: "input", target: "draft-2020-12" }) as Record<string, unknown>),
      outputSchema: ToolResultSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args: unknown, reqCtx: ServerContext) =>
      tracked(async () => {
        const parsed = ApprovalStatusInput.safeParse(args ?? {});
        if (!parsed.success) return invalidRequest(parsed.error);
        const { approval_id, operation_id, wait_seconds = 0 } = parsed.data;
        const ref = approval_id !== undefined ? { approvalId: approval_id } : { operationId: operation_id };
        const stop = reportProgress(reqCtx, wait_seconds, progressIntervalMs);
        try {
          return toolResultContent(await services.approvals.status(caller, ref, wait_seconds), log, "approval_status", true);
        } catch (err) {
          return errorContent(err, log, "approval_status", true);
        } finally {
          stop();
        }
      }),
  );

  server.registerTool(
    "wallet",
    {
      title: "Wallet",
      description:
        "The owner's pera wallet on Stellar testnet: address, balances (XLM, Circle USDC, Soroswap's test USDC), the owner's policy " +
        "(auto tools, caps per asset, contracts write may call, pay domains and payees, the registered bridge destination), the current grant, " +
        "and whether this assistant's token can run tools without asking right now (mode ask or auto). Read-only.",
      outputSchema: WalletViewSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      tracked(async () => {
        try {
          const view = await readWallet(ctx, services, caller);
          const checked = WalletViewSchema.safeParse(view);
          if (!checked.success) {
            log.error({ tool: "wallet", paths: checked.error.issues.map((i) => i.path.join(".")) }, "mcp wallet view does not match its schema");
            return { content: textOf({ error: { code: "internal", message: INTERNAL_READ } }), isError: true };
          }
          return { content: textOf(view), structuredContent: view };
        } catch (err) {
          return errorContent(err, log, "wallet", true);
        }
      }),
  );

  return server;
}
