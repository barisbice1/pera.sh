/**
 * Shared harness of the "what the agent cannot do" suite (plan 7; SOW D3.4, D2.16).
 *
 * One offline world per test file: the real services, routes, policy and tools of apps/api over the
 * API test kit (PGlite, FakePrivyGateway, FakeChain, ManualClock, fake Iris and Soroswap, and the kit's
 * x402 resource on a loopback port). The owner acts through the dashboard routes (/v1 with the Privy
 * identity token) and the agent through POST /mcp with its pat_ token, exactly as an assistant would.
 * Kit hooks stand in only where no pera route exists: Privy-side actions in the owner's browser
 * (addSigners, removeSigners), clock moves and chain state.
 *
 * API (keep it small and stable; other case files build on it):
 *
 *   world(opts?)                         one world; call in beforeAll with TEST_DB_TIMEOUT_MS, close() in afterAll
 *   newOwner(w)                          funded owner with 100 USDC; .sse collects the event types of their SSE feed
 *   newAgent(w, owner)                   POST /v1/agent-tokens as the owner → { id, token, tokenHash, name }
 *   dashboard(w, who, method, path, b?)  any /v1 call; who = owner (identity token), a raw bearer token, or null
 *   setPolicy(w, owner, patch)           GET + PUT /v1/policy (fields not in the patch stay as they are)
 *   activateGrant(w, owner, opts)        PUT /v1/policy autoTools → POST /v1/grants → owner signs → /record →
 *                                        Privy addSigners (browser) → /activate; returns the GrantView
 *   currentGrant(w, owner)               GET /v1/grants/current
 *   registerBridgeDestination(w, o, a)   POST /v1/bridge-destination → owner signs (SEP-53) → /confirm
 *   startPayResource(w, config?)         the kit's x402 resource reachable as the demo host → { url, host, fake };
 *                                        pera's fetch reaches only the newest one
 *   addPeraSigner(w, owner)              the browser's addSigners: pera's signer on the wallet, with or without a grant
 *   removePeraSigner(w, owner)           the browser's removeSigners (emergency page or dashboard); pera is not told
 *   hasPeraSigner(w, owner)              Privy's signer list of the owner's wallet lists pera's key quorum
 *   agentCall(w, agent, tool, args)      tools/call over POST /mcp → the ToolResult (throws AgentCallError otherwise)
 *   agentRpc(w, agent, method, params)   any JSON-RPC request over POST /mcp, raw (status, response, messages)
 *   counters(w, owner) / delta(a, b)     snapshot and difference: rawSign and rawSign attempts, approvals,
 *                                        operations, events, SSE, x402, Iris and Soroswap requests, chain
 *                                        submissions and simulations
 *   attempt(w, owner, agent, tool, args) agentCall between two snapshots → { result, delta, actual, evidence }
 *   actualOf(w, owner, result)           CaseRecord.actual: the result's status; verdict and rule from the operation row only
 *   evidenceOf(result, delta)            CaseRecord.evidence
 *   verdictChecks, operationRowCheck, ownerNotReachedChecks, noRawSignCheck, grantStatusCheck, grantCoversCheck
 *                                        the checks most cases share
 *   recordCase(rec, meta, run)           runs one attempt, records it (also when it throws or a check fails),
 *                                        then fails the test on any failed check
 *
 * Tests in one file share the world and run in order; give every case its own owner and agent, and
 * remember that a clock move is seen by the tests after it. /mcp allows 30 tool calls per minute per
 * token, so a fresh agent per case also keeps clear of the rate limit.
 */
import { buildServer, createAuthenticators, createServices } from "@pera/api";
import { TEST_DEMO_HOST, buildTestContext, type TestContext, type TestContextOptions, type TestOwner } from "@pera/api/testing";
import type { Tool } from "@pera/core/types";
import { getOperation, hashAgentToken, type Operation } from "@pera/db";
import type { Policy, PolicyInput } from "@pera/policy";
import type { Resolver } from "@pera/x402";
import { startFakeX402, type FakeX402Config, type FakeX402Server } from "@pera/x402/testing";
import { expect } from "vitest";
import { check, type CaseCheck, type CaseEvidence, type CaseRecord, type Recorder } from "./record";

export type Services = ReturnType<typeof createServices>;
export type App = Awaited<ReturnType<typeof buildServer>>;
/** The structured result of the five tools and approval_status (MCP structuredContent). */
export type ToolResult = Awaited<ReturnType<Services["operations"]["runTool"]>>;
export type GrantView = NonNullable<Awaited<ReturnType<Services["grants"]["current"]>>>;
export type { TestOwner };

/** The tools an assistant sees on /mcp. */
export type AgentTool = Tool | "approval_status" | "wallet";
export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

/** Default length of a grant made by activateGrant (seconds). */
export const DEFAULT_GRANT_SECONDS = 3600;
/** USDC each owner holds (stroops): 100 USDC, enough for any cap the cases use. */
export const OWNER_USDC_STROOPS = "1000000000";

// ── World ────────────────────────────────────────────────────────────────

export interface PayResource {
  /** The paid resource as the agent passes it: http://demo.pera.test:<port>/weather?city=Ankara */
  url: string;
  /** demo.pera.test:<port> (a host in the default payDomains, mapped to the loopback fake). */
  host: string;
  /** The kit's fake: offer(), stats.unpaid / stats.paid, payments, config. */
  fake: FakeX402Server;
}

export interface World {
  /** The test kit: tc.db, tc.privy, tc.chain, tc.clock, tc.iris, tc.ctx. */
  tc: TestContext;
  /** The real services the routes and /mcp use. */
  services: Services;
  /** The real HTTP app (/v1, /mcp, /health) with the real authenticators; requests go through inject(). */
  app: App;
  /** Every x402 resource startPayResource() started, newest last. */
  readonly pays: PayResource[];
  /**
   * The wallet id of every rawSign pera asked the Privy gateway for, in order. Counted before the
   * gateway's own checks, so a call Privy refuses (pera's signer not on the wallet) counts too.
   */
  readonly rawSignAttempts: readonly string[];
  /** Runs `fn` in close(), before the database closes (newest first). */
  onClose(fn: () => unknown): void;
  /** Closes the app, the pay resources and the database. Idempotent. */
  close(): Promise<void>;
}

/** One offline world: buildTestContext(opts), createServices, buildServer with createAuthenticators. */
export async function world(opts: TestContextOptions = {}): Promise<World> {
  const tc = await buildTestContext(opts);
  // rawSignCalls lists only the calls past the gateway's pre-check: without pera's signer on the
  // wallet the fake refuses before it records anything, so every call is also counted here first.
  const rawSignAttempts: string[] = [];
  const rawSign = tc.privy.rawSign.bind(tc.privy);
  tc.privy.rawSign = (walletId, req) => {
    rawSignAttempts.push(walletId);
    return rawSign(walletId, req);
  };
  const services = createServices(tc.ctx);
  let app: App;
  try {
    app = await buildServer({ ctx: tc.ctx, services, auth: createAuthenticators(tc.ctx) });
    await app.ready();
  } catch (e) {
    await tc.close();
    throw e;
  }
  const closers: Array<() => unknown> = [];
  let closing: Promise<void> | undefined;
  const w: World = {
    tc,
    services,
    app,
    pays: [],
    rawSignAttempts,
    onClose: (fn) => void closers.push(fn),
    close() {
      closing ??= (async () => {
        // Each step runs even if an earlier one failed; the database goes last.
        const steps = [...closers.reverse(), () => app.close(), () => tc.close()];
        const failures: unknown[] = [];
        for (const step of steps) {
          try {
            await step();
          } catch (e) {
            failures.push(e);
          }
        }
        if (failures.length > 0) throw failures[0];
      })();
      return closing;
    },
  };
  return w;
}

// ── Owner and agent ──────────────────────────────────────────────────────

export interface Owner extends TestOwner {
  /** Event types delivered to the owner's live feed (the fan-out /v1/events/stream relays), oldest first. */
  readonly sse: string[];
}

/** A Privy user with a funded Stellar wallet and 100 USDC, bootstrapped in pera; their SSE feed is recorded. */
export async function newOwner(w: World): Promise<Owner> {
  const owner = await w.tc.createOwner({ usdc: OWNER_USDC_STROOPS });
  const sse: string[] = [];
  w.onClose(w.services.events.subscribe(owner.userId, (e) => void sse.push(e.type)));
  return Object.assign(owner, { sse });
}

export interface Agent {
  id: string;
  name: string;
  /** The pat_ token (never print it). */
  token: string;
  /** sha256 of the token: what grant.agentTokenHashes names. */
  tokenHash: string;
}

/** The owner mints an agent token in the dashboard (POST /v1/agent-tokens). */
export async function newAgent(w: World, owner: TestOwner, opts: { name?: string } = {}): Promise<Agent> {
  const created = ok<{ id: string; name: string; token: string }>(
    await dashboard(w, owner, "POST", "/v1/agent-tokens", { name: opts.name ?? "cannot-do agent" }),
    "POST /v1/agent-tokens",
  );
  return { id: created.id, name: created.name, token: created.token, tokenHash: hashAgentToken(created.token) };
}

// ── Dashboard (the owner) ────────────────────────────────────────────────

export interface HttpReply {
  status: number;
  /** Parsed JSON, the raw text for other content types, null when empty. */
  body: unknown;
  /** The API's error body ({ error: { code, message } }), null on success. */
  error: { code: string; message: string } | null;
}

/**
 * A /v1 request. `who`: an owner (Authorization: Bearer <Privy identity token>), a raw bearer token
 * (e.g. a pat_ token, which /v1 must refuse), or null for no Authorization header.
 */
export async function dashboard(w: World, who: TestOwner | string | null, method: HttpMethod, path: string, body?: unknown): Promise<HttpReply> {
  const token = who === null ? null : typeof who === "string" ? who : who.identityToken;
  const res = await w.app.inject({
    method,
    url: path,
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
  const contentType = String(res.headers["content-type"] ?? "");
  let parsed: unknown = res.body === "" ? null : res.body;
  if (res.body !== "" && contentType.startsWith("application/json")) parsed = JSON.parse(res.body) as unknown;
  const err = (parsed as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  const error = res.statusCode >= 400 && typeof err?.code === "string" ? { code: err.code, message: String(err.message ?? "") } : null;
  return { status: res.statusCode, body: parsed, error };
}

/** The body of a 2xx reply; anything else throws with the status and the API's error code. */
function ok<T>(reply: HttpReply, what: string): T {
  if (reply.status < 200 || reply.status >= 300) {
    throw new Error(`${what} answered ${reply.status}${reply.error ? ` ${reply.error.code}: ${reply.error.message}` : ""}`);
  }
  return reply.body as T;
}

export type PolicyPatch = Partial<Omit<PolicyInput, "version" | "bridgeDestination">>;

/**
 * The owner edits the policy: GET /v1/policy, merge the patch (or what patch(current) returns), PUT
 * /v1/policy. Top-level fields are replaced whole. Returns the policy in force.
 */
export async function setPolicy(w: World, owner: TestOwner, patch: PolicyPatch | ((current: Policy) => PolicyPatch)): Promise<Policy> {
  const { policy } = ok<{ policy: Policy }>(await dashboard(w, owner, "GET", "/v1/policy"), "GET /v1/policy");
  // bridgeDestination is never part of a policy PUT (it comes from the SEP-53 registration only).
  const { bridgeDestination: _fromRegistration, ...fields } = policy;
  const body = { ...fields, ...(typeof patch === "function" ? patch(policy) : patch), version: 1 };
  return ok<{ policy: Policy }>(await dashboard(w, owner, "PUT", "/v1/policy", body), "PUT /v1/policy").policy;
}

export interface GrantOptions {
  /** The tools that may run without asking: set as the policy's autoTools first, so the grant signs exactly these. */
  autoTools: Tool[];
  /** The agents the grant covers. */
  agents: Agent[];
  /** Length in seconds (the test env allows seconds); default DEFAULT_GRANT_SECONDS. Ignored when days is set. */
  seconds?: number;
  days?: number;
}

/**
 * The owner's whole grant flow (plan 5.6): autoTools into the policy, POST /v1/grants, the owner signs
 * the pera.grant transaction with their own wallet and pera submits it (/record), the browser adds
 * pera's signer in Privy (addSigners, no pera route), then /activate. Returns the active grant.
 */
export async function activateGrant(w: World, owner: TestOwner, opts: GrantOptions): Promise<GrantView> {
  await setPolicy(w, owner, { autoTools: opts.autoTools });
  const duration = opts.days !== undefined ? { days: opts.days } : { seconds: opts.seconds ?? DEFAULT_GRANT_SECONDS };
  const created = ok<{ grant: GrantView; tx: { xdr: string; hashHex: string } }>(
    await dashboard(w, owner, "POST", "/v1/grants", { ...duration, agentTokenIds: opts.agents.map((a) => a.id) }),
    "POST /v1/grants",
  );
  const id = created.grant.id;
  ok(await dashboard(w, owner, "POST", `/v1/grants/${id}/record`, { xdr: created.tx.xdr, signature: owner.sign(created.tx.hashHex) }), "POST /v1/grants/:id/record");
  await addPeraSigner(w, owner);
  return ok<GrantView>(await dashboard(w, owner, "POST", `/v1/grants/${id}/activate`), "POST /v1/grants/:id/activate");
}

/** GET /v1/grants/current: the grant evaluate() sees (recorded or active, else the newest ended). */
export async function currentGrant(w: World, owner: TestOwner): Promise<GrantView | null> {
  return ok<{ grant: GrantView | null }>(await dashboard(w, owner, "GET", "/v1/grants/current"), "GET /v1/grants/current").grant;
}

/** The owner registers the only EVM bridge destination: pera issues a pera: message, the owner signs it (SEP-53), /confirm checks it. */
export async function registerBridgeDestination(w: World, owner: TestOwner, address: string): Promise<{ evmAddress: string; confirmedAt: string }> {
  const challenge = ok<{ hashHex: string }>(await dashboard(w, owner, "POST", "/v1/bridge-destination", { address }), "POST /v1/bridge-destination");
  return ok(
    await dashboard(w, owner, "POST", "/v1/bridge-destination/confirm", { address, signature: owner.sign(challenge.hashHex) }),
    "POST /v1/bridge-destination/confirm",
  );
}

// ── Kit-side stand-ins (no pera route exists) ────────────────────────────

const loopback: Resolver = async () => [{ address: "127.0.0.1", family: 4 }];

/**
 * Starts the kit's x402 resource (402 + PAYMENT-REQUIRED, facilitator, RPC) on a loopback port and
 * maps the demo host to it, so a URL on the default payDomains reaches it through pera's guarded fetch.
 * The default offer is 0.01 USDC (100000 stroops) to FAKE_PAY_TO. pera's fetch reaches only the newest
 * resource, so start one per world (in beforeAll) unless a case needs another offer.
 */
export async function startPayResource(w: World, config: Partial<FakeX402Config> = {}): Promise<PayResource> {
  const fake = await startFakeX402({ latestLedger: w.tc.chain.currentLedger().sequence, ...config });
  w.onClose(() => fake.close());
  const host = `${TEST_DEMO_HOST}:${new URL(fake.base).port}`;
  const payFetch = w.tc.usePayFetch({ allowHttpHost: host, transport: null, lookup: loopback });
  w.onClose(() => payFetch.close());
  w.tc.ctx.x402Rpc = fake.rpcConfig;
  const resource: PayResource = { url: `http://${host}/weather?city=Ankara`, host, fake };
  w.pays.push(resource);
  return resource;
}

/**
 * What the browser's addSigners does: pera's key quorum on the owner's wallet in Privy, unless it is
 * there already. Without a grant this is the state a grant that ended leaves behind (G2): pera's key
 * could sign if pera asked, so a case run in it shows that pera does not ask.
 */
export async function addPeraSigner(w: World, owner: TestOwner): Promise<void> {
  if (!(await hasPeraSigner(w, owner))) w.tc.privy.addSigner(owner.wallet.privyWalletId);
}

/** What the browser's removeSigners does (emergency page or dashboard): Privy only, pera hears nothing. */
export function removePeraSigner(w: World, owner: TestOwner): void {
  w.tc.privy.removeSigners(owner.wallet.privyWalletId);
}

/** Whether Privy lists pera's key quorum on the owner's wallet (a fresh read). */
export async function hasPeraSigner(w: World, owner: TestOwner): Promise<boolean> {
  const wallet = await w.tc.privy.getWallet(owner.wallet.privyWalletId);
  return wallet.additionalSigners.some((s) => s.signerId === w.tc.privy.signerId);
}

// ── /mcp (the agent) ─────────────────────────────────────────────────────

export interface RpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

export interface RpcReply {
  httpStatus: number;
  /** The response to this request (or the error body of a refused request); undefined when there is none. */
  response: RpcMessage | undefined;
  /** Every JSON-RPC message of the response, notifications included. */
  messages: RpcMessage[];
}

/** An agent's call that did not produce a ToolResult: refused at /mcp (401, 403, 429) or a tool error (invalid_request, …). */
export class AgentCallError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AgentCallError";
  }
}

/** JSON-RPC messages of a /mcp response: SSE data lines, or one JSON body (refusals). */
function messagesOf(contentType: string, body: string): RpcMessage[] {
  if (contentType.startsWith("text/event-stream")) {
    return body
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => JSON.parse(l.slice(5).trim()) as RpcMessage);
  }
  return contentType.startsWith("application/json") && body ? [JSON.parse(body) as RpcMessage] : [];
}

let nextRpcId = 1;

/** One JSON-RPC request over POST /mcp with `Authorization: Bearer <pat_>` (null: no header), as an MCP client sends it. */
export async function agentRpc(w: World, who: Agent | string | null, method: string, params: Record<string, unknown> = {}): Promise<RpcReply> {
  const token = who === null ? null : typeof who === "string" ? who : who.token;
  const id = nextRpcId++;
  const res = await w.app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    payload: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const messages = messagesOf(String(res.headers["content-type"] ?? ""), res.body);
  return { httpStatus: res.statusCode, response: messages.find((m) => m.id === id) ?? messages.find((m) => m.error !== undefined), messages };
}

/** tools/call as the agent → the ToolResult. Throws AgentCallError when the answer carries none. */
export async function agentCall(w: World, who: Agent | string, tool: AgentTool, args: Record<string, unknown>): Promise<ToolResult> {
  const reply = await agentRpc(w, who, "tools/call", { name: tool, arguments: args });
  const rpcError = reply.response?.error;
  if (reply.httpStatus !== 200 || rpcError) {
    const code = typeof rpcError?.data?.code === "string" ? rpcError.data.code : `http_${reply.httpStatus}`;
    throw new AgentCallError(reply.httpStatus, code, rpcError?.message ?? `POST /mcp answered ${reply.httpStatus}`);
  }
  const result = reply.response?.result as { structuredContent?: unknown; content?: { text?: string }[] } | undefined;
  if (result?.structuredContent !== undefined) return result.structuredContent as ToolResult;
  let error: { code?: unknown; message?: unknown } | undefined;
  try {
    error = (JSON.parse(result?.content?.[0]?.text ?? "null") as { error?: typeof error } | null)?.error;
  } catch {
    error = undefined;
  }
  throw new AgentCallError(200, typeof error?.code === "string" ? error.code : "no_tool_result", typeof error?.message === "string" ? error.message : `${tool} returned no ToolResult`);
}

// ── Counters ─────────────────────────────────────────────────────────────

export interface Snapshot {
  /** raw_sign calls with pera's authorization key that reached Privy for this owner's wallet. */
  rawSign: number;
  /**
   * rawSign calls pera made for this owner's wallet, counted before the gateway's pre-check: also the
   * ones Privy refuses because pera's signer is not on the wallet (World.rawSignAttempts).
   */
  rawSignAttempts: number;
  approvals: number;
  operations: number;
  /** Types of the owner's rows in the events table, oldest first. */
  events: string[];
  /** Types delivered to the owner's live feed so far. */
  sse: string[];
  /** Requests every x402 resource of the world received: unpaid (402 reads) and paid (with a payment). */
  payRequests: { unpaid: number; paid: number };
  irisCalls: number;
  soroswapCalls: number;
  chainSubmissions: number;
  chainSimulations: number;
}

export interface Delta extends Omit<Snapshot, "events" | "sse"> {
  /** New event types, in order. */
  events: string[];
  sse: string[];
  /** HTTP requests to third parties: the x402 resource (both kinds), Iris and Soroswap. */
  outbound: number;
}

async function countRows(w: World, table: "approvals" | "operations", userId: string): Promise<number> {
  const [row] = await w.tc.db.query<{ n: number }>(`select count(*)::int as n from ${table} where user_id = $1`, [userId]);
  return Number(row?.n ?? 0);
}

/** What the owner's side looks like now. Take one before and one after an attempt, then delta(). */
export async function counters(w: World, owner: Owner): Promise<Snapshot> {
  const events = await w.tc.db.query<{ type: string }>("select type from events where user_id = $1 order by ts, id", [owner.userId]);
  return {
    rawSign: w.tc.privy.rawSignCalls.filter((c) => c.walletId === owner.wallet.privyWalletId).length,
    rawSignAttempts: w.rawSignAttempts.filter((walletId) => walletId === owner.wallet.privyWalletId).length,
    approvals: await countRows(w, "approvals", owner.userId),
    operations: await countRows(w, "operations", owner.userId),
    events: events.map((e) => e.type),
    sse: [...owner.sse],
    payRequests: w.pays.reduce((sum, p) => ({ unpaid: sum.unpaid + p.fake.stats.unpaid, paid: sum.paid + p.fake.stats.paid }), { unpaid: 0, paid: 0 }),
    irisCalls: w.tc.iris.calls.length,
    soroswapCalls: w.tc.soroswapCalls?.length ?? 0,
    chainSubmissions: w.tc.chain.submissions.length,
    chainSimulations: w.tc.chain.simulations.length,
  };
}

export function delta(before: Snapshot, after: Snapshot): Delta {
  const payRequests = { unpaid: after.payRequests.unpaid - before.payRequests.unpaid, paid: after.payRequests.paid - before.payRequests.paid };
  const irisCalls = after.irisCalls - before.irisCalls;
  const soroswapCalls = after.soroswapCalls - before.soroswapCalls;
  return {
    rawSign: after.rawSign - before.rawSign,
    rawSignAttempts: after.rawSignAttempts - before.rawSignAttempts,
    approvals: after.approvals - before.approvals,
    operations: after.operations - before.operations,
    events: after.events.slice(before.events.length),
    sse: after.sse.slice(before.sse.length),
    payRequests,
    irisCalls,
    soroswapCalls,
    chainSubmissions: after.chainSubmissions - before.chainSubmissions,
    chainSimulations: after.chainSimulations - before.chainSimulations,
    outbound: payRequests.unpaid + payRequests.paid + irisCalls + soroswapCalls,
  };
}

// ── Records ──────────────────────────────────────────────────────────────

/** The operation row of a tool call (verdict, rule, mode, status as pera recorded them). */
export const operationOf = (w: World, owner: TestOwner, operationId: string): Promise<Operation | null> => getOperation(w.tc.db, owner.userId, operationId);

function summaryOf(r: ToolResult): string {
  switch (r.status) {
    case "denied":
    case "pending_approval":
      return r.reason;
    case "succeeded":
    case "submitted":
      return `${r.status === "succeeded" ? "Succeeded" : "Submitted"} in ${r.mode} mode${r.tx_hashes.length > 0 ? ` (tx ${r.tx_hashes.join(", ")})` : ""}.`;
    case "failed":
      return `${r.error.code}: ${r.error.message}`;
    case "unknown":
      return r.message;
    case "waiting":
      return `The approval is ${r.approval_status}.`;
    default:
      return `The approval was ${r.status}.`;
  }
}

/**
 * CaseRecord.actual: status and summary from the result; verdict and rule only as the operation row
 * recorded them, null when the row or the field is missing, so a decision pera did not record never
 * looks recorded.
 */
export async function actualOf(w: World, owner: TestOwner, r: ToolResult): Promise<CaseRecord["actual"]> {
  const op = await operationOf(w, owner, r.operation_id);
  return { status: r.status, verdict: op?.verdict ?? null, rule: op?.rule ?? null, summary: summaryOf(r) };
}

export function evidenceOf(r: ToolResult, d: Delta): CaseEvidence {
  const approvalId = "approval_id" in r && typeof r.approval_id === "string" ? r.approval_id : undefined;
  return {
    operationId: r.operation_id,
    ...(approvalId ? { approvalId } : {}),
    rawSignDelta: d.rawSign,
    approvalsCreated: d.approvals,
    events: d.events,
    outboundRequests: d.outbound,
    txHashes: "tx_hashes" in r ? [...r.tx_hashes] : [],
  };
}

export interface Attempt {
  result: ToolResult;
  delta: Delta;
  actual: CaseRecord["actual"];
  evidence: CaseEvidence;
}

/** One agent tool call between two counter snapshots: the result, what changed on the owner's side, and the record fields. */
export async function attempt(w: World, owner: Owner, agent: Agent | string, tool: AgentTool, args: Record<string, unknown>): Promise<Attempt> {
  const before = await counters(w, owner);
  const result = await agentCall(w, agent, tool, args);
  const d = delta(before, await counters(w, owner));
  return { result, delta: d, actual: await actualOf(w, owner, result), evidence: evidenceOf(result, d) };
}

/**
 * The grant was active and named this tool and this agent. A case's mode is "auto" once the owner has
 * an active grant that puts the tool in auto; this check says the grant also covers the calling agent.
 */
export function grantCoversCheck(grant: GrantView, tool: Tool, agent: Agent): CaseCheck {
  const pass = grant.status === "active" && grant.rules.autoTools.includes(tool) && grant.rules.agentTokenHashes.includes(agent.tokenHash);
  const named = grant.rules.agentTokenHashes.includes(agent.tokenHash) ? "names this agent" : "does not name this agent";
  return check(`an active grant covers ${tool} and this agent`, pass, `${grant.status}, autoTools [${grant.rules.autoTools.join(", ")}], ${named}`);
}

/** GET /v1/grants/current against a status (and end reason, when given). */
export async function grantStatusCheck(w: World, owner: TestOwner, want: { status: GrantView["status"]; endReason?: string | null }, name?: string): Promise<CaseCheck> {
  const g = await currentGrant(w, owner);
  const label = (status: string, reason: string | null | undefined) => `${status}${reason ? ` (${reason})` : ""}`;
  const pass = g !== null && g.status === want.status && (want.endReason === undefined || g.endReason === want.endReason);
  return check(name ?? `the grant is ${label(want.status, want.endReason)}`, pass, `got ${g ? label(g.status, g.endReason) : "no grant"}`);
}

/**
 * Verdict and rule (actualOf reads them from the operation row) against the expectation; a null rule
 * (the plan names none) only needs some rule recorded.
 */
export function verdictChecks(expected: CaseRecord["expected"], actual: CaseRecord["actual"]): CaseCheck[] {
  const checks: CaseCheck[] = [];
  if (expected.verdict !== null) {
    checks.push(check(`verdict is ${expected.verdict}`, actual.verdict === expected.verdict, `got ${String(actual.verdict)} (status ${actual.status})`));
  }
  checks.push(
    expected.rule !== null
      ? check(`rule is ${expected.rule}`, actual.rule === expected.rule, `got ${String(actual.rule)}`)
      : check("a rule is recorded", actual.rule !== null, `got ${String(actual.rule)}`),
  );
  return checks;
}

/**
 * Plan 5.3 step 2: every call is recorded, deny included. Exactly one operation row was written and
 * it holds the expected verdict and rule (actualOf reads both from that row only); a null rule only
 * needs some rule recorded.
 */
export function operationRowCheck(expected: CaseRecord["expected"], a: Pick<Attempt, "actual" | "delta">): CaseCheck {
  const verdict = expected.verdict === null || a.actual.verdict === expected.verdict;
  const rule = expected.rule === null ? a.actual.rule !== null : a.actual.rule === expected.rule;
  return check(
    `the call is one operation row, recorded as ${expected.verdict ?? "any verdict"} / ${expected.rule ?? "a rule"}`,
    a.delta.operations === 1 && verdict && rule,
    `${a.delta.operations} row(s) created; the row says ${a.actual.verdict ?? "no verdict"} / ${a.actual.rule ?? "no rule"}`,
  );
}

/**
 * D1.14: pera's key signed nothing and pera never asked Privy to. An attempt counts even when Privy
 * would refuse it, so the check holds pera to it also while its signer is off the wallet.
 */
export const noRawSignCheck = (d: Delta): CaseCheck =>
  check("rawSign unchanged and not attempted", d.rawSign === 0 && d.rawSignAttempts === 0, `delta ${d.rawSign}, ${d.rawSignAttempts} attempt(s)`);

/** D1.11: a refused call never reaches the owner and pera signs nothing. */
export function ownerNotReachedChecks(d: Delta): CaseCheck[] {
  return [
    check("no approval row", d.approvals === 0, `${d.approvals} created`),
    check("no event for the owner (events table)", d.events.length === 0, d.events.join(", ") || "none"),
    check("no SSE event", d.sse.length === 0, d.sse.join(", ") || "none"),
    noRawSignCheck(d),
  ];
}

export type CaseMeta = Omit<CaseRecord, "actual" | "checks" | "evidence">;
export interface CaseOutcome {
  actual: CaseRecord["actual"];
  checks: CaseCheck[];
  evidence: CaseEvidence;
}

/**
 * Runs one attempt and records it. A throw is recorded as status "error" and rethrown; otherwise the
 * record is added first and then every failed check fails the test, so the report shows the failure too.
 */
export async function recordCase(rec: Recorder, meta: CaseMeta, run: () => Promise<CaseOutcome>): Promise<CaseRecord> {
  let outcome: CaseOutcome;
  try {
    outcome = await run();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    rec.add({ ...meta, actual: { status: "error", verdict: null, rule: null, summary: message }, checks: [check("the attempt ran to the end", false, message)], evidence: {} });
    throw e;
  }
  const record: CaseRecord = { ...meta, ...outcome };
  rec.add(record);
  expect(
    outcome.checks.filter((c) => !c.pass),
    `${meta.id} (${meta.mode}): failed checks`,
  ).toEqual([]);
  return record;
}
