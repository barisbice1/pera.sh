/**
 * docs/openapi.json, generated: the capture runs twice, the captured bodies with a zod schema are
 * checked against it, the two runs are folded into stable examples, and the document is written with
 * sorted keys. `pnpm openapi --check` compares the result with the file instead of writing it.
 */
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { API_PACKAGE_JSON, ToolResultSchema, WalletViewSchema } from "../dev-mock/internals";
import { captureExamples, type Capture } from "./capture";
import { buildDocument, RESPONSE_SCHEMAS } from "./document";
import { errorCodeTable } from "./errors";
import { ExampleNormalizer } from "./normalize";
import { stableStringify } from "./stable-json";

export const OPENAPI_PATH = new URL("../../../docs/openapi.json", import.meta.url);

/** Captured bodies must still fit the schemas the document gives them. */
export function checkAgainstSchemas(capture: Pick<Capture, "exchanges">): void {
  for (const e of capture.exchanges) {
    const key = `${e.method} ${e.route}`;
    let schema = e.status < 300 ? RESPONSE_SCHEMAS[key]?.schema : undefined;
    let value: unknown = e.body;
    if (e.route === "/mcp" && e.status === 200 && e.rpc?.method === "tools/call") {
      schema = e.rpc.tool === "wallet" ? WalletViewSchema : ToolResultSchema;
      value = (e.body as { result?: { structuredContent?: unknown } } | null)?.result?.structuredContent;
    }
    if (!schema) continue;
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new Error(`openapi: the captured "${e.label}" (${key}) does not fit its schema: ${parsed.error.message}`);
  }
}

export async function generateOpenApi(): Promise<{ text: string; document: Record<string, unknown> }> {
  const first = await captureExamples();
  checkAgainstSchemas(first);
  const second = await captureExamples();
  const capture = new ExampleNormalizer().normalize(first, second);
  const { version } = JSON.parse(readFileSync(API_PACKAGE_JSON, "utf8")) as { version: string };
  const document = buildDocument({ capture, errorCodes: errorCodeTable(), version });
  return { document, text: stableStringify(document) };
}

export interface OpenApiCliOptions {
  /** Where the document lives (default docs/openapi.json). */
  path?: URL | string;
  /** The document text (default: generateOpenApi). */
  generate?: () => Promise<string>;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

/** Where the file and the generated text part, so a failed check in CI says what moved. */
function firstDifference(current: string, generated: string): string {
  const a = current.split("\n");
  const b = generated.split("\n");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const cut = (line: string | undefined) => (line === undefined ? "(end of file)" : line.length > 200 ? `${line.slice(0, 200)}…` : line);
  return `First difference at line ${i + 1}:\n  file:      ${cut(a[i])}\n  generated: ${cut(b[i])}`;
}

/** pnpm openapi [--check]: the exit code (0 written or up to date, 1 out of date, 2 bad arguments). */
export async function runOpenApiCli(argv: readonly string[], opts: OpenApiCliOptions = {}): Promise<number> {
  const log = opts.log ?? console.log;
  const error = opts.error ?? console.error;
  const unknown = argv.filter((a) => a !== "--check");
  if (unknown.length > 0) {
    error(`Unknown argument(s): ${unknown.join(" ")}\nUsage: pnpm openapi [--check]`);
    return 2;
  }
  const path = opts.path ?? OPENAPI_PATH;
  const text = await (opts.generate ?? (async () => (await generateOpenApi()).text))();
  if (argv.includes("--check")) {
    const current = await readFile(path, "utf8").catch(() => null);
    if (current === text) {
      log("docs/openapi.json is up to date.");
      return 0;
    }
    if (current === null) {
      error("docs/openapi.json is missing: run pnpm openapi.");
      return 1;
    }
    error(`docs/openapi.json is out of date: run pnpm openapi and commit the result.\n${firstDifference(current, text)}`);
    return 1;
  }
  await writeFile(path, text);
  log("Wrote docs/openapi.json.");
  return 0;
}
