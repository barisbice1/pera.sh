/**
 * buildTestContext(): one AppContext for offline API tests (plan 7 offline layer). Everything the
 * API talks to is a fake or a local stand-in: a migrated in-memory PGlite, FakePrivyGateway, the
 * FakeChain, the Soroswap and Iris clients over recorded replies, and a guarded pay fetch with no
 * network. The clock is a ManualClock shared by the context and the chain, so advancing it moves
 * expiries and ledgers together.
 *
 * No Stellar secret key lives here: owners are FakePrivyGateway wallets and sign through
 * privy.ownerSign (the browser's signRawHash stand-in).
 */
import { CCTP, logger, PeraError } from "@pera/core";
import { createIrisClient, type IrisClientOptions, type IrisFee } from "@pera/cctp";
import {
  activateGrant,
  bootstrapUser,
  createAgentToken,
  createGrantDraft,
  hashAgentToken,
  insertPolicy,
  markGrantRecorded,
  type Db,
  type Grant,
} from "@pera/db";
import { openTestDb } from "@pera/db/testing";
import { buildGrantRules, defaultPolicy, defaultRegistry, grantRulesHash, type GrantRules, type Policy } from "@pera/policy";
import { FakePrivyGateway } from "@pera/privy/testing";
import { GRANT_DATA_NAME, normaliseSignature } from "@pera/stellar/pure";
import { createRequestQueue, createSoroswapClient, type SoroswapClient } from "@pera/swap";
import { contractsBody, fakeSoroswapFetch, type FakeSoroswapCall, type FakeSoroswapOptions } from "@pera/swap/testing";
import { createGuardedFetch, type GuardedFetch, type Resolver, type TransportInit } from "@pera/x402";
import { StrKey } from "@stellar/stellar-sdk";
import type { AppContext } from "../context";
import { parseApiEnv } from "../env";
import type { AgentCaller, OwnerWallet, SigningRequest, StepSigner } from "../tools/types";
import { ManualClock, TEST_NOW } from "./clock";
import { FakeChain } from "./fake-chain";

/** pera's demo Soroban contract in tests (in the default policy's writeContracts). */
export const TEST_DEMO_CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 0xde));
/**
 * pera's demo x402 resource in tests; its host is in the default payDomains and is the ALLOW_HTTP_PAY
 * host. A DNS name, because payDomains takes no IP literal: to reach a local fake server, map it
 * with usePayFetch({ allowHttpHost: "demo.pera.test:<port>", transport: null, lookup: () => 127.0.0.1 }).
 */
export const TEST_DEMO_HOST = "demo.pera.test";
export const TEST_DEMO_RESOURCE_URL = `http://${TEST_DEMO_HOST}:4021/weather`;
export const TEST_PAY_HTTP_HOST = `${TEST_DEMO_HOST}:4021`;
/** The Soroswap router and aggregator the @pera/swap fixtures were recorded against, so fixture XDRs validate. */
export const TEST_SOROSWAP_ROUTER = contractsBody().router.address;
export const TEST_SOROSWAP_AGGREGATOR = contractsBody().aggregator.address;

/** Iris message JSON as the API returns it (the client parses and normalises it). */
export interface IrisMessageJson {
  status: string;
  message?: string | null;
  attestation?: string | null;
  eventNonce?: string | null;
  cctpVersion?: number | null;
  delayReason?: string | null;
  destinationMintTxHash?: string | null;
}

export interface FakeIrisOptions {
  /** GET /v2/burn/USDC/fees/{source}/{destination}. Default: finality 1000 and 2000, both at 0 bps. */
  fees?: IrisFee[] | ((sourceDomain: number, destinationDomain: number) => IrisFee[]);
  /** GET /v2/messages/{source}?transactionHash=… → the messages array; [] answers 404 like Iris before it sees a burn. */
  messages?: (sourceDomain: number, txHash: string) => IrisMessageJson[];
}

export interface FakeIris {
  /** Request paths (with query) in order. */
  readonly calls: string[];
  setFees(fees: NonNullable<FakeIrisOptions["fees"]>): void;
  setMessages(messages: NonNullable<FakeIrisOptions["messages"]>): void;
}

export const DEFAULT_IRIS_FEES: IrisFee[] = [
  { finalityThreshold: 1000, minimumFee: 0 },
  { finalityThreshold: 2000, minimumFee: 0 },
];

/** A transport for the guarded pay fetch (GuardedFetchOptions.transport). */
export type PayTransport = (url: URL, init: TransportInit) => Promise<Response>;

/** Public address every hostname resolves to unless a test passes its own resolver: no DNS in tests. */
export const TEST_PUBLIC_IP = "93.184.216.34";
const publicResolver: Resolver = async () => [{ address: TEST_PUBLIC_IP, family: 4 }];

export interface TestContextOptions {
  /** Extra or overriding API env variables (merged over the test defaults). */
  env?: Record<string, string>;
  /** Start time, epoch ms. Default TEST_NOW (2026-12-14T12:00:00Z). */
  now?: number;
  /** FakeChain start ledger. */
  startLedger?: number;
  /** Registry overrides; defaults use TEST_SOROSWAP_ROUTER / TEST_SOROSWAP_AGGREGATOR. */
  registry?: { soroswapRouter?: string | null; soroswapAggregator?: string | null; sacAssets?: Record<string, string> };
  /** false: ctx.soroswap is null (classic path only). Otherwise replies for the fake Soroswap API. */
  soroswap?: false | FakeSoroswapOptions;
  iris?: FakeIrisOptions;
  /**
   * A database to use instead of a fresh PGlite one (e.g. real Postgres in a *.pg.test.ts). It must be
   * migrated already; the caller owns it, so close() leaves it open.
   */
  db?: Db;
}

export interface TestOwner {
  userId: string;
  privyUserId: string;
  /** A Privy identity token for the dashboard authenticator. */
  identityToken: string;
  wallet: OwnerWallet;
  /** The owner's own signature over a 32-byte hash (hex), as the browser's signRawHash returns it. */
  sign(hashHex: string): string;
  /** A StepSigner (mode "ask") that signs every request's hashHex with the owner's key. */
  signer(): StepSigner & { readonly requests: SigningRequest[] };
}

export interface TestContext {
  ctx: AppContext;
  db: Db;
  privy: FakePrivyGateway;
  chain: FakeChain;
  clock: ManualClock;
  iris: FakeIris;
  /** Calls the fake Soroswap API received (null when ctx.soroswap is null). */
  soroswapCalls: FakeSoroswapCall[] | null;
  /** Replaces ctx.soroswap: false → null, else a client over new fake replies. Returns its call log. */
  useSoroswap(opts: false | FakeSoroswapOptions): FakeSoroswapCall[] | null;
  /**
   * Replaces ctx.payFetch with a guarded fetch built from these options (defaults: allowHttpHost
   * TEST_PAY_HTTP_HOST, a resolver that maps every host to TEST_PUBLIC_IP, and a transport that
   * throws no_network_in_tests). Pass transport null to use the real network (for a local fake
   * server such as @pera/x402/testing startFakeX402; then set allowHttpHost to its host).
   */
  usePayFetch(opts?: { allowHttpHost?: string | null; transport?: PayTransport | null; lookup?: Resolver; timeoutMs?: number; maxBodyBytes?: number }): GuardedFetch;
  /** Creates a Privy user with a Stellar wallet, the DB user and wallet rows and (by default) a funded account. */
  createOwner(opts?: { fund?: boolean; usdc?: string }): Promise<TestOwner>;
  /** A pat_ token for the user and the AgentCaller the /mcp authenticator would produce for it. */
  createAgent(userId: string, opts?: { name?: string; expiresAt?: Date | null }): Promise<{ token: string; caller: AgentCaller }>;
  close(): Promise<void>;
}

const noNetwork: PayTransport = async (url) => {
  throw new PeraError("no_network_in_tests", `pay fetch has no network in tests (${url.host}); set a transport with usePayFetch()`);
};

function fakeIris(opts: FakeIrisOptions = {}): { fetch: typeof fetch; control: FakeIris } {
  let fees: NonNullable<FakeIrisOptions["fees"]> = opts.fees ?? DEFAULT_IRIS_FEES;
  let messages: NonNullable<FakeIrisOptions["messages"]> = opts.messages ?? (() => []);
  const calls: string[] = [];
  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const doFetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    calls.push(url.pathname + url.search);
    const fee = /^\/v2\/burn\/USDC\/fees\/(\d+)\/(\d+)$/.exec(url.pathname);
    if (fee) {
      const list = typeof fees === "function" ? fees(Number(fee[1]), Number(fee[2])) : fees;
      return json(200, list);
    }
    const msg = /^\/v2\/messages\/(\d+)$/.exec(url.pathname);
    if (msg) {
      const list = messages(Number(msg[1]), url.searchParams.get("transactionHash") ?? "");
      return list.length === 0 ? json(404, { code: 404, message: "Message not found" }) : json(200, { messages: list });
    }
    return json(404, { code: 404, message: `no fake route for ${url.pathname}` });
  }) as typeof fetch;
  return {
    fetch: doFetch,
    control: {
      calls,
      setFees: (f) => {
        fees = f;
      },
      setMessages: (m) => {
        messages = m;
      },
    },
  };
}

/** Iris without the process-wide rate limiter, so tests never wait. */
const noLimiter: NonNullable<IrisClientOptions["limiter"]> = { acquire: async () => {}, blockFor: () => {} };

function soroswapClient(opts: FakeSoroswapOptions): { client: SoroswapClient; calls: FakeSoroswapCall[] } {
  const fake = fakeSoroswapFetch(opts);
  const client = createSoroswapClient({
    apiKey: "sk_test",
    fetch: fake.fetch,
    queue: createRequestQueue({ minIntervalMs: 0 }),
    maxRetries: 0,
    maxRetryWaitMs: 0,
  });
  return { client, calls: fake.calls };
}

export async function buildTestContext(opts: TestContextOptions = {}): Promise<TestContext> {
  const clock = new ManualClock(opts.now ?? TEST_NOW);
  const chain = new FakeChain({ clock, ...(opts.startLedger === undefined ? {} : { startLedger: opts.startLedger }) });
  const db = opts.db ?? (await openTestDb());
  const privy = new FakePrivyGateway({ now: () => clock.now() });
  const env = parseApiEnv({
    NODE_ENV: "test",
    DASHBOARD_ORIGINS: "http://localhost:5173",
    PUBLIC_API_URL: "http://localhost:3000",
    DEMO_RESOURCE_URL: TEST_DEMO_RESOURCE_URL,
    DEMO_CONTRACT_ID: TEST_DEMO_CONTRACT_ID,
    GRANT_MIN_SECONDS: "1",
    ALLOW_HTTP_PAY: "1",
    ...(opts.env ?? {}),
  });
  const registry = defaultRegistry({
    soroswapRouter: opts.registry?.soroswapRouter === undefined ? TEST_SOROSWAP_ROUTER : opts.registry.soroswapRouter,
    soroswapAggregator: opts.registry?.soroswapAggregator === undefined ? TEST_SOROSWAP_AGGREGATOR : opts.registry.soroswapAggregator,
    ...(opts.registry?.sacAssets ? { sacAssets: opts.registry.sacAssets } : {}),
  });
  const iris = fakeIris(opts.iris);
  const log = logger.child({ name: "test" }, { level: "silent" });

  const ctx: AppContext = {
    env,
    db,
    privy,
    stellar: chain,
    registry,
    clock,
    log,
    soroswap: null,
    iris: createIrisClient({ fetch: iris.fetch, baseUrl: CCTP.irisUrl, limiter: noLimiter, timeoutMs: 5_000 }),
    payFetch: createGuardedFetch({ timeoutMs: 5_000, maxBodyBytes: 65_536, allowHttpHost: TEST_PAY_HTTP_HOST, lookup: publicResolver, transport: noNetwork }),
    // The pay engineer overrides this for the fake x402 resource; nothing listens here.
    x402Rpc: { url: "http://127.0.0.1:9/fake-rpc", horizonUrl: "http://127.0.0.1:9/fake-horizon" },
  };

  const tc: TestContext = {
    ctx,
    db,
    privy,
    chain,
    clock,
    iris: iris.control,
    soroswapCalls: null,
    useSoroswap(o) {
      if (o === false) {
        ctx.soroswap = null;
        tc.soroswapCalls = null;
        return null;
      }
      const { client, calls } = soroswapClient(o);
      ctx.soroswap = client;
      tc.soroswapCalls = calls;
      return calls;
    },
    usePayFetch(o = {}) {
      const transport = o.transport === undefined ? noNetwork : o.transport;
      const fetchFn = createGuardedFetch({
        timeoutMs: o.timeoutMs ?? 5_000,
        maxBodyBytes: o.maxBodyBytes ?? 65_536,
        allowHttpHost: o.allowHttpHost === undefined ? TEST_PAY_HTTP_HOST : o.allowHttpHost,
        lookup: o.lookup ?? publicResolver,
        ...(transport ? { transport } : {}),
      });
      ctx.payFetch = fetchFn;
      return fetchFn;
    },
    async createOwner(o = {}) {
      const privyUserId = privy.addUser();
      const w = privy.createWallet(privyUserId);
      const { user } = await bootstrapUser(db, {
        privyUserId,
        wallet: { address: w.address, privyWalletId: w.id },
        now: new Date(clock.now()),
      });
      if (o.fund !== false) chain.fund(w.address);
      if (o.usdc !== undefined) chain.setTrustline(w.address, "USDC", { balance: o.usdc });
      const wallet: OwnerWallet = { userId: user.id, address: w.address, privyWalletId: w.id };
      const sign = (hashHex: string): string => privy.ownerSign(w.id, hashHex);
      return {
        userId: user.id,
        privyUserId,
        identityToken: privy.issueIdentityToken(privyUserId),
        wallet,
        sign,
        signer() {
          const requests: SigningRequest[] = [];
          return {
            mode: "ask" as const,
            requests,
            async sign(request: SigningRequest): Promise<Uint8Array> {
              requests.push(request);
              return normaliseSignature(sign(request.hashHex));
            },
          };
        },
      };
    },
    async createAgent(userId, o = {}) {
      const { token, secret } = await createAgentToken(db, {
        userId,
        name: o.name ?? "test agent",
        expiresAt: o.expiresAt ?? null,
        now: new Date(clock.now()),
      });
      return {
        token: secret,
        caller: { userId, tokenId: token.id, tokenHash: hashAgentToken(secret), tokenName: token.name, client: null },
      };
    },
    async close() {
      if (!opts.db) await db.close();
    },
  };
  if (opts.soroswap !== false) tc.useSoroswap(opts.soroswap ?? {});
  return tc;
}

export interface TestGrantOptions {
  /** Tools that may run without asking; also set on the stored policy so policy ∩ grant allows them. */
  autoTools: Policy["autoTools"];
  /** sha256 of the pat_ tokens the grant names (AgentCaller.tokenHash). */
  agentTokenHashes: string[];
  /** Default 1 hour from the clock. */
  expiresInMs?: number;
  /** Policy fields to sign (default: the deployment default policy for the test env, with autoTools). */
  policy?: Policy;
  /** Default true: also store the policy as the user's current policy (insertPolicy). */
  storePolicy?: boolean;
  /** Default true: add pera's signer on the owner's fake Privy wallet. */
  addSigner?: boolean;
  /** Default true: write the rules hash into the owner's pera.grant entry on the FakeChain. */
  writeRecord?: boolean;
}

/**
 * Gives the owner an active grant the way the real flow ends up: rules from buildGrantRules, the
 * grant rows (draft → recorded → active), the hash in pera.grant on chain and pera's signer on the
 * wallet. Each part can be left out to test the matching failure (no signer, no record).
 */
export async function activateTestGrant(tc: TestContext, owner: TestOwner, o: TestGrantOptions): Promise<{ grant: Grant<GrantRules>; rules: GrantRules; rulesHash: string }> {
  const now = new Date(tc.clock.now());
  const demoHost = tc.ctx.env.DEMO_RESOURCE_URL ? new URL(tc.ctx.env.DEMO_RESOURCE_URL).hostname : null;
  const base = o.policy ?? defaultPolicy({ demoContractId: tc.ctx.env.DEMO_CONTRACT_ID ?? null, demoResourceHost: demoHost });
  const policy: Policy = { ...base, autoTools: o.autoTools };
  // The stored policy never carries bridgeDestination (it comes from the confirmed registration).
  if (o.storePolicy !== false) await insertPolicy(tc.db, { userId: owner.userId, rules: { ...policy, bridgeDestination: null }, now });
  const expiresAt = new Date(now.getTime() + (o.expiresInMs ?? 60 * 60 * 1000));
  const rules = buildGrantRules({
    policy,
    wallet: owner.wallet.address,
    signerId: tc.privy.signerId,
    agentTokenHashes: o.agentTokenHashes,
    createdAt: now,
    expiresAt,
  });
  const rulesHash = grantRulesHash(rules);
  const draft = await createGrantDraft(tc.db, { userId: owner.userId, rules, rulesHash, signerId: tc.privy.signerId, expiresAt, now });
  const recorded = await markGrantRecorded<GrantRules>(tc.db, { id: draft.id, userId: owner.userId, manageDataTx: "0".repeat(64), now });
  if (!recorded) throw new Error("activateTestGrant: markGrantRecorded refused the draft");
  const active = await activateGrant<GrantRules>(tc.db, { id: draft.id, userId: owner.userId, now });
  if (!active) throw new Error("activateTestGrant: activateGrant refused the grant");
  if (o.writeRecord !== false) tc.chain.setData(owner.wallet.address, GRANT_DATA_NAME, Buffer.from(rulesHash, "hex"));
  if (o.addSigner !== false) tc.privy.addSigner(owner.wallet.privyWalletId);
  return { grant: active, rules, rulesHash };
}
