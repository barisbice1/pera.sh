/**
 * MCP smoke test (plan 5.8): connects to a running pera API's /mcp over Streamable HTTP with an agent
 * token, checks tools/list (the seven tools, their annotations and schemas), calls wallet, and with
 * --pay calls pay and follows approval_status (wait_seconds) until a final status or --timeout. Every
 * step is printed; the token never is.
 *
 *   PERA_TOKEN=pat_… PERA_API_URL=http://localhost:3000 pnpm exec tsx scripts/smoke-mcp.ts [options]
 *
 * --stdio runs an MCP server command (the published pera-mcp through npx, say) in a new empty directory
 * and runs the same checks through it. --offline first starts pera's API over the offline test kit on
 * 127.0.0.1, so the checks need no configuration and no network; the npm publish workflow uses the two
 * together to try the package it just published.
 */
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Stream } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  Client,
  ProtocolError,
  SdkError,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type CallToolResult,
  type FetchLike,
} from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { loadDotEnv } from "@pera/core";
import { isGAddress } from "@pera/core/types";
import { checkTools, FINAL_STATUSES, OPEN_STATUSES, readResult, type PayEnd } from "./lib/smoke/checks";
import { ConfigError, mcpEndpoint, readToken, redactor } from "./lib/smoke/endpoint";

export const USAGE = `MCP smoke test (plan 5.8): pera's /mcp with an agent token

  smoke-mcp.ts [--pay <url>] [options]

Environment (or the repo's .env):
  PERA_TOKEN     agent token (pat_…) from the pera dashboard; never printed
  PERA_API_URL   the pera API (default http://localhost:3000); https, plain http for localhost only

Steps: connect; tools/list (the seven tools, their annotations and schemas); wallet. With --pay: pay
for <url>, then approval_status with wait_seconds until a final status or --timeout.

Options:
  --pay <url>                  pay this x402 resource. It runs under the owner's policy: in ask mode
                               a card opens in the dashboard and the script waits for the owner
  --reason <text>              reason on the card (default "pera smoke test")
  --client-request-id <id>     idempotency key for pay (default: a new one, printed); the same id
                               again returns the first call's outcome instead of paying twice
  --timeout <seconds>          how long to follow the pay (default 600, at most 1800: a card's life)
  --wait <seconds>             wait_seconds of each approval_status call (1-50, default 50)
  --stdio "<command>"          check through a stdio MCP server, e.g. "npx -y pera-mcp@0.1.0": run in
                               a new empty directory with only PATH, HOME and the like plus
                               PERA_TOKEN and PERA_API_URL in its environment; split on spaces, no shell
  --offline                    start pera's API over the offline test kit (PGlite, fake chain) on
                               127.0.0.1 and check that; PERA_TOKEN and PERA_API_URL are not read
  --help

Exit codes: 0 every check passed (and the pay succeeded), 1 usage or configuration, 2 a check failed,
pera could not be reached or it refused the token or the call, 3 the pay ended unpaid (denied, failed,
rejected, expired), 4 the pay is not settled (unknown, still open at --timeout, or its outcome could
not be read).`;

export const EXIT = { ok: 0, usage: 1, check: 2, unpaid: 3, unsettled: 4 } as const;

const PAY_EXIT: Record<PayEnd, number> = { paid: EXIT.ok, not_paid: EXIT.unpaid, unsettled: EXIT.unsettled };

const CONNECT_TIMEOUT_MS = 30_000;
/** npx may download the package first. */
const STDIO_CONNECT_TIMEOUT_MS = 180_000;
const CALL_TIMEOUT_MS = 60_000;
/** pay reads the 402 and builds the card: pera-mcp allows a tool call 120 s. */
const PAY_TIMEOUT_MS = 120_000;
/** approval_status is read-only: asked again after a failed attempt, at most this many times in a row. */
const STATUS_ATTEMPTS = 3;
const STATUS_RETRY_MS = 2_000;

// ── arguments ─────────────────────────────────────────────────────────────

export class UsageError extends Error {}

export interface Args {
  help: boolean;
  offline: boolean;
  pay?: string;
  reason: string;
  clientRequestId?: string;
  timeoutSec: number;
  waitSec: number;
  /** The stdio server command, split on spaces. */
  stdio?: string[];
}

const VALUE_FLAGS = new Set(["--pay", "--reason", "--client-request-id", "--timeout", "--wait", "--stdio"]);
const BOOLEAN_FLAGS = new Set(["--offline", "--help"]);

function wholeSeconds(name: string, text: string | undefined, fallback: number, min: number, max: number): number {
  if (text === undefined) return fallback;
  const n = Number(text);
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`${name} takes whole seconds from ${min} to ${max}`);
  return n;
}

export function parseArgs(argv: string[]): Args {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "-h") {
      flags.add("--help");
      continue;
    }
    if (!arg.startsWith("--")) throw new UsageError(`unexpected argument ${arg}`);
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (BOOLEAN_FLAGS.has(name) && eq === -1) {
      flags.add(name);
      continue;
    }
    if (!VALUE_FLAGS.has(name)) throw new UsageError(`unknown option ${name}`);
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined || value.trim() === "" || (eq === -1 && value.startsWith("--"))) throw new UsageError(`${name} needs a value`);
    values.set(name, value);
  }

  const args: Args = {
    help: flags.has("--help"),
    offline: flags.has("--offline"),
    reason: (values.get("--reason") ?? "pera smoke test").trim(),
    timeoutSec: wholeSeconds("--timeout", values.get("--timeout"), 600, 1, 1_800),
    waitSec: wholeSeconds("--wait", values.get("--wait"), 50, 1, 50),
  };
  if (args.reason.length > 280) throw new UsageError("--reason is at most 280 characters");

  const pay = values.get("--pay");
  if (pay !== undefined) {
    let url: URL;
    try {
      url = new URL(pay.trim());
    } catch {
      throw new UsageError("--pay takes an absolute http(s) URL");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new UsageError("--pay takes an absolute http(s) URL");
    if (args.offline) throw new UsageError("--pay needs a real pera API and an owner to decide; it does not combine with --offline");
    args.pay = pay.trim();
  }
  const id = values.get("--client-request-id");
  if (id !== undefined) {
    if (pay === undefined) throw new UsageError("--client-request-id goes with --pay");
    if (id.trim().length > 200) throw new UsageError("--client-request-id is at most 200 characters");
    args.clientRequestId = id.trim();
  }
  const stdio = values.get("--stdio");
  if (stdio !== undefined) args.stdio = stdio.trim().split(/\s+/);
  return args;
}

// ── errors ────────────────────────────────────────────────────────────────

interface ErrorView {
  line: string;
  /** pera (or the HTTP layer in front of it) answered and refused: nothing ran. */
  refused: boolean;
}

/** The message and pera code of a JSON-RPC error body (pera's /mcp refusals carry error.data.code). */
function rpcErrorBody(text: unknown): { code?: string; message?: string } {
  if (typeof text !== "string" || text.length === 0) return {};
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown; data?: { code?: unknown } } };
    return {
      ...(typeof body.error?.data?.code === "string" ? { code: body.error.data.code } : {}),
      ...(typeof body.error?.message === "string" ? { message: body.error.message } : {}),
    };
  } catch {
    return {};
  }
}

export function describeError(err: unknown): ErrorView {
  // A static bearer has no refresh: the transport reports a 401 as UnauthorizedError.
  if (err instanceof UnauthorizedError) return { line: "pera refused PERA_TOKEN (HTTP 401): it is missing, unknown, revoked or expired", refused: true };
  if (err instanceof SdkHttpError) {
    const body = rpcErrorBody(err.data.text);
    const what = [body.code, body.message].filter(Boolean).join(": ");
    return { line: `HTTP ${err.status}${what ? `: ${what}` : err.statusText ? ` ${err.statusText}` : ""}`, refused: err.status >= 400 && err.status < 500 };
  }
  if (err instanceof ProtocolError) return { line: `JSON-RPC error ${err.code}: ${err.message}`, refused: true };
  if (err instanceof SdkError) return { line: `${err.code}: ${err.message}`, refused: false };
  if (err instanceof Error) {
    const cause = (err as { cause?: { code?: unknown } }).cause?.code;
    return { line: typeof cause === "string" ? `${err.message} (${cause})` : err.message, refused: false };
  }
  return { line: String(err), refused: false };
}

// ── connection ────────────────────────────────────────────────────────────

interface Session {
  client: Client;
  close(): Promise<void>;
}

interface Run {
  args: Args;
  endpoint: URL;
  token: string;
  say: (line: string) => void;
  warn: (line: string) => void;
  fetch?: FetchLike;
}

function smokeVersion(): string {
  try {
    return (createRequire(import.meta.url)("./package.json") as { version: string }).version;
  } catch {
    return "0.0.0";
  }
}

/** Calls `line` once per line of a child's stderr. */
function forwardLines(stream: Stream | null, line: (text: string) => void): void {
  if (!stream) return;
  let buffered = "";
  stream.on("data", (chunk: Buffer | string) => {
    buffered += chunk.toString();
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const l of lines) if (l.trim()) line(l.trimEnd());
  });
  stream.on("end", () => {
    if (buffered.trim()) line(buffered.trimEnd());
    buffered = "";
  });
}

async function openSession(run: Run): Promise<Session> {
  const client = new Client({ name: "pera-smoke", version: smokeVersion() }, { capabilities: {} });
  if (!run.args.stdio) {
    const transport = new StreamableHTTPClientTransport(run.endpoint, {
      // A static bearer: on 401 the transport fails with UnauthorizedError instead of starting OAuth.
      authProvider: { token: async () => run.token },
      ...(run.fetch ? { fetch: run.fetch } : {}),
    });
    try {
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    } catch (err) {
      await client.close().catch(() => undefined);
      throw err;
    }
    return { client, close: () => client.close().catch(() => undefined) };
  }

  const [command = "", ...args] = run.args.stdio;
  // An empty directory: npx must fetch the package from the registry, not find a workspace copy.
  const cwd = await mkdtemp(path.join(tmpdir(), "pera-smoke-"));
  const transport = new StdioClientTransport({
    command,
    args,
    cwd,
    stderr: "pipe",
    env: { ...getDefaultEnvironment(), PERA_TOKEN: run.token, PERA_API_URL: run.endpoint.href },
  });
  forwardLines(transport.stderr, (l) => run.warn(`    [stdio] ${l}`));
  const close = async (): Promise<void> => {
    await client.close().catch(() => undefined);
    await rm(cwd, { recursive: true, force: true });
  };
  try {
    await client.connect(transport, { timeout: STDIO_CONNECT_TIMEOUT_MS });
  } catch (err) {
    await close();
    throw err;
  }
  return { client, close };
}

// ── steps ─────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

function errorOf(value: Json | null): { code: string; message: string } {
  const e = isObject(value?.error) ? value.error : {};
  return { code: typeof e.code === "string" ? e.code : "unknown_error", message: typeof e.message === "string" ? e.message : JSON.stringify(value) };
}

function checkConnect(run: Run, client: Client): string[] {
  const info = client.getServerVersion();
  const instructions = client.getInstructions() ?? "";
  const problems: string[] = [];
  if (info?.name !== "pera") problems.push(`server name is ${JSON.stringify(info?.name)}, expected "pera"`);
  if (!instructions.trim()) problems.push("no server instructions");
  run.say(
    `[1] connect: ${info?.name ?? "?"} ${info?.version ?? "?"}, protocol ${client.getNegotiatedProtocolVersion() ?? "?"}, ` +
      `instructions ${instructions.trim() ? `${instructions.trim().split("\n").length} lines` : "none"}${problems.length ? `: FAIL: ${problems.join("; ")}` : ""}`,
  );
  return problems;
}

async function checkToolList(run: Run, client: Client): Promise<string[]> {
  const { tools } = await client.listTools(undefined, { timeout: CALL_TIMEOUT_MS });
  const report = checkTools(tools);
  run.say(`[2] tools/list: ${tools.length} tools`);
  const width = Math.max(...report.tools.map((t) => t.name.length), 4) + 2;
  for (const t of report.tools) run.say(`    ${t.name.padEnd(width)}${t.hints}  ${t.problems.length ? `FAIL: ${t.problems.join("; ")}` : "ok"}`);
  for (const p of report.problems) run.say(`    FAIL: ${p}`);
  return [...report.problems, ...report.tools.flatMap((t) => t.problems.map((p) => `${t.name}: ${p}`))];
}

function balancesLine(balances: unknown): string {
  if (!Array.isArray(balances)) return "balances unreadable";
  if (balances.length === 0) return "no balances";
  return balances.map((b: unknown) => (isObject(b) ? `${text(b.amount)} ${text(b.asset)}` : "?")).join(", ");
}

async function checkWallet(run: Run, client: Client): Promise<string[]> {
  const read = readResult(await client.callTool({ name: "wallet", arguments: {} }, { timeout: CALL_TIMEOUT_MS }));
  const problems = [...read.problems];
  const v = read.value;
  if (read.isError || !v) {
    const e = errorOf(v);
    problems.push(`wallet answered an error: ${e.code}: ${e.message}`);
  } else {
    if (typeof v.address !== "string" || !isGAddress(v.address)) problems.push(`address ${JSON.stringify(v.address)} is not a Stellar account`);
    if (v.network !== "stellar:testnet") problems.push(`network is ${JSON.stringify(v.network)}, expected "stellar:testnet"`);
    if (v.mode !== "ask" && v.mode !== "auto") problems.push(`mode is ${JSON.stringify(v.mode)}`);
    const exists = v.account_exists === true ? "account exists" : v.account_exists === false ? "account not funded yet" : "account unreadable";
    const auto = Array.isArray(v.runs_without_asking) && v.runs_without_asking.length ? `, runs without asking: ${v.runs_without_asking.join(", ")}` : "";
    run.say(`[3] wallet: ${text(v.address)} on ${text(v.network)}, ${exists}, ${balancesLine(v.balances)}; mode ${text(v.mode)}${auto}`);
  }
  if (problems.length) {
    if (read.isError || !v) run.say("[3] wallet");
    for (const p of problems) run.say(`    FAIL: ${p}`);
  }
  return problems;
}

/** One ToolResult (apps/api/src/mcp/server.ts) as printed lines. */
export function describeStatus(v: Json): string[] {
  const txs = Array.isArray(v.tx_hashes) && v.tx_hashes.length ? `tx ${v.tx_hashes.join(", ")}` : "no transaction";
  switch (v.status) {
    case "succeeded":
    case "submitted": {
      const r = isObject(v.result) ? v.result : {};
      const http = typeof r.http_status === "number" ? `, the resource answered HTTP ${r.http_status}` : "";
      const lines = [`${v.status} (${text(v.mode)}): ${txs}${http}`];
      if (Array.isArray(v.explorer)) lines.push(...v.explorer.map((u) => `  ${text(u)}`));
      return lines;
    }
    case "pending_approval":
      return [`pending_approval: approval ${text(v.approval_id)}, rule ${text(v.rule)}: ${text(v.reason)}`, `  the owner approves at ${text(v.approve_url)} before ${text(v.expires_at)}`];
    case "denied":
      return [`denied by ${text(v.rule)}: ${text(v.reason)}`];
    case "failed": {
      const e = errorOf(v);
      return [`failed: ${e.code}: ${e.message} (${txs})`];
    }
    case "unknown":
      return [`unknown: ${text(v.message)} (${txs})`];
    case "waiting":
      return [`waiting: the card is ${text(v.approval_status)}, expires ${text(v.expires_at)}`];
    case "rejected":
      return ["rejected by the owner"];
    case "expired":
      return ["expired: the owner did not decide in time"];
    default:
      return [`status ${JSON.stringify(v.status)}`];
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** pay, then approval_status until a final status or the deadline. Returns the exit code. */
async function followPay(run: Run, client: Client, url: string): Promise<number> {
  const { args } = run;
  const id = args.clientRequestId ?? `smoke-${randomUUID()}`;
  const deadline = Date.now() + args.timeoutSec * 1000;
  run.say(`[4] pay ${url} (client_request_id ${id})`);
  let result: CallToolResult;
  try {
    result = await client.callTool({ name: "pay", arguments: { url, reason: args.reason, client_request_id: id } }, { timeout: PAY_TIMEOUT_MS, maxTotalTimeout: PAY_TIMEOUT_MS });
  } catch (err) {
    const e = describeError(err);
    if (e.refused) {
      run.say(`    FAIL: ${e.line}. Nothing ran.`);
      return EXIT.check;
    }
    run.say(`    the call failed in flight (${e.line}); the pay may have run. Run again with --client-request-id ${id} for its outcome, or look in the dashboard.`);
    return EXIT.unsettled;
  }

  let step = 5;
  let first = true;
  for (;;) {
    const read = readResult(result);
    for (const p of read.problems) run.say(`    FAIL: ${p}`);
    if (read.problems.length) return EXIT.check;
    const v = read.value;
    if (!v || typeof v.status !== "string") {
      // pera's own error (invalid_request, rate_limited, internal …): no ToolResult.
      const e = errorOf(v);
      run.say(`    error ${e.code}: ${e.message}`);
      if (e.code === "internal") return EXIT.unsettled;
      return first ? EXIT.check : EXIT.unsettled;
    }
    for (const line of describeStatus(v)) run.say(`    ${line}`);
    const end = FINAL_STATUSES[v.status];
    if (end) return PAY_EXIT[end];
    if (!OPEN_STATUSES.has(v.status)) {
      run.say(`    FAIL: unexpected status ${JSON.stringify(v.status)}`);
      return EXIT.check;
    }

    const ref = typeof v.approval_id === "string" ? { approval_id: v.approval_id } : { operation_id: text(v.operation_id) };
    const refText = "approval_id" in ref ? `approval ${ref.approval_id}` : `operation ${ref.operation_id}`;
    let failures = 0;
    for (;;) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        run.say(`    still ${v.status} after ${args.timeoutSec} s: not settled. Follow ${refText} with approval_status or in the dashboard.`);
        return EXIT.unsettled;
      }
      const wait = Math.min(args.waitSec, Math.ceil(remainingMs / 1000));
      run.say(`[${step++}] approval_status ${refText}, wait_seconds ${wait}`);
      try {
        result = await client.callTool(
          { name: "approval_status", arguments: { ...ref, wait_seconds: wait } },
          {
            timeout: (wait + 30) * 1000,
            resetTimeoutOnProgress: true,
            maxTotalTimeout: (wait + 60) * 1000,
            onprogress: (p) => run.say(`    … ${p.message ?? "waiting"} (${p.progress}${p.total !== undefined ? `/${p.total}` : ""} s)`),
          },
        );
        break;
      } catch (err) {
        const e = describeError(err);
        failures += 1;
        run.say(`    approval_status failed: ${e.line}`);
        if (e.refused || failures >= STATUS_ATTEMPTS) {
          run.say(`    the pay's outcome could not be read here; follow ${refText} in the dashboard.`);
          return EXIT.unsettled;
        }
        // Read-only: safe to ask again.
        await sleep(Math.min(STATUS_RETRY_MS, Math.max(0, deadline - Date.now())));
      }
    }
    first = false;
  }
}

function verdict(run: Run, code: number, what: string): number {
  const label = code === EXIT.ok ? "PASS" : code === EXIT.unpaid ? "NOT PAID" : code === EXIT.unsettled ? "NOT SETTLED" : "FAIL";
  run.say(`${label} (exit ${code}): ${what}`);
  return code;
}

async function runSmoke(run: Run): Promise<number> {
  run.say("pera MCP smoke test");
  run.say(`  endpoint  ${run.endpoint.href}${run.args.stdio ? `, through stdio: ${run.args.stdio.join(" ")}` : " (Streamable HTTP)"}`);
  run.say("  token     pat_… (not shown)");

  let session: Session;
  try {
    session = await openSession(run);
  } catch (err) {
    run.say(`[1] connect: FAIL: ${describeError(err).line}`);
    return verdict(run, EXIT.check, "could not connect");
  }
  try {
    const problems = checkConnect(run, session.client);
    try {
      problems.push(...(await checkToolList(run, session.client)));
      problems.push(...(await checkWallet(run, session.client)));
    } catch (err) {
      const e = describeError(err);
      run.say(`    FAIL: ${e.line}`);
      problems.push(e.line);
    }
    if (problems.length) return verdict(run, EXIT.check, `${problems.length} problem(s)${run.args.pay ? "; pay not tried" : ""}`);
    if (!run.args.pay) return verdict(run, EXIT.ok, "connect, tools/list and wallet");
    const code = await followPay(run, session.client, run.args.pay);
    const what = { [EXIT.ok]: "connect, tools/list, wallet and pay", [EXIT.unpaid]: "the pay ended without paying", [EXIT.unsettled]: "the pay is not settled" }[code] ?? "pay";
    return verdict(run, code, what);
  } finally {
    await session.close();
  }
}

// ── main ──────────────────────────────────────────────────────────────────

export interface MainDeps {
  /** Default: process.env, after the repo's .env. */
  env?: Record<string, string | undefined>;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Replaces global fetch for the HTTP transport (tests). */
  fetch?: FetchLike;
}

export async function main(argv: string[], deps: MainDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const err = deps.err ?? ((line: string) => console.error(line));
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(`${e.message}\n\n${USAGE}`);
    return EXIT.usage;
  }
  if (args.help) {
    out(USAGE);
    return EXIT.ok;
  }
  if (!deps.env) loadDotEnv();
  let env: Record<string, string | undefined> = deps.env ?? process.env;

  let offline: { close(): Promise<void> } | null = null;
  try {
    if (args.offline) {
      out("starting pera's API over the offline test kit (PGlite, fake Privy and chain)…");
      // Loaded only here: the test kit pulls in PGlite.
      const { startOfflinePera } = await import("./lib/smoke/offline");
      const pera = await startOfflinePera();
      offline = pera;
      env = { ...env, PERA_API_URL: pera.apiUrl, PERA_TOKEN: pera.token };
    }
    let endpoint: URL;
    let token: string;
    try {
      endpoint = mcpEndpoint(env.PERA_API_URL);
      token = readToken(env.PERA_TOKEN);
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      err(e.message);
      return EXIT.usage;
    }
    const redact = redactor(token);
    return await runSmoke({
      args,
      endpoint,
      token,
      say: (line) => out(redact(line)),
      warn: (line) => err(redact(line)),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
  } finally {
    await offline?.close();
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      const message = e instanceof Error ? e.message : String(e);
      console.error(`error: ${redactor(process.env.PERA_TOKEN?.trim() ?? "")(message)}`);
      process.exit(EXIT.usage);
    },
  );
}
