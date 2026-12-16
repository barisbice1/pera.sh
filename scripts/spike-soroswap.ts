/**
 * Day 2-3 spike (plan 5.4, swap A path): Soroswap's aggregator API on testnet, up to the point where
 * the owner would sign, with nothing signed and no key held. It reads /api/testnet/{router,aggregator,
 * factory} and /api/tokens, quotes XLM → Soroswap's test USDC (EXACT_IN, protocols soroswap,
 * network=testnet), builds with from = the account given, runs @pera/swap's validator, simulates the
 * built XDR read-only on testnet RPC exactly as returned (no prepare, no assemble), and decodes its
 * effects with @pera/stellar. It answers the plan's open questions: are the router and aggregator the
 * ones in env, does a prebuilt XDR simulate unprepared, and which token events come back (SAC or SEP-41).
 *
 *   SOROSWAP_API_KEY=sk_… pnpm exec tsx scripts/spike-soroswap.ts --from G… [--amount 1] [--slippage-bps 50]
 *
 * Every HTTP exchange goes into evidence/spike-soroswap.json (headers never, so the key never; an --rpc
 * URL's userinfo, path and query are redacted, as they may hold a provider's key).
 */
import { realpathSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage, fromStroops, isGAddress, isPeraError, loadDotEnv, repoRoot, toStroops } from "@pera/core";
import { BASE_FEE_STROOPS, NETWORK_PASSPHRASE, RPC_URL, USDC, XLM_SAC } from "@pera/core/constants";
import { defaultRegistry, type DecodedEffects } from "@pera/policy";
import { decodeTransaction } from "@pera/stellar/pure";
import {
  createSoroswapClient,
  SOROSWAP_BASE_URL,
  SOROSWAP_NETWORK,
  SOROSWAP_PROTOCOLS,
  SoroswapActionRequiredError,
  validateSoroswapXdr,
  type FetchFn,
  type Quote,
  type RequestQueue,
  type SoroswapToken,
} from "@pera/swap";
import { TransactionBuilder } from "@stellar/stellar-sdk";
import { compareResources, simulateRaw, summarizeEvents, type EventSummary, type ResourceComparison } from "./lib/soroswap/analysis";
import { recordingFetch, scrub, urlSecrets, type Exchange } from "./lib/soroswap/record";

export const USAGE = `Soroswap spike (plan 5.4, Day 2-3): quote, build, validate and simulate one swap on testnet

  spike-soroswap.ts --from <G…> [options]

  --from <G…>            the owner account the swap is built for: a funded testnet account you supply
                         (nothing is signed; the account only has to exist for the simulation)
  --amount <XLM>         exact input in XLM (default 1)
  --slippage-bps <n>     slippage for the quote (default 50)
  --rpc <url>            Soroban RPC for the read-only simulation (default ${RPC_URL})
  --out <file>           evidence file (default evidence/spike-soroswap.json)

Environment (or the repo's .env):
  SOROSWAP_API_KEY        required; sent only as a Bearer header, never printed or written
  SOROSWAP_ROUTER_ID      optional: compared with /api/testnet/router and given to the validator
  SOROSWAP_AGGREGATOR_ID  optional: the same for the aggregator
  SOROSWAP_USDC_ID        optional: the token to buy (default: the USDC in Soroswap's testnet list)

Exit codes: 0 everything matched the plan's assumptions, 1 usage, configuration or inconclusive (an
API or RPC error, a prerequisite such as a trustline), 2 a finding against the plan (see "findings").`;

export const EXIT = { pass: 0, inconclusive: 1, finding: 2 } as const;

// ── arguments ─────────────────────────────────────────────────────────────

export class UsageError extends Error {}

export interface Args {
  help: boolean;
  from: string;
  amountStroops: bigint;
  slippageBps: number;
  rpcUrl: string;
  out?: string;
}

const VALUE_FLAGS = new Set(["--from", "--amount", "--slippage-bps", "--rpc", "--out"]);

export function parseArgs(argv: string[]): Args {
  const values = new Map<string, string>();
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (!arg.startsWith("--")) throw new UsageError(`unexpected argument ${arg}`);
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (!VALUE_FLAGS.has(name)) throw new UsageError(`unknown option ${name}`);
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined || value.trim() === "" || (eq === -1 && value.startsWith("--"))) throw new UsageError(`${name} needs a value`);
    values.set(name, value.trim());
  }
  if (help) return { help, from: "", amountStroops: 0n, slippageBps: 0, rpcUrl: RPC_URL };

  const from = values.get("--from");
  if (from === undefined) throw new UsageError("--from is required: the funded testnet account (G…) the swap is built for");
  if (!isGAddress(from)) throw new UsageError("--from takes a Stellar account id (G…)");
  let amountStroops: bigint;
  try {
    amountStroops = toStroops(values.get("--amount") ?? "1");
  } catch {
    throw new UsageError("--amount takes an XLM amount with at most 7 decimals, e.g. 1 or 2.5");
  }
  if (amountStroops <= 0n) throw new UsageError("--amount must be more than 0");
  const bps = Number(values.get("--slippage-bps") ?? "50");
  if (!Number.isInteger(bps) || bps < 1 || bps > 10_000) throw new UsageError("--slippage-bps takes whole basis points from 1 to 10000");
  const rpcUrl = values.get("--rpc") ?? RPC_URL;
  try {
    if (!["https:", "http:"].includes(new URL(rpcUrl).protocol)) throw new Error("scheme");
  } catch {
    throw new UsageError("--rpc takes an http(s) URL");
  }
  return { help, from, amountStroops, slippageBps: bps, rpcUrl, ...(values.has("--out") ? { out: values.get("--out")! } : {}) };
}

// ── the run ───────────────────────────────────────────────────────────────

type Say = (line: string) => void;

export interface Answers {
  /** null: not compared (env unset). */
  routerAndAggregatorAsEnv: boolean | null;
  /** Which Soroswap contract the built XDR calls, from the validator. */
  xdrCalls: string | null;
  /** The XDR exactly as built simulated without an error and without a restore. */
  prebuiltXdrSimulatesUnprepared: boolean | null;
  /** The XDR's declared resource fee, resource limits and footprint cover what the simulation needs, and its fee pays for them. */
  declaredResourcesSuffice: boolean | null;
  eventShapes: { sac: number; sep41: number; other: number };
  flowSources: string[];
  /** The owner receives at least the quote's minimum of the bought token. */
  outputCoversQuoteMinimum: boolean | null;
  fullyDecoded: boolean | null;
}

export interface Evidence {
  spike: "soroswap";
  plan: string;
  ranAt: string;
  network: string;
  inputs: Record<string, unknown>;
  versions: Record<string, string>;
  steps: Record<string, unknown>;
  answers: Answers;
  findings: string[];
  inconclusive: string | null;
  verdict: "pass" | "finding" | "inconclusive";
  http: Exchange[];
}

function packageVersion(name: string): string {
  try {
    const req = createRequire(import.meta.url);
    let dir = path.dirname(req.resolve(name));
    for (;;) {
      try {
        const pkg = req(path.join(dir, "package.json")) as { name?: string; version?: string };
        if (pkg.name === name && pkg.version) return pkg.version;
      } catch {
        // keep walking up
      }
      const up = path.dirname(dir);
      if (up === dir) return "unknown";
      dir = up;
    }
  } catch {
    return "unknown";
  }
}

const usdcAmount = (stroops: string | bigint): string => fromStroops(stroops);

function pickUsdc(tokens: SoroswapToken[], wanted: string | undefined): SoroswapToken {
  if (wanted) {
    const byId = tokens.find((t) => t.contract === wanted);
    if (!byId) throw new Error(`SOROSWAP_USDC_ID ${wanted} is not in Soroswap's testnet token list`);
    return byId;
  }
  const usdc = tokens.filter((t) => t.code.toUpperCase() === "USDC");
  if (usdc.length !== 1) throw new Error(`Soroswap's testnet list has ${usdc.length} tokens named USDC; set SOROSWAP_USDC_ID`);
  return usdc[0]!;
}

function sumFlows(flows: DecodedEffects["inflows"], asset: string): bigint {
  return flows.filter((f) => f.asset === asset).reduce((n, f) => n + BigInt(f.amount), 0n);
}

function describeFlows(e: DecodedEffects, say: Say): void {
  for (const f of e.outflows) say(`    out ${usdcAmount(f.amount)} of ${f.asset} → ${f.counterparty} (${f.source}${f.verifiedSac ? ", verified SAC" : ""})`);
  for (const f of e.inflows) say(`    in  ${usdcAmount(f.amount)} of ${f.asset} ← ${f.counterparty} (${f.source}${f.verifiedSac ? ", verified SAC" : ""})`);
  if (e.outflows.length + e.inflows.length === 0) say("    no token flows");
}

export interface SpikeDeps {
  env: Record<string, string | undefined>;
  say: Say;
  /** One fetch for Soroswap and the RPC (tests). */
  fetch?: FetchFn;
  /** Soroswap's 1 request/s queue; tests pass one without a wait. */
  queue?: RequestQueue;
  now?: () => Date;
}

/** Every secret the evidence and the output must not carry: the API key, and whatever key the --rpc URL holds. */
const secretsOf = (apiKey: string, rpcUrl: string): string[] => [apiKey, ...urlSecrets(new URL(rpcUrl))];

/**
 * Runs the spike and returns the evidence. Never throws: an API or RPC failure, or anything
 * unexpected, makes it inconclusive with the evidence gathered so far.
 */
export async function runSpike(args: Args, deps: SpikeDeps): Promise<Evidence> {
  const { env, say } = deps;
  const now = deps.now ?? (() => new Date());
  const apiKey = env.SOROSWAP_API_KEY?.trim() ?? "";
  const secrets = secretsOf(apiKey, args.rpcUrl);
  const envRouter = env.SOROSWAP_ROUTER_ID?.trim() || null;
  const envAggregator = env.SOROSWAP_AGGREGATOR_ID?.trim() || null;
  const envUsdc = env.SOROSWAP_USDC_ID?.trim() || undefined;
  const rpcHost = new URL(args.rpcUrl).host;
  const rec = recordingFetch(deps.fetch ?? ((url, init) => fetch(url, init)), {
    secrets,
    service: (u) => (u.host === rpcHost ? "soroban-rpc" : "soroswap"),
    now,
  });

  const steps: Record<string, unknown> = {};
  const findings: string[] = [];
  const answers: Answers = {
    routerAndAggregatorAsEnv: null,
    xdrCalls: null,
    prebuiltXdrSimulatesUnprepared: null,
    declaredResourcesSuffice: null,
    eventShapes: { sac: 0, sep41: 0, other: 0 },
    flowSources: [],
    outputCoversQuoteMinimum: null,
    fullyDecoded: null,
  };
  const evidence: Evidence = {
    spike: "soroswap",
    plan: "5.4 swap, A path (Day 2-3 spike)",
    ranAt: now().toISOString(),
    network: `stellar:${SOROSWAP_NETWORK}`,
    inputs: {
      from: args.from,
      amountIn: args.amountStroops.toString(),
      slippageBps: args.slippageBps,
      tradeType: "EXACT_IN",
      protocols: [...SOROSWAP_PROTOCOLS],
      soroswapBaseUrl: SOROSWAP_BASE_URL,
      // A provider URL may carry a key in its userinfo, path or query: only the origin is kept.
      rpcUrl: new URL(args.rpcUrl).origin,
      env: { SOROSWAP_ROUTER_ID: envRouter, SOROSWAP_AGGREGATOR_ID: envAggregator, SOROSWAP_USDC_ID: envUsdc ?? null },
    },
    versions: { node: process.version, "@stellar/stellar-sdk": packageVersion("@stellar/stellar-sdk") },
    steps,
    answers,
    findings,
    inconclusive: null,
    verdict: "inconclusive",
    http: rec.exchanges,
  };
  const stop = (why: string): Evidence => {
    evidence.inconclusive = why;
    say(`INCONCLUSIVE: ${why}`);
    return evidence;
  };
  const describe = (err: unknown): string => {
    const text = isPeraError(err) ? `${err.code}: ${err.message}${err.details ? ` ${JSON.stringify(err.details)}` : ""}` : errorMessage(err);
    return scrub(text, secrets);
  };

  try {
    return await run();
  } catch (err) {
    // A bug, or an answer nothing above expected: the evidence recorded so far is still written.
    return finish(stop(`unexpected error: ${describe(err)}`));
  }

  async function run(): Promise<Evidence> {
    const client = createSoroswapClient({ apiKey, fetch: rec.fetch, ...(deps.queue ? { queue: deps.queue } : {}) });
    say(`Soroswap spike (plan 5.4): ${fromStroops(args.amountStroops)} XLM → Soroswap test USDC on testnet, built for ${args.from}`);

    // [1] contracts
    let contracts: { router: string; aggregator: string; factory: string };
    try {
      contracts = { router: await client.contractAddress("router"), aggregator: await client.contractAddress("aggregator"), factory: await client.contractAddress("factory") };
    } catch (err) {
      return stop(`/api/testnet contracts: ${describe(err)}`);
    }
    steps.contracts = contracts;
    say(`[1] contracts: router ${contracts.router}, aggregator ${contracts.aggregator}, factory ${contracts.factory}`);
    if (envRouter !== null || envAggregator !== null) {
      const same = (envRouter === null || envRouter === contracts.router) && (envAggregator === null || envAggregator === contracts.aggregator);
      answers.routerAndAggregatorAsEnv = same;
      say(`    env: router ${envRouter ?? "not set"}, aggregator ${envAggregator ?? "not set"}: ${same ? "same as the API" : "DIFFERENT from the API"}`);
      if (!same) findings.push("Soroswap's API names another router or aggregator than env: pera denies such swaps (plan 5.4); update env after checking why");
    } else {
      say(`    env not set: SOROSWAP_ROUTER_ID=${contracts.router} SOROSWAP_AGGREGATOR_ID=${contracts.aggregator}`);
    }
    const routerId = envRouter ?? contracts.router;
    const aggregatorId = envAggregator ?? contracts.aggregator;

    // [2] tokens
    let usdc: SoroswapToken;
    try {
      const tokens = await client.tokens();
      const xlm = tokens.find((t) => t.code.toUpperCase() === "XLM") ?? null;
      usdc = pickUsdc(tokens, envUsdc);
      steps.tokens = { count: tokens.length, xlm, usdc, xlmIsNativeSac: xlm?.contract === XLM_SAC, usdcIsCircle: usdc.contract === USDC.sac };
      say(
        `[2] tokens: ${tokens.length} on testnet; XLM ${xlm?.contract ?? "missing"} (${xlm?.contract === XLM_SAC ? "the native SAC" : "NOT the native SAC"}), ` +
          `USDC ${usdc.contract} (${usdc.contract === USDC.sac ? "Circle's SAC" : "Soroswap's own test token, not Circle's"}, ${usdc.decimals} decimals)`,
      );
      if (!envUsdc) say(`    env not set: SOROSWAP_USDC_ID=${usdc.contract}`);
    } catch (err) {
      return stop(`/api/tokens: ${describe(err)}`);
    }

    // [3] quote
    let quote: Quote;
    try {
      quote = await client.quote({ assetIn: XLM_SAC, assetOut: usdc.contract, amount: args.amountStroops, slippageBps: args.slippageBps });
    } catch (err) {
      return stop(`/quote: ${describe(err)}`);
    }
    steps.quote = { amountIn: quote.amountIn, amountOut: quote.amountOut, minOut: quote.minOut, route: quote.route, priceImpactPct: quote.priceImpactPct, raw: quote.raw };
    say(`[3] quote: ${usdcAmount(quote.amountIn)} XLM → ${usdcAmount(quote.amountOut)} USDC (at least ${usdcAmount(quote.minOut)}), platform ${quote.route.platform}`);

    // [4] build
    let txXdr: string;
    try {
      txXdr = (await client.build({ quote, from: args.from })).xdr;
    } catch (err) {
      if (err instanceof SoroswapActionRequiredError) {
        steps.build = { actionRequired: err.action, assetCode: err.assetCode, assetIssuer: err.assetIssuer, signer: err.signer, xdr: err.xdr };
        return stop(`/quote/build needs ${err.action} first (428): the account must take that step before this swap can be built`);
      }
      return stop(`/quote/build: ${describe(err)}`);
    }
    let tx: ReturnType<typeof TransactionBuilder.fromXDR>;
    let hash: string;
    try {
      tx = TransactionBuilder.fromXDR(txXdr, NETWORK_PASSPHRASE);
      hash = Buffer.from(tx.hash()).toString("hex");
    } catch (err) {
      // The build schema checks only the base64 alphabet.
      steps.build = { xdr: txXdr };
      return stop(`/quote/build returned an XDR that does not decode as a transaction: ${describe(err)}`);
    }
    const maxTime = "timeBounds" in tx && tx.timeBounds ? Number(tx.timeBounds.maxTime) : 0;
    const validFor = maxTime > 0 ? maxTime - Math.floor(now().getTime() / 1000) : null;
    steps.build = { xdr: txXdr, hash, maxTime, validForSeconds: validFor };
    say(`[4] build: ${txXdr.length} chars of XDR, hash ${hash}${validFor !== null ? `, valid for ${validFor} s more` : ""}`);

    // [5] validate
    try {
      const result = validateSoroswapXdr(txXdr, { owner: args.from, routerId, aggregatorId, quote: { assetIn: quote.assetIn, assetOut: quote.assetOut, amountIn: quote.amountIn, minOut: quote.minOut } });
      steps.validation = result;
      if (result.ok) {
        answers.xdrCalls = `${result.kind} ${result.contract}`;
        say(`[5] validate: ok, ${result.kind} ${result.fn} on ${result.contract}`);
      } else {
        say(`[5] validate: ${result.problems.length} problem(s)`);
        for (const p of result.problems) say(`    ${p.code}: ${p.message}`);
        findings.push(`the validator refuses the built XDR: ${result.problems.map((p) => p.code).join(", ")}`);
      }
    } catch (err) {
      steps.validation = { error: describe(err) };
      say(`[5] validate: could not run: ${describe(err)}`);
      findings.push(`the validator could not run: ${describe(err)}`);
    }

    // [6] simulate, read-only, the XDR as built
    let simulation: Awaited<ReturnType<typeof simulateRaw>>;
    try {
      simulation = await simulateRaw(rec.fetch, args.rpcUrl, txXdr);
    } catch (err) {
      return finish(stop(`simulateTransaction: ${describe(err)}`));
    }
    const { parsed } = simulation;
    const failed = "error" in parsed && typeof parsed.error === "string" ? parsed.error : null;
    const needsRestore = !failed && "restorePreamble" in parsed && parsed.restorePreamble !== undefined;
    const resources: ResourceComparison = compareResources(txXdr, parsed);
    const events: EventSummary[] = summarizeEvents(parsed.events ?? []);
    steps.simulation = { raw: simulation.raw, error: failed, needsRestore, resources, events };
    answers.prebuiltXdrSimulatesUnprepared = failed === null && !needsRestore;
    for (const e of events) answers.eventShapes[e.shape] += 1;
    if (failed) {
      say(`[6] simulate (as built, not prepared): ERROR: ${(failed.split("\n")[0] ?? failed).slice(0, 300)}`);
      findings.push("the XDR as built does not simulate: the plan's read-only simulation for the card would fail");
    } else {
      say(
        `[6] simulate (as built, not prepared): ok${needsRestore ? ", but it needs archived entries restored first" : ""}; ` +
          `min resource fee ${resources.simulatedMinResourceFee ?? "?"} (the XDR declares ${resources.xdrResourceFee ?? "none"}), ` +
          `footprint ${resources.footprintSame === null ? "not compared" : resources.footprintSame ? "same" : "different"}`,
      );
      if (needsRestore) findings.push("the simulation needs a restore first: the XDR as built cannot succeed until archived entries are restored");
      if (resources.feeCovers === false) findings.push(`the XDR declares resource fee ${resources.xdrResourceFee}, below the simulation's ${resources.simulatedMinResourceFee}`);
      if (resources.resourcesCover === false) {
        const short = (["instructions", "diskReadBytes", "writeBytes"] as const).flatMap((k) => {
          const r = resources[k];
          return r.xdr !== null && r.simulation !== null && r.xdr < r.simulation ? [`${k} ${r.xdr} < ${r.simulation}`] : [];
        });
        findings.push(`the XDR declares less than the simulation used (${short.join(", ")}): the transaction would exceed its limits on chain`);
      }
      if (resources.envelopeFeeCovers === false) {
        findings.push(`the envelope fee ${resources.envelopeFee} is below the declared resource fee ${resources.xdrResourceFee} plus the inclusion fee (${BASE_FEE_STROOPS} stroops per operation)`);
      }
      if (resources.onlyInSimulation.length > 0) findings.push(`the simulation reads or writes ${resources.onlyInSimulation.length} ledger key(s) the XDR's footprint lacks`);
      // The simulation returns the authorization entries the call needs; submitted without them, its auth checks fail.
      if (resources.auth.xdr === 0 && (resources.auth.simulation ?? 0) > 0) {
        findings.push(`the XDR carries no authorization entries while the simulation returns ${resources.auth.simulation}: submitted as built, it lacks the authorization the call needs`);
      }
      answers.declaredResourcesSuffice =
        resources.feeCovers !== false && resources.resourcesCover !== false && resources.envelopeFeeCovers !== false && resources.onlyInSimulation.length === 0;
    }
    say(`    events: ${answers.eventShapes.sac} SAC (asset topic), ${answers.eventShapes.sep41} SEP-41 (address topics only), ${answers.eventShapes.other} other`);

    // [7] effects
    try {
      const effects = decodeTransaction(txXdr, { owner: args.from, registry: defaultRegistry({ soroswapRouter: routerId, soroswapAggregator: aggregatorId }), simulation: parsed });
      steps.effects = effects;
      answers.fullyDecoded = effects.fullyDecoded;
      answers.flowSources = [...new Set([...effects.outflows, ...effects.inflows].map((f) => f.source))];
      say(`[7] effects: ${effects.fullyDecoded ? "fully decoded" : "NOT fully decoded"}${effects.simulatedFee ? `, simulated fee ${effects.simulatedFee} stroops` : ""}`);
      describeFlows(effects, say);
      for (const note of effects.notes) say(`    note: ${note}`);
      if (!effects.fullyDecoded) findings.push("the effects are not fully decoded: a card would not show every value movement with certainty");
      if (!failed) {
        const received = sumFlows(effects.inflows, quote.assetOut);
        answers.outputCoversQuoteMinimum = received >= BigInt(quote.minOut);
        say(`    the owner receives ${usdcAmount(received)} USDC; the quote's minimum is ${usdcAmount(quote.minOut)}: ${answers.outputCoversQuoteMinimum ? "covered" : "NOT covered"}`);
        if (!answers.outputCoversQuoteMinimum) findings.push("the simulated output is below the quote's minimum: the policy would not allow this swap");
        const spent = sumFlows(effects.outflows, quote.assetIn);
        const others = effects.outflows.filter((f) => f.asset !== quote.assetIn);
        if (spent > BigInt(quote.amountIn) || others.length > 0) findings.push("the simulation shows the owner paying more than the quote's input, or another asset");
      }
    } catch (err) {
      steps.effects = { error: describe(err) };
      findings.push(`the effects could not be decoded: ${describe(err)}`);
    }
    return finish(evidence);
  }

  function finish(e: Evidence): Evidence {
    if (e.inconclusive === null) e.verdict = findings.length > 0 ? "finding" : "pass";
    return e;
  }
}

/** Written whole or not at all: a temporary file, then a rename. */
async function writeEvidence(file: string, evidence: Evidence, secrets: readonly string[]): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(scrub(evidence, secrets), null, 2)}\n`);
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

// ── main ──────────────────────────────────────────────────────────────────

export interface MainDeps {
  /** Default: process.env, after the repo's .env. */
  env?: Record<string, string | undefined>;
  out?: Say;
  err?: Say;
  fetch?: FetchFn;
  queue?: RequestQueue;
  now?: () => Date;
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
    return EXIT.inconclusive;
  }
  if (args.help) {
    out(USAGE);
    return EXIT.pass;
  }
  if (!deps.env) loadDotEnv();
  const env = deps.env ?? process.env;
  const apiKey = env.SOROSWAP_API_KEY?.trim();
  if (!apiKey) {
    err("SOROSWAP_API_KEY is required (sk_…, from the Soroswap dashboard); it is sent only as a Bearer header.");
    return EXIT.inconclusive;
  }
  const file = path.resolve(args.out ?? path.join(repoRoot(), "evidence", "spike-soroswap.json"));
  const evidence = await runSpike(args, { env, say: out, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.queue ? { queue: deps.queue } : {}), ...(deps.now ? { now: deps.now } : {}) });
  await writeEvidence(file, evidence, secretsOf(apiKey, args.rpcUrl));

  const a = evidence.answers;
  const yesNo = (v: boolean | null, unset = "not known") => (v === null ? unset : v ? "yes" : "no");
  out("answers:");
  out(`  router and aggregator as in env:        ${yesNo(a.routerAndAggregatorAsEnv, "not compared (env not set)")}`);
  out(`  prebuilt XDR simulates without prepare:  ${yesNo(a.prebuiltXdrSimulatesUnprepared)}`);
  out(`  its declared resources suffice:          ${yesNo(a.declaredResourcesSuffice)}`);
  out(`  token events:                            ${a.eventShapes.sac} SAC, ${a.eventShapes.sep41} SEP-41 (flows read from: ${a.flowSources.join(", ") || "none"})`);
  out(`  output covers the quote's minimum:       ${yesNo(a.outputCoversQuoteMinimum)}`);
  for (const f of evidence.findings) out(`finding: ${f}`);
  out(`evidence: ${path.relative(process.cwd(), file) || file}`);
  const code = evidence.verdict === "pass" ? EXIT.pass : evidence.verdict === "finding" ? EXIT.finding : EXIT.inconclusive;
  out(`${evidence.verdict.toUpperCase()} (exit ${code})`);
  return code;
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
      const key = process.env.SOROSWAP_API_KEY?.trim() ?? "";
      console.error(`error: ${scrub(errorMessage(e), [key])}`);
      process.exit(EXIT.inconclusive);
    },
  );
}
