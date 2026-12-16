import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NETWORK_PASSPHRASE, XLM_SAC } from "@pera/core/constants";
import { addr, event, i128, str, sym } from "@pera/stellar/testing";
import { createRequestQueue, type FetchFn } from "@pera/swap";
import { contractsBody, fakeSoroswapFetch, routerSwap, type FakeReply } from "@pera/swap/testing";
import { TransactionBuilder, xdr, type Transaction } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXIT, main, parseArgs, UsageError, type Evidence } from "./spike-soroswap";

// The Soroswap API answers come from @pera/swap's fixtures (contracts and tokens recorded live, the
// router quote synthetic, the built XDR a real testnet-simulated unsigned swap). The RPC's
// simulateTransaction response is written by hand in the shape the RPC returns: the XDR's own
// sorobanData, a SAC transfer of XLM from the owner to the pair, a SEP-41 transfer of Soroswap's
// test USDC back, and a pair event. No live run was possible here (no API key).
const SWAP = routerSwap();
const KEY = "sk_spike_test_key_never_printed";
const CONTRACTS = contractsBody();
const RPC_HOST = "soroban-testnet.stellar.org";
// The fixture XDR was built at 2026-12-13T17:28:52Z and is valid 180 s.
const BUILT_AT = new Date("2026-12-13T17:29:00Z");
// A few ledgers after the one the fixture XDR was built at (6231855).
const SIM_LEDGER = 6_231_860;

const sorobanData = (): xdr.SorobanTransactionData => {
  const tx = TransactionBuilder.fromXDR(SWAP.xdr, NETWORK_PASSPHRASE) as Transaction;
  const ext = tx.tx.ext;
  if (ext.type !== "sorobanData") throw new Error("the fixture XDR has no sorobanData");
  return ext.sorobanData;
};

/** The fixture XDR with its envelope edited (fee, auth), as a build answer would carry it. */
function editedXdr(edit: (tx: { fee: number; operations: { body: { invokeHostFunctionOp: { auth: xdr.SorobanAuthorizationEntry[] } } }[] }) => void): string {
  const env = xdr.TransactionEnvelope.fromXDR(SWAP.xdr, "base64") as unknown as { v1: { tx: Parameters<typeof edit>[0] }; toXDR(f: "base64"): string };
  edit(env.v1.tx);
  return env.toXDR("base64");
}
const builtAs = (txXdr: string): FakeReply => ({ status: 201, body: { xdr: txXdr } });
/** The fixture's one authorization entry, as the simulation returns it. */
const FIXTURE_AUTH = (() => {
  let entry = "";
  editedXdr((tx) => {
    entry = tx.operations[0]!.body.invokeHostFunctionOp.auth[0]!.toXDR("base64");
  });
  return entry;
})();

type Limits = { instructions?: number; diskReadBytes?: number; writeBytes?: number };

function simulation(o: { usdcOut?: bigint; error?: string; restore?: boolean; minResourceFee?: string; used?: Limits; auth?: string[] } = {}): Record<string, unknown> {
  const data = sorobanData();
  // What the simulation says the call used, when it differs from what the XDR declares.
  Object.assign(data.resources, o.used ?? {});
  const events = [
    event(XLM_SAC, [sym("transfer"), addr(SWAP.owner), addr(SWAP.pair), str("native")], i128(BigInt(SWAP.amountIn))),
    event(SWAP.soroswapUsdc, [sym("transfer"), addr(SWAP.pair), addr(SWAP.owner)], i128(o.usdcOut ?? BigInt(SWAP.amountOut))),
    event(SWAP.pair, [sym("SoroswapPair"), sym("swap")], i128(0n)),
  ];
  if (o.error) return { latestLedger: SIM_LEDGER, error: o.error, events };
  return {
    latestLedger: SIM_LEDGER,
    minResourceFee: o.minResourceFee ?? data.resourceFee.toString(),
    transactionData: data.toXDR("base64"),
    results: [{ auth: o.auth ?? [], xdr: xdr.ScVal.scvVec([i128(BigInt(SWAP.amountIn)), i128(BigInt(SWAP.amountOut))]).toXDR("base64") }],
    events,
    ...(o.restore ? { restorePreamble: { minResourceFee: "1000", transactionData: data.toXDR("base64") } } : {}),
  };
}

type RpcReply = { result: Record<string, unknown> } | { error: { code: number; message: string } };

function world(o: { rpc?: RpcReply; build?: FakeReply; rpcUnreachable?: boolean } = {}) {
  const soroswap = fakeSoroswapFetch(o.build ? { build: o.build } : {});
  const rpcCalls: { body: { method: string; params: { transaction: string } }; authorization: string | null }[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    if (new URL(url).host === RPC_HOST) {
      const body = JSON.parse(String(init.body)) as (typeof rpcCalls)[number]["body"] & { id: number };
      rpcCalls.push({ body, authorization: new Headers(init.headers).get("authorization") });
      // An error that names the URL, as some network errors do.
      if (o.rpcUnreachable) throw new Error(`connect ECONNREFUSED ${url}`);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...(o.rpc ?? { result: simulation() }) }), { status: 200 });
    }
    return soroswap.fetch(url, init);
  };
  return { fetch: fetchFn, soroswapCalls: soroswap.calls, rpcCalls };
}

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "spike-soroswap-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

let runs = 0;
async function spike(o: { env?: Record<string, string>; rpc?: RpcReply; build?: FakeReply; rpcUnreachable?: boolean; argv?: string[]; say?: (line: string) => void } = {}) {
  const w = world(o);
  const lines: string[] = [];
  const out = path.join(dir, `evidence-${++runs}.json`);
  const env = { SOROSWAP_API_KEY: KEY, SOROSWAP_ROUTER_ID: CONTRACTS.router.address, SOROSWAP_AGGREGATOR_ID: CONTRACTS.aggregator.address, ...o.env };
  const code = await main(["--from", SWAP.owner, "--amount", "1", "--out", out, ...(o.argv ?? [])], {
    env,
    out: (l) => {
      o.say?.(l);
      lines.push(l);
    },
    err: (l) => lines.push(`[err] ${l}`),
    fetch: w.fetch,
    queue: createRequestQueue({ minIntervalMs: 0 }),
    now: () => BUILT_AT,
  });
  const text = lines.join("\n");
  let evidence: Evidence | null = null;
  try {
    evidence = JSON.parse(await readFile(out, "utf8")) as Evidence;
  } catch {
    evidence = null;
  }
  return { code, text, evidence, ...w };
}

describe("parseArgs", () => {
  it("needs --from and reads amount, slippage, rpc and out", () => {
    expect(parseArgs(["--from", SWAP.owner, "--amount", "2.5", "--slippage-bps=100", "--rpc", "https://rpc.example", "--out", "x.json"])).toEqual({
      help: false,
      from: SWAP.owner,
      amountStroops: 25_000_000n,
      slippageBps: 100,
      rpcUrl: "https://rpc.example",
      out: "x.json",
    });
    expect(parseArgs(["--from", SWAP.owner])).toMatchObject({ amountStroops: 10_000_000n, slippageBps: 50, rpcUrl: "https://soroban-testnet.stellar.org" });
  });

  it.each([
    [[], "--from is required"],
    [["--from", "GABC"], "Stellar account id"],
    [["--from", SWAP.owner, "--amount", "0"], "more than 0"],
    [["--from", SWAP.owner, "--amount", "1.12345678"], "at most 7 decimals"],
    [["--from", SWAP.owner, "--slippage-bps", "0"], "basis points"],
    [["--from", SWAP.owner, "--rpc", "ftp://x"], "http(s) URL"],
    [["--from", SWAP.owner, "--secret", "x"], "unknown option --secret"],
  ])("refuses %j", (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
    expect(() => parseArgs(argv)).toThrow(message);
  });
});

describe("spike-soroswap with recorded Soroswap answers and a hand-written simulation", () => {
  it("passes: env ids match, the XDR validates and simulates as built, SAC out and SEP-41 in cover the quote", async () => {
    const { code, text, evidence, soroswapCalls, rpcCalls } = await spike();
    expect(code, text).toBe(EXIT.pass);
    expect(text).toContain(`[1] contracts: router ${CONTRACTS.router.address}, aggregator ${CONTRACTS.aggregator.address}`);
    expect(text).toContain("same as the API");
    expect(text).toContain(`XLM ${XLM_SAC} (the native SAC)`);
    expect(text).toContain(`USDC ${SWAP.soroswapUsdc} (Soroswap's own test token, not Circle's, 7 decimals)`);
    expect(text).toContain("[3] quote: 1 XLM → 0.1226363 USDC (at least 0.1220231), platform router");
    expect(text).toContain("[5] validate: ok, router swap_exact_tokens_for_tokens");
    expect(text).toContain("[6] simulate (as built, not prepared): ok");
    expect(text).toContain("events: 1 SAC (asset topic), 1 SEP-41 (address topics only), 1 other");
    expect(text).toContain("covered");
    expect(text).toContain("PASS (exit 0)");

    // Soroswap: key as a Bearer header only, testnet on every call, EXACT_IN over soroswap, built for the owner without `to`.
    expect(soroswapCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/testnet/router",
      "GET /api/testnet/aggregator",
      "GET /api/testnet/factory",
      "GET /api/tokens",
      "POST /quote",
      "POST /quote/build",
    ]);
    expect(soroswapCalls.every((c) => c.network === "testnet" && c.authorization === `Bearer ${KEY}`)).toBe(true);
    expect(soroswapCalls[4]!.body).toMatchObject({ assetIn: XLM_SAC, assetOut: SWAP.soroswapUsdc, amount: "10000000", tradeType: "EXACT_IN", protocols: ["soroswap"], slippageBps: 50 });
    expect(soroswapCalls[5]!.body).toMatchObject({ from: SWAP.owner });
    expect(soroswapCalls[5]!.body).not.toHaveProperty("to");
    // RPC: the XDR exactly as built, never the key.
    expect(rpcCalls).toEqual([{ body: expect.objectContaining({ method: "simulateTransaction", params: { transaction: SWAP.xdr } }), authorization: null }]);

    expect(evidence).toMatchObject({
      spike: "soroswap",
      verdict: "pass",
      findings: [],
      answers: {
        routerAndAggregatorAsEnv: true,
        xdrCalls: `router ${CONTRACTS.router.address}`,
        prebuiltXdrSimulatesUnprepared: true,
        declaredResourcesSuffice: true,
        eventShapes: { sac: 1, sep41: 1, other: 1 },
        outputCoversQuoteMinimum: true,
        fullyDecoded: true,
      },
    });
    expect(evidence!.answers.flowSources.sort()).toEqual(["sac_event", "sep41_event"]);
    expect(evidence!.steps.build).toMatchObject({ xdr: SWAP.xdr, maxTime: SWAP.maxTime, validForSeconds: SWAP.maxTime - Math.floor(BUILT_AT.getTime() / 1000) });
    expect(evidence!.http.map((h) => `${h.service} ${h.status}`)).toEqual([...Array(6).fill("soroswap 200").map((s, i) => (i >= 4 ? "soroswap 201" : s)), "soroban-rpc 200"]);
    const written = JSON.stringify(evidence);
    expect(written).not.toContain(KEY);
    expect(text).not.toContain(KEY);
  });

  it("prints the env lines to set when env has no ids, and still passes", async () => {
    const { code, text, evidence } = await spike({ env: { SOROSWAP_ROUTER_ID: "", SOROSWAP_AGGREGATOR_ID: "" } });
    expect(code, text).toBe(EXIT.pass);
    expect(text).toContain(`env not set: SOROSWAP_ROUTER_ID=${CONTRACTS.router.address} SOROSWAP_AGGREGATOR_ID=${CONTRACTS.aggregator.address}`);
    expect(text).toContain(`env not set: SOROSWAP_USDC_ID=${SWAP.soroswapUsdc}`);
    expect(evidence!.answers.routerAndAggregatorAsEnv).toBeNull();
  });

  it("finding: the API names another router than env, and the validator refuses the XDR (exit 2)", async () => {
    const other = contractsBody().factory.address;
    const { code, text, evidence } = await spike({ env: { SOROSWAP_ROUTER_ID: other } });
    expect(code, text).toBe(EXIT.finding);
    expect(text).toContain("DIFFERENT from the API");
    expect(text).toContain("contract_not_allowed");
    expect(evidence!.answers.routerAndAggregatorAsEnv).toBe(false);
    expect(evidence!.verdict).toBe("finding");
  });

  it.each([
    ["the XDR as built fails to simulate", { rpc: { result: simulation({ error: "HostError: Error(Contract, #10)\nevent log…" }) } }, "does not simulate", "prebuiltXdrSimulatesUnprepared", false],
    ["the simulation needs a restore first", { rpc: { result: simulation({ restore: true }) } }, "needs a restore", "prebuiltXdrSimulatesUnprepared", false],
    ["the declared resource fee is below the simulation's", { rpc: { result: simulation({ minResourceFee: "999999999" }) } }, "below the simulation's", "declaredResourcesSuffice", false],
    ["the output is below the quote's minimum", { rpc: { result: simulation({ usdcOut: 1_000_000n }) } }, "below the quote's minimum", "outputCoversQuoteMinimum", false],
    // The resource fee covers the simulation's minimum in these three: only the limits fall short.
    ["the declared instructions are below what the simulation used", { rpc: { result: simulation({ used: { instructions: 3_300_000 } }) } }, "(instructions 3227989 < 3300000)", "declaredResourcesSuffice", false],
    ["the declared disk read bytes are below what the simulation used", { rpc: { result: simulation({ used: { diskReadBytes: 200 } }) } }, "(diskReadBytes 144 < 200)", "declaredResourcesSuffice", false],
    ["the declared write bytes are below what the simulation used", { rpc: { result: simulation({ used: { writeBytes: 2_000 } }) } }, "(writeBytes 1172 < 2000)", "declaredResourcesSuffice", false],
    [
      "the envelope fee does not cover the resource fee and the inclusion fee",
      { build: builtAs(editedXdr((tx) => void (tx.fee = 213_580 + 99))) },
      "the envelope fee 213679 is below the declared resource fee 213580 plus the inclusion fee (100 stroops per operation)",
      "declaredResourcesSuffice",
      false,
    ],
  ] as const)("finding: %s (exit 2)", async (_name, o, finding, answer, value) => {
    const { code, text, evidence } = await spike(o);
    expect(code, text).toBe(EXIT.finding);
    expect(evidence!.findings.join("\n")).toContain(finding);
    expect(evidence!.answers[answer]).toBe(value);
  });

  it("finding: the XDR carries no authorization while the simulation returns some (exit 2)", async () => {
    const noAuth = editedXdr((tx) => void (tx.operations[0]!.body.invokeHostFunctionOp.auth = []));
    const { code, text, evidence } = await spike({ build: builtAs(noAuth), rpc: { result: simulation({ auth: [FIXTURE_AUTH] }) } });
    expect(code, text).toBe(EXIT.finding);
    expect(evidence!.findings).toContain("the XDR carries no authorization entries while the simulation returns 1: submitted as built, it lacks the authorization the call needs");
    expect(evidence!.steps.simulation).toMatchObject({ resources: { auth: { xdr: 0, simulation: 1 }, resourcesCover: true, envelopeFeeCovers: true } });
  });

  it("inconclusive: /quote/build returns base64 that is not a transaction; the evidence is still written (exit 1)", async () => {
    const { code, text, evidence, rpcCalls } = await spike({ build: builtAs("AAAA") });
    expect(code, text).toBe(EXIT.inconclusive);
    expect(evidence).toMatchObject({ verdict: "inconclusive", steps: { build: { xdr: "AAAA" } } });
    expect(evidence!.inconclusive).toMatch(/^\/quote\/build returned an XDR that does not decode as a transaction: /);
    expect(evidence!.http.map((h) => h.service)).toEqual(Array(6).fill("soroswap"));
    expect(rpcCalls).toEqual([]);
  });

  it("inconclusive: an unexpected error still leaves the evidence recorded so far (exit 1)", async () => {
    const boom = (line: string): void => {
      if (line.startsWith("[4] build")) throw new Error("unexpected failure while printing");
    };
    const { code, text, evidence } = await spike({ say: boom });
    expect(code, text).toBe(EXIT.inconclusive);
    expect(evidence).toMatchObject({ verdict: "inconclusive", inconclusive: "unexpected error: unexpected failure while printing", steps: { build: { xdr: SWAP.xdr } } });
    expect(evidence!.http).toHaveLength(6);
  });

  it.each([
    ["passes", {}, EXIT.pass],
    ["cannot reach it", { rpcUnreachable: true }, EXIT.inconclusive],
  ] as const)("keeps only the origin of an --rpc URL that carries keys, when the RPC %s", async (_name, o, exit) => {
    const secrets = ["rpc-pass-secret-123", "rpc-path-key-456", "rpc-query-key-789", "rpcuser"];
    const rpc = `https://rpcuser:${secrets[0]}@${RPC_HOST}/v1/${secrets[1]}?apikey=${secrets[2]}`;
    const { code, text, evidence, rpcCalls } = await spike({ ...o, argv: ["--rpc", rpc] });
    expect(code, text).toBe(exit);
    expect(rpcCalls).toHaveLength(1);
    expect(evidence!.inputs.rpcUrl).toBe(`https://${RPC_HOST}`);
    expect(evidence!.http.at(-1)).toMatchObject({ service: "soroban-rpc", url: `https://[redacted]${RPC_HOST}[redacted]` });
    const written = JSON.stringify(evidence);
    for (const s of secrets) {
      expect(written).not.toContain(s);
      expect(text).not.toContain(s);
    }
    if (exit === EXIT.inconclusive) expect(evidence!.inconclusive).toBe(`simulateTransaction: connect ECONNREFUSED https://[redacted]${RPC_HOST}[redacted]`);
  });

  it("inconclusive: the build needs a trustline first (428); the evidence keeps the answer (exit 1)", async () => {
    const build: FakeReply = { status: 428, body: { action: "CREATE_TRUSTLINE", message: "trustline required", actionData: { xdr: "AAAA", signer: SWAP.owner, assetCode: "USDC", assetIssuer: "GISSUER" } } };
    const { code, text, evidence, rpcCalls } = await spike({ build });
    expect(code, text).toBe(EXIT.inconclusive);
    expect(text).toContain("needs CREATE_TRUSTLINE first (428)");
    expect(evidence).toMatchObject({ verdict: "inconclusive", steps: { build: { actionRequired: "CREATE_TRUSTLINE" } } });
    expect(rpcCalls).toEqual([]);
  });

  it("inconclusive: the RPC answers a JSON-RPC error (exit 1)", async () => {
    const { code, text, evidence } = await spike({ rpc: { error: { code: -32600, message: "invalid request" } } });
    expect(code, text).toBe(EXIT.inconclusive);
    expect(evidence!.inconclusive).toContain("JSON-RPC error -32600: invalid request");
  });

  it("needs SOROSWAP_API_KEY; nothing is fetched without it (exit 1)", async () => {
    const { code, text, soroswapCalls, evidence } = await spike({ env: { SOROSWAP_API_KEY: "" } });
    expect(code).toBe(EXIT.inconclusive);
    expect(text).toContain("SOROSWAP_API_KEY is required");
    expect(soroswapCalls).toEqual([]);
    expect(evidence).toBeNull();
  });
});
