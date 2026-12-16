/**
 * Bridge recovery (plan 8, the owner without pera; plan 5.7, relayer recovery). A CCTP burn from
 * Stellar is final; what is left is the mint on Base Sepolia, and anyone may send it because pera burns
 * with destination_caller zero.
 *
 *   pnpm exec tsx scripts/bridge-resume.ts --hash <burn tx> [--recipient 0x…] [--amount <USDC>] [--calldata]
 *   pnpm exec tsx scripts/bridge-resume.ts --requeue <operation_id> [--dry-run]
 *
 * --hash reads Iris (domain 27) and Base Sepolia (usedNonces) and needs no pera at all; --calldata adds
 * the receiveMessage call for any Base Sepolia wallet. Nothing here signs or holds a key: the owner
 * sends the call from their own wallet. --requeue is for whoever runs pera: it puts a failed
 * bridge_transfers row back to burned so the relayer tries again.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createIrisClient, irisMessagesUrl, isAttested } from "@pera/cctp";
import { baseTxUrl, errorMessage, isPeraError, loadDotEnv, microToUsdc, stroopsToUsdc, usdcToStroops } from "@pera/core";
import { CCTP } from "@pera/core/constants";
import { openDb, type DbOrTx } from "@pera/db";
import { http, type Transport } from "viem";
import { baseSepolia } from "viem/chains";
import { createBaseReader, inspectBurn, receiveMessageCall, type BurnExpectations, type BurnMessage } from "./lib/bridge/burn";
import { requeueTransfer } from "./lib/bridge/requeue";

export const USAGE = `Bridge recovery: a Stellar → Base Sepolia CCTP burn after pera (plan 8, 5.7)

  bridge-resume.ts --hash <burn tx> [--recipient 0x…] [--amount <USDC>] [--calldata]
  bridge-resume.ts --requeue <operation_id> [--dry-run]

  --hash <burn tx>       the Stellar deposit_for_burn transaction (64 hex): Iris status for domain 27,
                         the attested message checked (destination domain 6, pera's burn fields), and
                         usedNonces on Base Sepolia. Read only; needs no pera
  --recipient <0x…>      your Base Sepolia address: the message must mint to it
  --amount <USDC>        the amount you burned, e.g. 0.3: the message must carry it
  --calldata             also print the MessageTransmitterV2.receiveMessage(message, attestation) call
                         (to, data) to send from any Base Sepolia wallet; it costs only gas
  --requeue <op id>      put a failed bridge transfer back to burned (attempts 0) so the relayer
                         tries again; needs DATABASE_URL (the API's Postgres)
  --dry-run              with --requeue: show what would change, change nothing

Environment (or the repo's .env):
  IRIS_URL               Circle Iris (default ${CCTP.irisUrl})
  BASE_SEPOLIA_RPC_URL   Base Sepolia JSON-RPC, read only (default ${baseSepolia.rpcUrls.default.http[0]})
  DATABASE_URL           --requeue only

Exit codes:
  --hash     0 attested and as expected (received on Base Sepolia, or ready to be); 1 usage,
             configuration, or a read that failed; 2 the attested message is not what pera burns
             (do not send it); 3 not attested yet (Iris has not seen the burn, or it is pending)
  --requeue  0 put back (with --dry-run: would be); 1 usage or configuration; 2 refused (no such
             transfer, not failed, or not a burn to Base Sepolia)`;

export const EXIT = { ok: 0, usage: 1, mismatch: 2, notAttested: 3, refused: 2 } as const;

// ── arguments ─────────────────────────────────────────────────────────────

export class UsageError extends Error {}

export type Args =
  | { command: "help" }
  | { command: "hash"; burnTx: string; recipient?: string; amountStroops?: bigint; calldata: boolean }
  | { command: "requeue"; operationId: string; dryRun: boolean };

const VALUE_FLAGS = new Set(["--hash", "--recipient", "--amount", "--requeue"]);
const BOOLEAN_FLAGS = new Set(["--calldata", "--dry-run", "--help"]);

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
    values.set(name, value.trim());
  }
  if (flags.has("--help")) return { command: "help" };

  const hash = values.get("--hash");
  const requeue = values.get("--requeue");
  if ((hash === undefined) === (requeue === undefined)) throw new UsageError("give exactly one of --hash or --requeue");

  if (requeue !== undefined) {
    for (const f of ["--recipient", "--amount"]) if (values.has(f)) throw new UsageError(`${f} goes with --hash`);
    if (flags.has("--calldata")) throw new UsageError("--calldata goes with --hash");
    if (requeue.length > 100) throw new UsageError("--requeue takes an operation id");
    return { command: "requeue", operationId: requeue, dryRun: flags.has("--dry-run") };
  }

  if (flags.has("--dry-run")) throw new UsageError("--dry-run goes with --requeue");
  if (!/^(?:0x)?[0-9a-fA-F]{64}$/.test(hash!)) throw new UsageError("--hash takes the 64-hex Stellar transaction hash of the burn");
  const args: Args = { command: "hash", burnTx: hash!.replace(/^0x/, "").toLowerCase(), calldata: flags.has("--calldata") };
  const recipient = values.get("--recipient");
  if (recipient !== undefined) {
    if (!/^0x(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(recipient)) throw new UsageError("--recipient takes an EVM address (0x + 40 hex) or its bytes32 form");
    args.recipient = recipient.toLowerCase();
  }
  const amount = values.get("--amount");
  if (amount !== undefined) {
    let stroops: bigint;
    try {
      stroops = usdcToStroops(amount);
    } catch {
      throw new UsageError("--amount takes the USDC amount burned, e.g. 0.3");
    }
    if (stroops <= 0n) throw new UsageError("--amount must be more than 0");
    args.amountStroops = stroops;
  }
  return args;
}

// ── --hash ────────────────────────────────────────────────────────────────

type Say = (line: string) => void;

function describeMessage(m: BurnMessage, n: number, total: number, say: Say): void {
  const head = total > 1 ? `message ${n + 1} of ${total}` : "message";
  if (m.iris.message === null) {
    say(`${head}: Iris status ${m.iris.status}${m.iris.delayReason ? ` (${m.iris.delayReason})` : ""}; no message yet`);
    return;
  }
  if (m.parsed === null) {
    say(`${head}: Iris status ${m.iris.status}; the message does not parse: ${m.parseError ?? "unknown"}`);
    return;
  }
  const b = m.parsed.body;
  say(`${head}: Iris status ${m.iris.status}${isAttested(m.iris) ? " (attested)" : ""}${m.iris.delayReason ? `, delay: ${m.iris.delayReason}` : ""}`);
  say(`  route      domain ${m.parsed.sourceDomain} → domain ${m.parsed.destinationDomain}, nonce ${m.parsed.nonce}`);
  say(`  amount     ${microToUsdc(b.amount)} USDC to ${m.mintRecipient ?? b.mintRecipient}, max fee ${microToUsdc(b.maxFee)}, fee executed ${microToUsdc(b.feeExecuted)}`);
  if (m.check) {
    say(m.check.ok ? "  checks     ok: pera's burn fields, destination Base Sepolia" : "  checks     FAIL: not what pera burns; do not send it");
    for (const p of m.check.problems) say(`             ${p.field}: expected ${p.expected}, got ${p.actual}`);
  }
}

async function runHash(args: Extract<Args, { command: "hash" }>, env: Env, deps: MainDeps, say: Say): Promise<number> {
  const irisUrl = (env.IRIS_URL?.trim() || CCTP.irisUrl).replace(/\/+$/, "");
  const rpcUrl = env.BASE_SEPOLIA_RPC_URL?.trim() || baseSepolia.rpcUrls.default.http[0];
  const iris = createIrisClient({ baseUrl: irisUrl, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  const base = createBaseReader(deps.baseTransport ?? http(rpcUrl, { retryCount: 1, timeout: 15_000 }));
  const expect: BurnExpectations = {
    ...(args.recipient ? { mintRecipient: args.recipient } : {}),
    ...(args.amountStroops !== undefined ? { amountStroops: args.amountStroops } : {}),
  };

  say(`burn ${args.burnTx} (Stellar testnet → Base Sepolia)`);
  say(`  iris       ${irisMessagesUrl(CCTP.stellarDomain, args.burnTx, irisUrl)}`);
  let messages: BurnMessage[];
  try {
    messages = await inspectBurn({ iris, base, burnTx: args.burnTx, expect });
  } catch (err) {
    say(`  Iris could not be read: ${isPeraError(err) ? `${err.code}: ${err.message}` : errorMessage(err)}`);
    return EXIT.usage;
  }
  if (messages.length === 0) {
    say("  Iris has not seen this burn yet (404). It attests a Stellar burn within seconds of finality; try again shortly, and check the hash.");
    return EXIT.notAttested;
  }
  if (!args.recipient) say("  note       the mint recipient is not checked: pass --recipient with your Base Sepolia address");

  let code: number = EXIT.ok;
  const worse = (c: number): void => {
    const rank = (x: number) => (x === EXIT.mismatch ? 3 : x === EXIT.usage ? 2 : x === EXIT.notAttested ? 1 : 0);
    if (rank(c) > rank(code)) code = c;
  };
  messages.forEach((m, n) => {
    describeMessage(m, n, messages.length, say);
    if (m.parseError !== null || (m.check && !m.check.ok)) return worse(EXIT.mismatch);
    if (!isAttested(m.iris) || m.parsed === null) return worse(EXIT.notAttested);
    if (m.nonceError) {
      say(`  base       usedNonces not read: ${m.nonceError}`);
      worse(EXIT.usage);
    } else if (m.nonceUsed) {
      const mint = m.iris.destinationMintTxHash;
      say(`  base       received: usedNonces = 1, the USDC was minted${mint ? ` in ${mint} (${baseTxUrl(mint)})` : ""}. Nothing to send.`);
      return;
    } else {
      say("  base       not received yet: usedNonces = 0. Anyone can mint it with receiveMessage" + (args.calldata ? "." : "; add --calldata for the call."));
    }
    if (args.calldata) {
      const call = receiveMessageCall(m.iris.message!, m.iris.attestation!);
      say(`  receiveMessage call, from any Base Sepolia wallet (chain ${call.chainId}); it costs only gas:`);
      say(`    to     ${call.to}`);
      say(`    value  ${call.value}`);
      say(`    data   ${call.data}`);
      if (m.nonceError) say("    if the message was received already, the call reverts with \"Nonce already used\" (gas only).");
    }
  });
  return code;
}

// ── --requeue ─────────────────────────────────────────────────────────────

async function runRequeue(args: Extract<Args, { command: "requeue" }>, env: Env, deps: MainDeps, say: Say, warn: Say): Promise<number> {
  let db: DbOrTx;
  let close = async (): Promise<void> => {};
  if (deps.db) db = deps.db;
  else {
    const url = env.DATABASE_URL?.trim();
    if (!url) {
      warn("DATABASE_URL is required for --requeue: the API's Postgres, where the relayer reads bridge_transfers.");
      return EXIT.usage;
    }
    const opened = await openDb({ url });
    db = opened;
    close = () => opened.close();
  }
  try {
    const result = await requeueTransfer(db, args.operationId, { dryRun: args.dryRun });
    const row = result.before;
    if (row) {
      say(`bridge transfer ${row.operationId}: ${row.status}, ${stroopsToUsdc(row.amount)} USDC, burn ${row.burnTx ?? "none"}, ${row.attempts} attempt(s)`);
      if (row.lastError) say(`  last error: ${row.lastError}`);
    }
    if (result.status === "refused") {
      say(`refused: ${result.reason}`);
      return EXIT.refused;
    }
    if (result.status === "would_requeue") {
      say("dry run: would set status burned, attempts 0, notified_at null; the relayer would pick it up on its next tick.");
      return EXIT.ok;
    }
    say(`put back: status ${result.after.status}, attempts ${result.after.attempts}; the relayer picks it up on its next tick.`);
    say(`  follow it: bridge-resume.ts --hash ${result.after.burnTx}`);
    return EXIT.ok;
  } finally {
    await close();
  }
}

// ── main ──────────────────────────────────────────────────────────────────

type Env = Record<string, string | undefined>;

export interface MainDeps {
  /** Default: process.env, after the repo's .env. */
  env?: Env;
  out?: Say;
  err?: Say;
  /** Iris fetch (tests). */
  fetch?: typeof fetch;
  /** Base Sepolia transport (tests: viem custom()). */
  baseTransport?: Transport;
  /** --requeue database (tests); otherwise opened from DATABASE_URL and closed after. */
  db?: DbOrTx;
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
  if (args.command === "help") {
    out(USAGE);
    return EXIT.ok;
  }
  if (!deps.env) loadDotEnv();
  const env = deps.env ?? process.env;
  if (args.command === "hash") return runHash(args, env, deps, out);
  return runRequeue(args, env, deps, out, err);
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
      // Connection strings stay out of the output: only the error's message is printed.
      console.error(`error: ${isPeraError(e) ? `${e.code}: ${e.message}` : errorMessage(e)}`);
      process.exit(EXIT.usage);
    },
  );
}
