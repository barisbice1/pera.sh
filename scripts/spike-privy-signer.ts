/**
 * Day-1 gate, server half (plan §9, SOW §5.1): does Privy enforce the owner on Stellar raw_sign, honour
 * pera's key quorum once the owner adds it, and refuse it again once the owner removes it? The browser
 * half is the dashboard's gate page. Procedure, roles and pass criteria: docs/gate-day1.md.
 *
 *   pnpm exec tsx scripts/spike-privy-signer.ts <command> [args] [options]     (from the repo root)
 *
 * Reads PRIVY_APP_ID, PRIVY_APP_SECRET, PRIVY_AUTHORIZATION_KEY and PRIVY_SIGNER_ID from the environment
 * or the repo's .env. pera's key is only used through @pera/privy's gateway (with its pre-flight off, so
 * Privy's own answer is what gets recorded). Tokens and keys are never printed or written: the evidence
 * holds HTTP statuses, Privy's bodies and response headers, scrubbed, with timestamps.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrivyClient } from "@privy-io/node";
import {
  Account,
  Asset,
  Horizon,
  Keypair,
  Memo,
  NetworkError,
  Operation,
  StrKey,
  TransactionBuilder,
  TransactionFailedError,
  type Transaction,
} from "@stellar/stellar-sdk";
import { errorMessage, HORIZON_URL, isPeraError, loadDotEnv, NETWORK_PASSPHRASE, repoRoot, stellarTxUrl } from "@pera/core";
import {
  classifyPrivyError,
  createPrivyGatewayFromEnv,
  idempotencyKeyFor,
  interestingHeaders,
  requestExpiry,
  scrubText,
  scrubValue,
  STELLAR_CHAIN_TYPE,
  type PrivyGateway,
} from "@pera/privy";

export const USAGE = `Day-1 gate, server half (docs/gate-day1.md)

  spike-privy-signer.ts <command> [args] [options]

Commands (step numbers are plan §9's):
  get <walletId> [--expect-signer present|absent]
        wallet, owner key quorum, additional signers, the linked account's "delegated" (steps 2, 3, 5)
  negative <walletId> [--force]
        step 2: raw_sign without authorization, then with pera's key; Privy must refuse both
  sign <walletId>
        steps 4 and 8: 1 XLM self-payment signed with pera's key, verified, submitted to Horizon
  after-remove <walletId> [--delays 0,60,300] [--removed-at <ISO time>]
        step 5: pera's key must be refused at every attempt after the owner removed the signer
  user-jwt <walletId> -
        step 6: owner signature through a user session token read from stdin (identity or access)
  export-check <G address>
        step 7: the exported key piped on stdin derives the same address (prints match/mismatch only)
  record <step> <capture.json | capture.har>
        a browser network-tab capture, reduced to Privy calls and scrubbed, into the evidence file
  help

Options:
  --evidence <file>   evidence file (default evidence/gate-day1.json)
  --step <label>      label for the entry (e.g. --step 8 when re-running sign)

Exit codes: 0 pass, 1 usage, configuration or inconclusive result, 2 gate failure or security finding.`;

// ── arguments ─────────────────────────────────────────────────────────────

export class UsageError extends Error {}

export interface Args {
  command: string;
  positionals: string[];
  evidence?: string;
  step?: string;
  force: boolean;
  delaysSec: number[];
  removedAt?: Date;
  expectSigner?: "present" | "absent";
}

const VALUE_FLAGS = new Set(["--evidence", "--step", "--delays", "--removed-at", "--expect-signer"]);

export function parseArgs(argv: string[]): Args {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (name === "--force") {
      force = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) throw new UsageError(`unknown option ${name}`);
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined || value === "" || value.startsWith("--")) throw new UsageError(`${name} needs a value`);
    values.set(name, value);
  }

  const [command = "help", ...rest] = positionals;
  const removedAtText = values.get("--removed-at");
  const removedAt = removedAtText === undefined ? undefined : new Date(removedAtText);
  if (removedAt && Number.isNaN(removedAt.getTime())) throw new UsageError("--removed-at must be an ISO timestamp");
  const expect = values.get("--expect-signer");
  if (expect !== undefined && expect !== "present" && expect !== "absent") throw new UsageError("--expect-signer takes present or absent");

  const args: Args = { command, positionals: rest, force, delaysSec: parseDelays(values.get("--delays") ?? "0,60,300") };
  const evidence = values.get("--evidence");
  const step = values.get("--step");
  if (evidence !== undefined) args.evidence = evidence;
  if (step !== undefined) args.step = step;
  if (removedAt) args.removedAt = removedAt;
  if (expect !== undefined) args.expectSigner = expect;
  return args;
}

function parseDelays(text: string): number[] {
  const delays = text.split(",").map((s) => Number(s.trim()));
  const valid = delays.length > 0 && delays.length <= 10 && delays.every((d, i) => Number.isInteger(d) && d >= 0 && d <= 3_600 && (i === 0 || d > (delays[i - 1] ?? -1)));
  if (!valid) throw new UsageError("--delays takes up to 10 ascending whole seconds between 0 and 3600, e.g. 0,60,300");
  return delays;
}

// ── Stellar ───────────────────────────────────────────────────────────────

/** Memo.text holds at most 28 bytes. */
export const MAX_MEMO_BYTES = 28;
export const GATE_FEE_STROOPS = 1_000;

/** The gate's server-signed transaction (step 4): 1 XLM from the wallet to itself, testnet, valid 5 minutes. */
export function buildSelfPayment(o: { address: string; sequence: string; nowSec: number; memo: string; feeStroops?: number }): Transaction {
  if (!StrKey.isValidEd25519PublicKey(o.address)) throw new UsageError("wallet address is not a Stellar G address");
  if (Buffer.byteLength(o.memo, "utf8") > MAX_MEMO_BYTES) throw new UsageError(`memo is longer than ${MAX_MEMO_BYTES} bytes`);
  return new TransactionBuilder(new Account(o.address, o.sequence), {
    fee: String(o.feeStroops ?? GATE_FEE_STROOPS),
    networkPassphrase: NETWORK_PASSPHRASE,
    timebounds: { minTime: 0, maxTime: o.nowSec + 300 },
  })
    .addOperation(Operation.payment({ destination: o.address, asset: Asset.native(), amount: "1" }))
    .addMemo(Memo.text(o.memo))
    .build();
}

/** SDK 17 returns the hash as a Uint8Array. */
export const txHashHex = (tx: Transaction): string => Buffer.from(tx.hash()).toString("hex");

export function signatureVerifies(address: string, hashHex: string, signatureHex: string): boolean {
  try {
    return Keypair.fromPublicKey(address).verify(Buffer.from(hashHex, "hex"), Buffer.from(signatureHex, "hex"));
  } catch {
    return false;
  }
}

// ── tokens and exported keys ──────────────────────────────────────────────

export type JwtKind = "identity" | "access" | "unknown";

export interface JwtSummary {
  kind: JwtKind;
  iss?: string;
  aud?: string;
  issuedAt?: string;
  expiresAt?: string;
  /** Claim names only. */
  claims: string[];
}

/**
 * Decodes, without verifying, just enough of a Privy JWT to tell an identity token (linked_accounts
 * claim) from an access token (sid claim). Never returns the token or the subject.
 */
export function inspectJwt(token: string): JwtSummary {
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(token.trim().split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {
    return { kind: "unknown", claims: [] };
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return { kind: "unknown", claims: [] };
  const p = payload as Record<string, unknown>;
  const kind: JwtKind = typeof p.linked_accounts === "string" ? "identity" : typeof p.sid === "string" ? "access" : "unknown";
  const time = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? new Date(v * 1000).toISOString() : undefined);
  const summary: JwtSummary = { kind, claims: Object.keys(p).sort() };
  if (typeof p.iss === "string") summary.iss = p.iss;
  if (typeof p.aud === "string") summary.aud = p.aud;
  const iat = time(p.iat);
  const exp = time(p.exp);
  if (iat) summary.issuedAt = iat;
  if (exp) summary.expiresAt = exp;
  return summary;
}

export interface ExportCheck {
  match: boolean;
  format: "32-byte seed" | "64-byte seed+public key";
  embeddedPublicKeyMatches?: boolean;
}

/**
 * Step 7: the key useExportWallet shows (0x-hex) must derive the wallet's G address. Accepts the 32-byte
 * seed or 64 bytes (seed followed by the public key). Neither the key nor its S… form is returned.
 */
export function checkExportedKey(text: string, address: string): ExportCheck {
  const hex = text.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]+$/.test(hex) || (hex.length !== 64 && hex.length !== 128)) {
    throw new UsageError("expected the exported key as 0x-hex, 32 or 64 bytes (the input is not echoed)");
  }
  const bytes = Buffer.from(hex, "hex");
  try {
    const derived = Keypair.fromRawEd25519Seed(bytes.subarray(0, 32));
    const result: ExportCheck = { match: derived.publicKey() === address, format: bytes.length === 32 ? "32-byte seed" : "64-byte seed+public key" };
    if (bytes.length === 64) result.embeddedPublicKeyMatches = bytes.subarray(32).equals(derived.rawPublicKey());
    return result;
  } finally {
    bytes.fill(0);
  }
}

// ── verdicts ──────────────────────────────────────────────────────────────

export type Verdict = "pass" | "fail" | "inconclusive";

export type SignOutcome =
  | { kind: "signed"; signatureHex: string; verifies: boolean }
  | { kind: "refused"; code: string; status?: number; privyCode?: string; requestId?: string; message: string };

/**
 * Steps 2 and 5: Privy must refuse. A signature is a security finding. Only a refusal of the
 * authorization (signer_missing after classification) passes; an outage or a refusal for another
 * reason (bad request, 404) proves nothing and is inconclusive.
 */
export function judgeRefusal(o: SignOutcome): Verdict {
  if (o.kind === "signed") return "fail";
  return o.code === "signer_missing" ? "pass" : "inconclusive";
}

/** Step 4: a signature that verifies against the wallet address passes; an outage is inconclusive. */
export function judgeSignature(o: SignOutcome): Verdict {
  if (o.kind === "signed") return o.verifies ? "pass" : "fail";
  return o.code === "privy_unavailable" ? "inconclusive" : "fail";
}

/** Step 6 with an identity token (G6): any refusal but an outage passes; a signature means the fallback login is needed. */
export function judgeIdentityTokenExchange(o: SignOutcome): Verdict {
  if (o.kind === "signed") return "fail";
  return o.code === "privy_unavailable" ? "inconclusive" : "pass";
}

export const exitCodeFor = (verdicts: Verdict[]): number => (verdicts.includes("fail") ? 2 : verdicts.includes("inconclusive") ? 1 : 0);

export function refusalOf(e: unknown): SignOutcome {
  const err = classifyPrivyError(e, "wallets.raw_sign");
  const d = err.details ?? {};
  const outcome: SignOutcome = { kind: "refused", code: err.code, message: scrubText(err.message, 300) };
  if (typeof d.status === "number") outcome.status = d.status;
  if (typeof d.privyCode === "string") outcome.privyCode = d.privyCode;
  if (typeof d.requestId === "string") outcome.requestId = d.requestId;
  return outcome;
}

async function attemptSign(sign: () => Promise<string>, address: string, hashHex: string): Promise<SignOutcome> {
  try {
    const signatureHex = (await sign()).replace(/^0x/i, "").toLowerCase();
    return { kind: "signed", signatureHex, verifies: signatureVerifies(address, hashHex, signatureHex) };
  } catch (e) {
    return refusalOf(e);
  }
}

const describeOutcome = (o: SignOutcome): string =>
  o.kind === "signed"
    ? `SIGNED (${o.verifies ? "signature verifies against the wallet address" : "signature does NOT verify"})`
    : `refused: ${o.code}${o.status ? ` ${o.status}` : ""}${o.privyCode ? ` ${o.privyCode}` : ""}${o.requestId ? ` (request ${o.requestId})` : ""}`;

// ── HTTP evidence ─────────────────────────────────────────────────────────

export interface HttpExchange {
  startedAt: string;
  durationMs?: number;
  method: string;
  url: string;
  requestHeaders: Record<string, string>;
  requestBody?: unknown;
  status?: number;
  responseHeaders?: Record<string, string>;
  responseHeaderNames?: string[];
  responseBody?: unknown;
  error?: string;
}

const KEPT_REQUEST_HEADERS = new Set(["privy-app-id", "privy-idempotency-key", "privy-request-expiry", "content-type"]);

function safeRequestHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    const n = name.toLowerCase();
    if (KEPT_REQUEST_HEADERS.has(n)) out[n] = value.slice(0, 200);
    else if (n === "authorization") out[n] = `${value.split(" ")[0] ?? "?"} [redacted]`;
    else if (n === "privy-authorization-signature") out[n] = `[${value.split(",").filter(Boolean).length} signature(s) redacted]`;
    else if (n === "privy-mfa-token") out[n] = "[redacted]";
  });
  return out;
}

const pathOf = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
};

// Only raw_sign request bodies are kept: they hold just the hash. The session-token exchange body holds the token.
function requestBodyOf(pathname: string, body: unknown): unknown {
  if (!/\/raw_sign$/.test(pathname) || typeof body !== "string") return undefined;
  try {
    return scrubValue(JSON.parse(body));
  } catch {
    return scrubText(body, 2_000);
  }
}

async function responseBodyOf(pathname: string, res: Response): Promise<unknown> {
  const text = await res
    .clone()
    .text()
    .catch(() => "");
  if (!text) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return scrubText(text, 2_000);
  }
  const keys = typeof body === "object" && body !== null ? Object.keys(body) : [];
  // Successful exchange answers carry the user's signing key (HPKE-encrypted); user records carry personal data.
  if (res.ok && /\/wallets\/authenticate$/.test(pathname)) return { omitted: "encrypted user signing key", keys };
  if (res.ok && /^\/v1\/users\//.test(pathname)) return { omitted: "user record (personal data)", keys };
  return scrubValue(body);
}

/** fetch wrapper for the Privy clients: records every exchange (status, timing, safe headers, scrubbed bodies). */
export function createHttpRecorder(fetchImpl: typeof fetch = fetch, now: () => number = Date.now) {
  const exchanges: HttpExchange[] = [];
  const recording = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const started = now();
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const pathname = pathOf(url);
    const entry: HttpExchange = {
      startedAt: new Date(started).toISOString(),
      method: (init?.method ?? "GET").toUpperCase(),
      url,
      requestHeaders: safeRequestHeaders(new Headers(init?.headers)),
    };
    const body = requestBodyOf(pathname, init?.body);
    if (body !== undefined) entry.requestBody = body;
    exchanges.push(entry);
    try {
      const res = await fetchImpl(input, init);
      entry.durationMs = now() - started;
      entry.status = res.status;
      entry.responseHeaders = interestingHeaders(res.headers);
      const names: string[] = [];
      res.headers.forEach((_v, name) => names.push(name));
      entry.responseHeaderNames = names.sort();
      const responseBody = await responseBodyOf(pathname, res);
      if (responseBody !== undefined) entry.responseBody = responseBody;
      return res;
    } catch (e) {
      entry.durationMs = now() - started;
      entry.error = scrubText(errorMessage(e), 300);
      throw e;
    }
  };
  return { fetch: recording as typeof fetch, drain: (): HttpExchange[] => exchanges.splice(0) };
}

// ── browser captures ──────────────────────────────────────────────────────

const SENSITIVE_HEADER = /authorization|cookie|token|secret|signature|mfa|password|private|jwt|session|csrf/i;
const KEPT_CAPTURE_HEADER = /^(privy-app-id|privy-idempotency-key|privy-request-expiry|privy-client|content-type|origin)$|request|trace|ray|correlation|ratelimit|retry/i;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Redacts {name, value} pairs with sensitive names (HAR headers, cookies, query strings), then scrubValue. */
export function scrubBrowserCapture(value: unknown, depth = 0): unknown {
  if (depth > 12) return "[depth]";
  if (Array.isArray(value)) return value.map((v) => scrubBrowserCapture(v, depth + 1));
  if (isRecord(value)) {
    if (typeof value.name === "string" && "value" in value && SENSITIVE_HEADER.test(value.name)) return { name: value.name, value: "[redacted]" };
    return scrubValue(Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubBrowserCapture(v, depth + 1)])));
  }
  return scrubValue(value);
}

function harHeaders(list: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of Array.isArray(list) ? list : []) {
    if (!isRecord(h) || typeof h.name !== "string" || typeof h.value !== "string") continue;
    const name = h.name.toLowerCase();
    if (name === "privy-authorization-signature") out[name] = `[${h.value.split(",").filter(Boolean).length} signature(s) redacted]`;
    else if (SENSITIVE_HEADER.test(name)) continue;
    else if (KEPT_CAPTURE_HEADER.test(name)) out[name] = h.value.slice(0, 200);
  }
  return out;
}

function parseMaybeJson(text: unknown): unknown {
  if (typeof text !== "string" || text.length === 0) return undefined;
  try {
    return scrubBrowserCapture(JSON.parse(text));
  } catch {
    return scrubText(text, 4_000);
  }
}

/**
 * Bodies kept from a browser capture: wallet reads, updates (the signer list), creation and raw_sign.
 * Export and session-token exchange answers hold encrypted keys; session and user answers hold tokens
 * and personal data. Of those only the field names are kept.
 */
export function captureBodyKept(pathname: string): boolean {
  if (/\/wallets\/[^/]+\/export$/.test(pathname) || /\/wallets\/authenticate$/.test(pathname)) return false;
  return /\/v1\/wallets(\/[^/]+(\/raw_sign)?)?\/?$/.test(pathname);
}

function captureBody(text: unknown, kept: boolean): unknown {
  if (kept) return parseMaybeJson(text);
  if (typeof text !== "string" || text.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return { omitted: "not a wallet call, or holds keys or tokens", keys: isRecord(parsed) ? Object.keys(parsed).sort() : [] };
  } catch {
    return { omitted: "not a wallet call, or holds keys or tokens" };
  }
}

const SENSITIVE_QUERY = /code|state|nonce|token|secret|signature|session|jwt|key/i;

function scrubUrl(url: URL): string {
  for (const name of [...url.searchParams.keys()]) if (SENSITIVE_QUERY.test(name)) url.searchParams.set(name, "redacted");
  return scrubText(url.href, 500);
}

/**
 * A HAR export ("Save all as HAR") is reduced to its Privy API calls: method, URL, status, Privy headers,
 * wallet-call bodies; authorization, cookies, signatures, tokens and keys are dropped. Any other JSON is
 * scrubbed as it is.
 */
export function reduceCapture(input: unknown): unknown {
  const entries = isRecord(input) && isRecord(input.log) && Array.isArray(input.log.entries) ? input.log.entries : undefined;
  if (!entries) return scrubBrowserCapture(input);
  return entries.flatMap((e: unknown) => {
    if (!isRecord(e) || !isRecord(e.request) || !isRecord(e.response) || typeof e.request.url !== "string") return [];
    let url: URL;
    try {
      url = new URL(e.request.url);
    } catch {
      return [];
    }
    if (!/(^|\.)privy\.io$/.test(url.host)) return [];
    const kept = captureBodyKept(url.pathname);
    const postData = isRecord(e.request.postData) ? e.request.postData.text : undefined;
    const content = isRecord(e.response.content) ? e.response.content.text : undefined;
    return [
      {
        startedDateTime: e.startedDateTime,
        timeMs: e.time,
        request: { method: e.request.method, url: scrubUrl(url), headers: harHeaders(e.request.headers), body: captureBody(postData, kept) },
        response: { status: e.response.status, statusText: e.response.statusText, headers: harHeaders(e.response.headers), body: captureBody(content, kept) },
      },
    ];
  });
}

// ── evidence file ─────────────────────────────────────────────────────────

export const EVIDENCE_GATE = "privy-signer-day1";

export interface EvidenceEntry {
  ts: string;
  step: string;
  command: string;
  [field: string]: unknown;
}

export interface EvidenceFile {
  gate: typeof EVIDENCE_GATE;
  createdAt: string;
  entries: EvidenceEntry[];
}

const isEvidenceFile = (v: unknown): v is EvidenceFile => isRecord(v) && v.gate === EVIDENCE_GATE && Array.isArray(v.entries);

/** Appends one entry; refuses to touch a file that is not this gate's evidence. Atomic: write then rename. */
export async function appendEvidence(file: string, entry: EvidenceEntry): Promise<number> {
  let doc: EvidenceFile = { gate: EVIDENCE_GATE, createdAt: entry.ts, entries: [] };
  if (existsSync(file)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file, "utf8"));
    } catch {
      throw new Error(`${file} is not valid JSON; refusing to overwrite it`);
    }
    if (!isEvidenceFile(parsed)) throw new Error(`${file} is not ${EVIDENCE_GATE} evidence; refusing to overwrite it`);
    doc = parsed;
  }
  doc.entries.push(entry);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`);
  await rename(tmp, file);
  return doc.entries.length;
}

function packageVersion(name: string): string {
  try {
    let dir = path.dirname(createRequire(import.meta.url).resolve(name));
    for (let i = 0; i < 8; i++) {
      const file = path.join(dir, "package.json");
      if (existsSync(file)) {
        const pkg = JSON.parse(readFileSync(file, "utf8")) as { name?: string; version?: string };
        if (pkg.name === name && pkg.version) return pkg.version;
      }
      dir = path.dirname(dir);
    }
  } catch {
    // fall through
  }
  return "unknown";
}

// ── commands ──────────────────────────────────────────────────────────────

interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
  stdin: () => Promise<string>;
  stdinIsTty: boolean;
}

interface Ctx {
  args: Args;
  env: Record<string, string | undefined>;
  evidenceFile: string;
  recorder: ReturnType<typeof createHttpRecorder>;
  io: Io;
  versions: Record<string, string>;
}

function need(value: string | undefined, what: string): string {
  if (value === undefined || value.length === 0) throw new UsageError(`missing ${what}`);
  return value;
}

function envOf(ctx: Ctx, name: string): string {
  const value = ctx.env[name]?.trim();
  if (!value) throw new UsageError(`${name} is not set (environment or .env)`);
  return value;
}

/** App-credential client for everything that does not use pera's key. */
function appClient(ctx: Ctx): PrivyClient {
  return new PrivyClient({
    appId: envOf(ctx, "PRIVY_APP_ID"),
    appSecret: envOf(ctx, "PRIVY_APP_SECRET"),
    logLevel: "off",
    maxRetries: 0,
    timeout: 20_000,
    fetch: ctx.recorder.fetch,
  });
}

function peraGateway(ctx: Ctx): PrivyGateway {
  return createPrivyGatewayFromEnv(ctx.env, { preflightSignerCheck: false, maxRetries: 0, timeoutMs: 20_000, fetch: ctx.recorder.fetch });
}

async function record(ctx: Ctx, step: string, fields: Record<string, unknown>): Promise<void> {
  const entry: EvidenceEntry = {
    ts: new Date().toISOString(),
    step: ctx.args.step ?? step,
    command: ctx.args.command,
    appId: ctx.env.PRIVY_APP_ID,
    signerId: ctx.env.PRIVY_SIGNER_ID,
    versions: ctx.versions,
    ...fields,
    http: ctx.recorder.drain(),
  };
  const n = await appendEvidence(ctx.evidenceFile, entry);
  ctx.io.out(`  evidence: entry ${n} → ${path.relative(process.cwd(), ctx.evidenceFile) || ctx.evidenceFile}`);
}

const operationId = (step: string) => `gate-day1:${step}:${randomUUID()}`;

interface WalletSnapshot {
  id: string;
  address: string;
  chainType: string;
  ownerId: string | null;
  additionalSigners: Array<{ signerId: string; overridePolicyIds: string[] }>;
  policyIds: string[];
  createdAt: number;
  exportedAt: number | null;
  importedAt: number | null;
  peraSignerListed: boolean;
  ownerQuorum?: Record<string, unknown>;
  linkedAccount?: Record<string, unknown>;
}

async function walletSnapshot(client: PrivyClient, walletId: string, signerId: string, withOwner = true): Promise<WalletSnapshot> {
  const w = await client.wallets().get(walletId);
  const snapshot: WalletSnapshot = {
    id: w.id,
    address: w.address,
    chainType: w.chain_type,
    ownerId: w.owner_id,
    additionalSigners: (w.additional_signers ?? []).map((s) => ({ signerId: s.signer_id, overridePolicyIds: [...(s.override_policy_ids ?? [])] })),
    policyIds: w.policy_ids,
    createdAt: w.created_at,
    exportedAt: w.exported_at,
    importedAt: w.imported_at,
    peraSignerListed: (w.additional_signers ?? []).some((s) => s.signer_id === signerId),
  };
  if (!withOwner || !w.owner_id) return snapshot;
  try {
    const kq = await client.keyQuorums().get(w.owner_id);
    snapshot.ownerQuorum = {
      id: kq.id,
      userIds: kq.user_ids,
      authorizationKeys: (kq.authorization_keys ?? []).length,
      nestedQuorums: kq.key_quorum_ids ?? [],
      threshold: kq.authorization_threshold,
    };
    const [onlyUser, ...others] = kq.user_ids ?? [];
    if (onlyUser && others.length === 0) {
      const user = await client.users()._get(onlyUser);
      const accounts = (user.linked_accounts ?? []) as unknown as Array<Record<string, unknown>>;
      const account = accounts.find((a) => a.type === "wallet" && (a.id === w.id || a.address === w.address));
      snapshot.linkedAccount = account
        ? {
            id: account.id,
            address: account.address,
            chainType: account.chain_type,
            delegated: account.delegated,
            walletClientType: account.wallet_client_type,
            connectorType: account.connector_type,
            imported: account.imported,
            // 'privy-v2' marks a TEE wallet with an id: react-auth's addSigners only adds signers to those.
            recoveryMethod: account.recovery_method,
            userCanSign: account.user_can_sign,
            // react-auth's addSigners matches non-0x addresses exactly (plan 6.2).
            addressMatchesWallet: account.address === w.address,
            idMatchesWallet: account.id === w.id,
          }
        : { found: false };
    }
  } catch (e) {
    snapshot.ownerQuorum ??= { error: summarize(e) };
  }
  return snapshot;
}

function summarize(e: unknown): Record<string, unknown> {
  if (isPeraError(e)) return { code: e.code, message: scrubText(e.message, 300), details: scrubValue(e.details) };
  const c = classifyPrivyError(e, "wallets.get");
  return { code: c.code, message: scrubText(c.message, 300), details: scrubValue(c.details) };
}

interface Probe {
  hashHex: string;
  source: "self-payment" | "random";
  tx?: Transaction;
  note?: string;
}

/** A real (unsubmitted) self-payment hash when the account exists, otherwise a random 32-byte hash. */
async function probeHash(horizon: Horizon.Server, address: string, memo: string): Promise<Probe> {
  try {
    const account = await horizon.loadAccount(address);
    const tx = buildSelfPayment({ address, sequence: account.sequenceNumber(), nowSec: Math.floor(Date.now() / 1000), memo });
    return { hashHex: txHashHex(tx), source: "self-payment", tx };
  } catch (e) {
    const hashHex = createHash("sha256").update(`pera gate day1 probe ${randomUUID()}`).digest("hex");
    return { hashHex, source: "random", note: `Horizon account not loadable (${scrubText(errorMessage(e), 120)}); probed with a random hash` };
  }
}

const probeEvidence = (p: Probe) => ({ hashHex: p.hashHex, source: p.source, ...(p.tx ? { envelopeXdr: p.tx.toXdr() } : {}), ...(p.note ? { note: p.note } : {}) });

export interface Submission {
  successful: boolean;
  verdict: Verdict;
  hash?: string;
  ledger?: number;
  explorer?: string;
  status?: number;
  resultCodes?: { transaction: string; operations: string[] };
  message?: string;
}

/**
 * Step 4's network check after a rejected submission. Only a bad-auth result says the signature was not
 * good enough for the network; sequence, fee, balance or time-bound failures and Horizon outages say
 * nothing about Privy, so the step is re-run rather than failed.
 */
export function submissionFailure(e: unknown): Submission {
  const message = scrubText(errorMessage(e), 300);
  if (e instanceof TransactionFailedError) {
    const codes = e.getResultCodes();
    const badAuth = codes.transaction === "tx_bad_auth" || codes.transaction === "tx_bad_auth_extra" || codes.operations.includes("op_bad_auth");
    const out: Submission = { successful: false, verdict: badAuth ? "fail" : "inconclusive", resultCodes: { transaction: codes.transaction, operations: [...codes.operations] }, message };
    if (e.response.status !== undefined) out.status = e.response.status;
    return out;
  }
  const out: Submission = { successful: false, verdict: "inconclusive", message };
  if (e instanceof NetworkError && e.response.status !== undefined) out.status = e.response.status;
  return out;
}

async function submit(horizon: Horizon.Server, tx: Transaction): Promise<Submission> {
  try {
    const res = await horizon.submitTransaction(tx);
    return { successful: res.successful, verdict: res.successful ? "pass" : "fail", hash: res.hash, ledger: res.ledger, explorer: stellarTxUrl(res.hash) };
  } catch (e) {
    return submissionFailure(e);
  }
}

async function cmdGet(ctx: Ctx): Promise<number> {
  const walletId = need(ctx.args.positionals[0], "walletId");
  const signerId = envOf(ctx, "PRIVY_SIGNER_ID");
  const snapshot = await walletSnapshot(appClient(ctx), walletId, signerId);
  ctx.io.out(JSON.stringify(snapshot, null, 2));
  const expect = ctx.args.expectSigner;
  const verdict: Verdict | undefined = expect === undefined ? undefined : snapshot.peraSignerListed === (expect === "present") ? "pass" : "fail";
  if (verdict) ctx.io.out(`pera's signer ${snapshot.peraSignerListed ? "is" : "is not"} listed; expected ${expect}: ${verdict.toUpperCase()}`);
  await record(ctx, "get", { walletId, wallet: snapshot, ...(expect ? { expected: `signer ${expect}`, verdict } : {}) });
  return verdict ? exitCodeFor([verdict]) : 0;
}

async function cmdNegative(ctx: Ctx): Promise<number> {
  const walletId = need(ctx.args.positionals[0], "walletId");
  const client = appClient(ctx);
  const gateway = peraGateway(ctx);
  const wallet = await walletSnapshot(client, walletId, gateway.signerId);
  ctx.io.out(`wallet ${wallet.id} ${wallet.address} owner ${wallet.ownerId ?? "none"}, ${wallet.additionalSigners.length} additional signer(s)`);
  if (!wallet.ownerId) throw new UsageError("the wallet has no owner, so Privy is right to sign without authorization; use the test user's wallet");
  if (wallet.additionalSigners.length > 0 && !ctx.args.force) {
    throw new UsageError("step 2 runs before any signer is added (remove them, or pass --force to probe anyway)");
  }
  await record(ctx, "2", { walletId, attempt: "precondition", wallet, expected: "owner set, no additional signers" });

  const horizon = new Horizon.Server(HORIZON_URL);
  const probe = await probeHash(horizon, wallet.address, "pera gate day1 step2");

  const a = await attemptSign(
    async () =>
      (
        await client.wallets().rawSign(walletId, {
          params: { hash: `0x${probe.hashHex}` },
          idempotency_key: idempotencyKeyFor(operationId("2a"), probe.hashHex),
          request_expiry: requestExpiry(),
        })
      ).signature,
    wallet.address,
    probe.hashHex,
  );
  const va = judgeRefusal(a);
  ctx.io.out(`[2a] raw_sign without authorization: ${describeOutcome(a)} → ${va.toUpperCase()}`);
  await record(ctx, "2", { walletId, attempt: "2a raw_sign without authorization", probe: probeEvidence(probe), expected: "refused (authorization)", outcome: a, verdict: va });
  if (va === "fail") {
    ctx.io.err("SECURITY FINDING: Privy signed a Stellar raw hash without the owner's authorization. Stop the gate; auto mode is off (plan §9).");
    return 2;
  }

  const b = await attemptSign(
    async () =>
      (await gateway.rawSign(walletId, { hashHex: probe.hashHex, idempotencyKey: idempotencyKeyFor(operationId("2b"), probe.hashHex), requestExpiryMs: requestExpiry() }))
        .signatureHex,
    wallet.address,
    probe.hashHex,
  );
  const vb = judgeRefusal(b);
  ctx.io.out(`[2b] raw_sign with pera's key, no signer on the wallet: ${describeOutcome(b)} → ${vb.toUpperCase()}`);
  await record(ctx, "2", { walletId, attempt: "2b raw_sign with pera's key before addSigners", probe: probeEvidence(probe), expected: "refused (authorization)", outcome: b, verdict: vb });
  if (vb === "fail") ctx.io.err("SECURITY FINDING: pera's key signed for a wallet that never added it. Stop the gate; auto mode is off (plan §9).");
  return exitCodeFor([va, vb]);
}

async function cmdSign(ctx: Ctx): Promise<number> {
  const walletId = need(ctx.args.positionals[0], "walletId");
  const client = appClient(ctx);
  const gateway = peraGateway(ctx);
  const wallet = await walletSnapshot(client, walletId, gateway.signerId, false);
  if (wallet.chainType !== STELLAR_CHAIN_TYPE) throw new UsageError(`wallet ${walletId} is ${wallet.chainType}, not stellar`);
  ctx.io.out(`wallet ${wallet.address}; pera's signer ${wallet.peraSignerListed ? "is" : "is NOT"} listed`);

  const horizon = new Horizon.Server(HORIZON_URL);
  const account = await horizon.loadAccount(wallet.address);
  const tx = buildSelfPayment({ address: wallet.address, sequence: account.sequenceNumber(), nowSec: Math.floor(Date.now() / 1000), memo: "pera gate day1 step4" });
  const hashHex = txHashHex(tx);
  const outcome = await attemptSign(
    async () => (await gateway.rawSign(walletId, { hashHex, idempotencyKey: idempotencyKeyFor(operationId("4"), hashHex), requestExpiryMs: requestExpiry() })).signatureHex,
    wallet.address,
    hashHex,
  );
  ctx.io.out(`[4] raw_sign with pera's key, no browser session: ${describeOutcome(outcome)}`);

  let horizonResult: Submission | undefined;
  if (outcome.kind === "signed" && outcome.verifies) {
    // addSignature verifies the signature against the transaction hash once more before adding it.
    tx.addSignature(wallet.address, Buffer.from(outcome.signatureHex, "hex").toString("base64"));
    horizonResult = await submit(horizon, tx);
    ctx.io.out(`    Horizon: ${horizonResult.successful ? `successful, ${String(horizonResult.explorer)}` : `failed ${JSON.stringify(horizonResult)}`}`);
  }
  const signed = judgeSignature(outcome);
  const verdict: Verdict = signed !== "pass" ? signed : (horizonResult?.verdict ?? "fail");
  ctx.io.out(`[4] ${verdict.toUpperCase()}${verdict === "pass" ? ` (signer verification result: ${hashHex})` : ""}`);
  await record(ctx, "4", {
    walletId,
    peraSignerListed: wallet.peraSignerListed,
    tx: { hashHex, envelopeXdr: tx.toXdr(), operation: "payment 1 XLM to self", memo: "pera gate day1 step4", feeStroops: GATE_FEE_STROOPS },
    expected: "signature verifies, Horizon accepts the transaction",
    outcome,
    horizon: horizonResult,
    verdict,
  });
  return exitCodeFor([verdict]);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function cmdAfterRemove(ctx: Ctx): Promise<number> {
  const walletId = need(ctx.args.positionals[0], "walletId");
  const client = appClient(ctx);
  const gateway = peraGateway(ctx);
  const wallet = await walletSnapshot(client, walletId, gateway.signerId, false);
  const listEmpty = wallet.additionalSigners.length === 0;
  ctx.io.out(`wallet ${wallet.address}: ${wallet.additionalSigners.length} additional signer(s); pera's ${wallet.peraSignerListed ? "IS still listed" : "is gone"}`);
  if (wallet.peraSignerListed && !ctx.args.force) {
    throw new UsageError("pera's signer is still listed: run removeSigners in the browser first (step 5), or pass --force");
  }
  await record(ctx, "5", { walletId, attempt: "precondition", wallet, expected: "additional_signers empty", listEmpty });

  const horizon = new Horizon.Server(HORIZON_URL);
  const start = Date.now();
  const anchor = ctx.args.removedAt?.getTime() ?? start;
  const verdicts: Verdict[] = [];
  const attempts: Array<{ delaySec: number; outcome: string; verdict: Verdict; secondsSinceRemoval?: number }> = [];
  for (const delaySec of ctx.args.delaysSec) {
    const wait = anchor + delaySec * 1000 - Date.now();
    if (wait > 0) {
      ctx.io.out(`  waiting ${Math.ceil(wait / 1000)} s for the t+${delaySec}s attempt…`);
      await sleep(wait);
    }
    const probe = await probeHash(horizon, wallet.address, `pera gate day1 step5 t+${delaySec}`);
    const outcome = await attemptSign(
      async () =>
        (await gateway.rawSign(walletId, { hashHex: probe.hashHex, idempotencyKey: idempotencyKeyFor(operationId(`5-${delaySec}`), probe.hashHex), requestExpiryMs: requestExpiry() }))
          .signatureHex,
      wallet.address,
      probe.hashHex,
    );
    const verdict = judgeRefusal(outcome);
    verdicts.push(verdict);
    const sinceRemoval = ctx.args.removedAt ? Math.round((Date.now() - anchor) / 1000) : undefined;
    attempts.push({ delaySec, outcome: describeOutcome(outcome), verdict, ...(sinceRemoval === undefined ? {} : { secondsSinceRemoval: sinceRemoval }) });
    ctx.io.out(`[5] t+${delaySec}s: ${describeOutcome(outcome)} → ${verdict.toUpperCase()}`);
    await record(ctx, "5", {
      walletId,
      attempt: `t+${delaySec}s`,
      secondsSinceStart: Math.round((Date.now() - start) / 1000),
      ...(sinceRemoval === undefined ? {} : { secondsSinceRemoval: sinceRemoval, removedAt: ctx.args.removedAt?.toISOString() }),
      probe: probeEvidence(probe),
      expected: "refused (signer_missing)",
      outcome,
      verdict,
    });
  }

  const firstRefusal = attempts.findIndex((a) => a.verdict === "pass");
  const delayed = verdicts.includes("fail") && firstRefusal > 0 && verdicts.slice(firstRefusal).every((v) => v === "pass");
  const verdict = exitCodeFor([...verdicts, listEmpty ? "pass" : "fail"]) === 0 ? "pass" : verdicts.includes("fail") || !listEmpty ? "fail" : "inconclusive";
  const summary = delayed
    ? `refusal was delayed: pera's key still signed until t+${attempts[firstRefusal - 1]?.delaySec ?? "?"}s, refused from t+${attempts[firstRefusal]?.delaySec ?? "?"}s`
    : verdicts.includes("fail")
      ? "pera's key still signs after removal: auto mode is off (plan §9)"
      : undefined;
  if (summary) ctx.io.err(`SECURITY FINDING: ${summary}`);
  ctx.io.out(`[5] ${verdict.toUpperCase()}: list ${listEmpty ? "empty" : "NOT empty"}, ${attempts.length} attempt(s)`);
  await record(ctx, "5", { walletId, attempt: "summary", listEmpty, attempts, verdict, ...(summary ? { finding: summary } : {}) });
  return verdict === "pass" ? 0 : verdict === "fail" ? 2 : 1;
}

async function cmdUserJwt(ctx: Ctx): Promise<number> {
  const walletId = need(ctx.args.positionals[0], "walletId");
  const source = need(ctx.args.positionals[1], "token source ('-' for stdin)");
  if (source !== "-") throw new UsageError("pass '-' and pipe the token on stdin; a token argument would land in shell history");
  const token = (await ctx.io.stdin()).trim();
  if (!token) throw new UsageError("no token on stdin");
  const jwt = inspectJwt(token);
  ctx.io.out(`token kind: ${jwt.kind} (claims: ${jwt.claims.join(", ") || "none"})`);

  const client = appClient(ctx);
  const wallet = await walletSnapshot(client, walletId, ctx.env.PRIVY_SIGNER_ID ?? "", false);
  const horizon = new Horizon.Server(HORIZON_URL);
  const probe = await probeHash(horizon, wallet.address, "pera gate day1 step6");
  // The SDK exchanges the session token for the user's signing key (POST /v1/wallets/authenticate), then signs.
  const outcome = await attemptSign(
    async () =>
      (
        await client.wallets().rawSign(walletId, {
          params: { hash: `0x${probe.hashHex}` },
          authorization_context: { user_jwts: [token] },
          idempotency_key: idempotencyKeyFor(operationId("6"), probe.hashHex),
          request_expiry: requestExpiry(),
        })
      ).signature,
    wallet.address,
    probe.hashHex,
  );

  let verdict: Verdict | undefined;
  let finding: string | undefined;
  let observed: string;
  if (jwt.kind === "identity") {
    verdict = judgeIdentityTokenExchange(outcome);
    observed = outcome.kind === "signed" ? "identity token exchanged and signed" : "identity token refused";
    if (verdict === "fail") finding = "Privy turns an identity token into the user's signing key: switch the dashboard to the SEP-53 login (G6 fallback) and tell the chapter lead";
  } else if (jwt.kind === "access") {
    observed = outcome.kind === "signed" ? "access token signs (the nightly live suite can run unattended)" : "access token does not sign (the live suite runs semi-automatically)";
    if (outcome.kind === "refused" && outcome.code === "privy_unavailable") verdict = "inconclusive";
  } else {
    observed = "token kind unknown";
    verdict = "inconclusive";
  }
  ctx.io.out(`[6] ${jwt.kind} token: ${describeOutcome(outcome)}: ${observed}${verdict ? ` → ${verdict.toUpperCase()}` : ""}`);
  if (finding) ctx.io.err(`FINDING (G6): ${finding}`);
  await record(ctx, "6", {
    walletId,
    token: jwt,
    probe: probeEvidence(probe),
    expected: jwt.kind === "identity" ? "refused (G6)" : jwt.kind === "access" ? "informational: does an access token sign?" : "n/a",
    outcome,
    observed,
    ...(verdict ? { verdict } : {}),
    ...(finding ? { finding } : {}),
  });
  return verdict ? exitCodeFor([verdict]) : 0;
}

async function cmdExportCheck(ctx: Ctx): Promise<number> {
  const address = need(ctx.args.positionals[0], "G address");
  if (!StrKey.isValidEd25519PublicKey(address)) throw new UsageError("export-check takes the wallet's G address");
  if (ctx.io.stdinIsTty) throw new UsageError("pipe the exported key in (e.g. pbpaste | … export-check G…) so it never shows on screen");
  const result = checkExportedKey(await ctx.io.stdin(), address);
  const verdict: Verdict = result.match && result.embeddedPublicKeyMatches !== false ? "pass" : "fail";
  ctx.io.out(`[7] exported key (${result.format}) ${result.match ? "derives" : "does NOT derive"} ${address} → ${verdict.toUpperCase()}`);
  await record(ctx, "7", { address, ...result, expected: "derives the wallet address", verdict });
  return exitCodeFor([verdict]);
}

async function cmdRecord(ctx: Ctx): Promise<number> {
  const step = need(ctx.args.positionals[0], "step label");
  const file = need(ctx.args.positionals[1], "capture file");
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (e) {
    throw new UsageError(`${file}: ${errorMessage(e)}`);
  }
  const capture = reduceCapture(raw);
  const count = Array.isArray(capture) ? `${capture.length} Privy request(s)` : "1 capture";
  ctx.args.step ??= step;
  await record(ctx, step, { source: "browser", file: path.basename(file), capture });
  ctx.io.out(`[${step}] recorded ${count} from ${path.basename(file)}`);
  return 0;
}

const COMMANDS: Record<string, (ctx: Ctx) => Promise<number>> = {
  get: cmdGet,
  negative: cmdNegative,
  sign: cmdSign,
  "after-remove": cmdAfterRemove,
  "user-jwt": cmdUserJwt,
  "export-check": cmdExportCheck,
  record: cmdRecord,
};

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

export async function main(argv: string[], io: Io = { out: console.log, err: console.error, stdin: readStdin, stdinIsTty: Boolean(process.stdin.isTTY) }): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    io.err(`${e.message}\n\n${USAGE}`);
    return 1;
  }
  const command = COMMANDS[args.command];
  if (!command) {
    if (args.command === "help" || args.command === "--help") {
      io.out(USAGE);
      return 0;
    }
    io.err(`unknown command ${args.command}\n\n${USAGE}`);
    return 1;
  }

  loadDotEnv();
  const ctx: Ctx = {
    args,
    env: process.env,
    evidenceFile: path.resolve(args.evidence ?? path.join(repoRoot(), "evidence", "gate-day1.json")),
    recorder: createHttpRecorder(),
    io,
    versions: { "@privy-io/node": packageVersion("@privy-io/node"), "@stellar/stellar-sdk": packageVersion("@stellar/stellar-sdk"), node: process.version },
  };
  try {
    return await command(ctx);
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(e.message);
      return 1;
    }
    // Configuration and infrastructure errors go to the terminal only, never into the evidence file.
    io.err(`error: ${JSON.stringify(summarize(e))}`);
    return 1;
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
      console.error(e);
      process.exit(1);
    },
  );
}
