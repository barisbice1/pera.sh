/**
 * What the MCP smoke test expects from pera's tools/list and tool results (plan 5.8). Pure functions:
 * smoke-mcp.ts prints what they find and turns problems into its exit code.
 */
import { isDeepStrictEqual } from "node:util";
import type { CallToolResult, Tool } from "@modelcontextprotocol/client";
import { TOOLS } from "@pera/core/types";

/** approval_status and wallet only read; the five policy tools change state on testnet. */
export const READ_ONLY_TOOLS = ["approval_status", "wallet"] as const;
export const EXPECTED_TOOLS: readonly string[] = [...TOOLS, ...READ_ONLY_TOOLS];

export type Hint = "readOnlyHint" | "destructiveHint" | "idempotentHint" | "openWorldHint";

/** MCP's values for a hint the server leaves out (spec, ToolAnnotations). */
export const HINT_DEFAULTS: Readonly<Record<Hint, boolean>> = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

/**
 * Plan 5.8: approval_status and wallet readOnlyHint true; the five tools destructiveHint true (sign can
 * submit too); all openWorldHint true and idempotentHint false. destructiveHint means nothing for a
 * read-only tool (spec), so it is not checked there.
 */
export function expectedHints(name: string): Partial<Record<Hint, boolean>> {
  return (READ_ONLY_TOOLS as readonly string[]).includes(name)
    ? { readOnlyHint: true, idempotentHint: false, openWorldHint: true }
    : { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
}

export interface ToolReport {
  name: string;
  /** Effective hints, the spec's defaults filled in; "(default)" marks one the server left out. */
  hints: string;
  problems: string[];
}

export interface ToolsReport {
  tools: ToolReport[];
  /** Problems with the list as a whole: missing, unexpected or repeated names. */
  problems: string[];
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** True when every branch of the schema lists `field` as required (anyOf/oneOf unions included). */
function requires(schema: unknown, field: string): boolean {
  if (!isObject(schema)) return false;
  if (Array.isArray(schema.required) && schema.required.includes(field)) return true;
  const branches = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null;
  return branches !== null && branches.length > 0 && branches.every((b) => requires(b, field));
}

function hasProperty(schema: unknown, field: string): boolean {
  return isObject(schema) && isObject(schema.properties) && field in schema.properties;
}

function checkTool(tool: Tool): ToolReport {
  const problems: string[] = [];
  const annotations: Json = isObject(tool.annotations) ? tool.annotations : {};
  const shown: string[] = [];
  for (const hint of Object.keys(HINT_DEFAULTS) as Hint[]) {
    const given = annotations[hint];
    if (given !== undefined && typeof given !== "boolean") problems.push(`${hint} is ${JSON.stringify(given)}, not a boolean`);
    const value = typeof given === "boolean" ? given : HINT_DEFAULTS[hint];
    shown.push(`${hint.replace(/Hint$/, "")}=${value}${given === undefined ? " (default)" : ""}`);
    const want = expectedHints(tool.name)[hint];
    if (want !== undefined && value !== want) problems.push(`${hint} is ${value}${given === undefined ? " (left out)" : ""}, expected ${want}`);
  }
  if (!isObject(tool.outputSchema)) problems.push("no outputSchema (plan 5.8: outputSchema + structuredContent + the same JSON as text)");
  else if (tool.outputSchema.type !== "object") problems.push(`outputSchema type is ${JSON.stringify(tool.outputSchema.type)}, expected "object"`);
  if ((TOOLS as readonly string[]).includes(tool.name) && !requires(tool.inputSchema, "reason")) {
    problems.push("inputSchema does not require reason (plan 5.3: every call carries a reason for the card)");
  }
  if (tool.name === "approval_status") {
    for (const field of ["approval_id", "operation_id", "wait_seconds"]) {
      if (!hasProperty(tool.inputSchema, field)) problems.push(`inputSchema has no ${field}`);
    }
  }
  return { name: tool.name, hints: shown.join(" "), problems };
}

/** The seven names, each once, nothing else; then each tool's hints and schemas. */
export function checkTools(tools: readonly Tool[]): ToolsReport {
  const problems: string[] = [];
  const names = tools.map((t) => t.name);
  const missing = EXPECTED_TOOLS.filter((n) => !names.includes(n));
  const unexpected = names.filter((n) => !EXPECTED_TOOLS.includes(n));
  const repeated = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
  if (missing.length) problems.push(`missing: ${missing.join(", ")}`);
  if (unexpected.length) problems.push(`unexpected: ${unexpected.join(", ")}`);
  if (repeated.length) problems.push(`listed more than once: ${repeated.join(", ")}`);
  const ordered = [...tools].sort((a, b) => order(a.name) - order(b.name));
  return { tools: ordered.map(checkTool), problems };
}

const order = (name: string): number => {
  const i = EXPECTED_TOOLS.indexOf(name);
  return i === -1 ? EXPECTED_TOOLS.length : i;
};

export interface ReadResult {
  /** structuredContent, or for an error without it the JSON of its text. */
  value: Json | null;
  isError: boolean;
  problems: string[];
}

/**
 * A tool result as pera sends it: structuredContent and the same JSON as the first text block (Hermes
 * reads only the text). An error pera raised itself (invalid_request, internal) has no
 * structuredContent; its text is a JSON object with an error.
 */
export function readResult(result: CallToolResult): ReadResult {
  const problems: string[] = [];
  const isError = result.isError === true;
  const first = result.content?.find((c) => c.type === "text");
  let text: unknown;
  if (!first || first.type !== "text") problems.push("no text content");
  else {
    try {
      text = JSON.parse(first.text);
    } catch {
      problems.push("the text content is not JSON");
    }
  }
  const structured = result.structuredContent;
  if (structured === undefined) {
    if (!isError) problems.push("no structuredContent");
    return { value: isObject(text) ? text : null, isError, problems };
  }
  if (!isObject(structured)) {
    problems.push("structuredContent is not an object");
    return { value: null, isError, problems };
  }
  if (text !== undefined && !isDeepStrictEqual(text, structured)) problems.push("the text content differs from structuredContent");
  return { value: structured, isError, problems };
}

/** How a pay ends for the smoke test's exit code. */
export type PayEnd = "paid" | "not_paid" | "unsettled";

/** Final statuses of the ToolResult union (apps/api/src/mcp/server.ts) and what they mean here. */
export const FINAL_STATUSES: Readonly<Record<string, PayEnd>> = {
  succeeded: "paid",
  denied: "not_paid",
  failed: "not_paid",
  rejected: "not_paid",
  expired: "not_paid",
  unknown: "unsettled",
};

/** Statuses that change later: approval_status is asked again. */
export const OPEN_STATUSES: ReadonlySet<string> = new Set(["pending_approval", "waiting", "submitted"]);
