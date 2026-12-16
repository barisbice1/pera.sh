/**
 * Evidence verifier (plan 10, SOW §6.1): checks every entry of evidence/evidence.json, keeps each
 * verified transaction's JSON in evidence/tx/<hash>.json and writes docs/evidence.md. Runs daily and
 * by hand in .github/workflows/evidence.yml, never in ci.yml (it needs the network).
 *
 *   pnpm evidence:verify [--offline] [--date YYYY-MM-DD] [--manifest <file>] [--out <file>] [--tx-dir <dir>]
 *
 * Stellar comes from Horizon testnet only; Base Sepolia from BASE_SEPOLIA_RPC_URL (default
 * https://sepolia.base.org), which is never printed or stored because it may carry an API key.
 * --offline reads only the stored JSON. Exit 0: no check failed; 1: a check failed; 2: usage error,
 * unreadable or invalid manifest.
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { http, type Transport } from "viem";
import { createFileStore, failedChecks, parseManifest, plainText, renderEvidenceMarkdown, reportCounts, tcpConnect, verifyEvidence, type EvidenceReport, type TcpConnect } from "./lib/evidence";

const ROOT = path.resolve(import.meta.dirname, "..");
export const DEFAULT_BASE_SEPOLIA_RPC_URL = "https://sepolia.base.org";

export interface CliArgs {
  offline: boolean;
  /** YYYY-MM-DD, or null for the run's UTC date. */
  date: string | null;
  manifest: string;
  out: string;
  txDir: string;
}

const USAGE = "usage: evidence-verify [--offline] [--date YYYY-MM-DD] [--manifest <file>] [--out <file>] [--tx-dir <dir>]";
const VALUE_FLAGS = ["--date", "--manifest", "--out", "--tx-dir"];

const isDate = (s: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);

/** Defaults are repo paths; given paths resolve against the working directory. */
export function parseArgs(argv: readonly string[], root: string = ROOT): CliArgs | { error: string } {
  const args: CliArgs = {
    offline: false,
    date: null,
    manifest: path.join(root, "evidence/evidence.json"),
    out: path.join(root, "docs/evidence.md"),
    txDir: path.join(root, "evidence/tx"),
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === "--offline") {
      args.offline = true;
      continue;
    }
    if (!VALUE_FLAGS.includes(flag)) return { error: `unknown argument ${JSON.stringify(plainText(flag, 40))}\n${USAGE}` };
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) return { error: `${flag} needs a value\n${USAGE}` };
    i++;
    if (flag === "--date") {
      if (!isDate(value)) return { error: "--date must be a date such as 2026-12-21" };
      args.date = value;
    } else if (flag === "--manifest") args.manifest = path.resolve(value);
    else if (flag === "--out") args.out = path.resolve(value);
    else args.txDir = path.resolve(value);
  }
  return args;
}

/** BASE_SEPOLIA_RPC_URL when set (empty counts as unset, as an unset Actions secret is), else the public endpoint. */
export function baseSepoliaRpcUrl(env: Record<string, string | undefined>): string | { error: string } {
  const url = env.BASE_SEPOLIA_RPC_URL?.trim() || DEFAULT_BASE_SEPOLIA_RPC_URL;
  // The value stays out of the message: it may carry an API key.
  return /^https?:\/\/\S+$/.test(url) ? url : { error: "BASE_SEPOLIA_RPC_URL must be an http(s) URL" };
}

/** One line per entry and host, then the failing checks; the full report is docs/evidence.md. */
export function summarize(report: EvidenceReport): string[] {
  const lines: string[] = [];
  for (const r of report.results) {
    const failed = failedChecks(r.checks);
    const state = failed.length ? "FAIL" : r.kind === "tx" && r.source === "archived" ? "archived" : r.checks.every((c) => c.status === "skipped") ? "skipped" : "ok";
    lines.push(`${state.padEnd(8)} ${r.entry.id}`);
    // Details can carry upstream text: plainText keeps terminal escapes and extra lines out of the log.
    for (const c of failed) lines.push(`         ${c.name}: ${plainText(c.detail)}`);
  }
  for (const d of report.domains) {
    const c = d.checks[0];
    const state = c?.status === "fail" ? "FAIL" : c?.status === "skipped" ? "skipped" : "ok";
    lines.push(`${state.padEnd(8)} ${d.domain.host} (retired)`);
    if (c?.status === "fail") lines.push(`         ${c.name}: ${plainText(c.detail)}`);
  }
  const counts = reportCounts(report);
  lines.push(`evidence: ${counts.checks} checks, ${counts.failed} failed${counts.skipped ? `, ${counts.skipped} skipped (offline)` : ""}`);
  return lines;
}

export interface CliDeps {
  fetch: typeof fetch;
  /** The TCP connect to a hackathon host's ports 443 and 80 (tcpConnect in production, a fake in tests). */
  connect: TcpConnect;
  env: Record<string, string | undefined>;
  /** The Base Sepolia transport for an RPC URL (viem http in production, a fake in tests). */
  baseTransport: (url: string) => Transport;
  /** The run's UTC date, used when --date is not given. */
  today: () => string;
  log: (line: string) => void;
  error: (line: string) => void;
  /** Repo root for the default paths. */
  root?: string;
}

const shown = (file: string): string => path.relative(process.cwd(), file) || file;

export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  const args = parseArgs(argv, deps.root);
  if ("error" in args) {
    deps.error(args.error);
    return 2;
  }
  let text: string;
  try {
    text = readFileSync(args.manifest, "utf8");
  } catch (e) {
    deps.error(`cannot read ${shown(args.manifest)}: ${e instanceof Error && "code" in e ? String(e.code) : "read error"}`);
    return 2;
  }
  const parsed = parseManifest(text);
  if (!parsed.ok) {
    deps.error(`invalid manifest ${shown(args.manifest)}:\n${parsed.issues.map((i) => `  ${plainText(i)}`).join("\n")}`);
    return 2;
  }
  const rpc = baseSepoliaRpcUrl(deps.env);
  if (typeof rpc !== "string") {
    deps.error(rpc.error);
    return 2;
  }

  const report = await verifyEvidence(parsed.manifest, {
    fetch: deps.fetch,
    connect: deps.connect,
    baseTransport: deps.baseTransport(rpc),
    store: createFileStore(args.txDir),
    offline: args.offline,
  });
  const outDir = path.dirname(args.out);
  const markdown = renderEvidenceMarkdown(parsed.manifest, report, {
    date: args.date ?? deps.today(),
    txHref: (hash) => path.relative(outDir, path.join(args.txDir, `${hash}.json`)).split(path.sep).join("/"),
  });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(args.out, markdown);

  for (const line of summarize(report)) deps.log(line);
  deps.log(`wrote ${shown(args.out)}`);
  return reportCounts(report).failed > 0 ? 1 : 0;
}

/** Real paths on both sides: started through a symlink, argv[1] is the link while import.meta.url is the file. */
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
  runCli(process.argv.slice(2), {
    fetch: globalThis.fetch,
    connect: tcpConnect,
    env: process.env,
    baseTransport: (url) => http(url, { timeout: 15_000, retryCount: 2 }),
    today: () => new Date().toISOString().slice(0, 10),
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      // URLs are cut from the message: the RPC URL may carry an API key.
      const message = e instanceof Error ? plainText(e.message, 200).replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>") : "unknown error";
      console.error(`evidence-verify: ${message}`);
      process.exitCode = 2;
    },
  );
}
