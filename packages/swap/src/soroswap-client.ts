import { PeraError, childLogger, isContractId, isGAddress } from "@pera/core";
import type { z } from "zod";
import { type FetchFn, fetchText, parseJson, retryAfterMs } from "./http";
import { type RequestQueue, createRequestQueue } from "./queue";
import { assertSlippageBps, computeDestMin } from "./slippage";
import {
  SoroswapActionSchema,
  SoroswapBuildSchema,
  SoroswapContractAddressSchema,
  SoroswapErrorSchema,
  SoroswapQuoteSchema,
  SoroswapTokenListSchema,
} from "./soroswap-schemas";

export const SOROSWAP_BASE_URL = "https://api.soroswap.finance";
/** Sent on every call: the API quotes mainnet when the parameter is missing. */
export const SOROSWAP_NETWORK = "testnet";
/** Testnet quotes only come from Soroswap pools. */
export const SOROSWAP_PROTOCOLS: readonly string[] = ["soroswap"];
/** Free plan: 1 request/s for the server's single key. */
export const SOROSWAP_MIN_INTERVAL_MS = 1000;
export const SOROSWAP_TIMEOUT_MS = 10_000;
/** A built Soroban swap XDR is valid this long; it is never re-prepared, so quote and build again instead. */
export const SOROSWAP_XDR_VALIDITY_SECONDS = 180;

const log = childLogger("swap.soroswap");

export type SoroswapContractName = "router" | "aggregator" | "factory";

export interface SoroswapClientOptions {
  /** `sk_…`. Sent only as a Bearer header; never logged or put in an error. */
  apiKey: string;
  baseUrl?: string;
  fetch?: FetchFn;
  /** Defaults to the process-wide queue shared by every client. */
  queue?: RequestQueue;
  timeoutMs?: number;
  /** 429 retries before giving up (default 2). */
  maxRetries?: number;
  /** Longest Retry-After worth waiting for (default 10 s); anything longer fails at once so the caller can take the classic path. */
  maxRetryWaitMs?: number;
  /** Longest wait for a queue slot (default 30 s), e.g. while a long Retry-After holds the queue; beyond it calls fail fast. */
  maxQueueWaitMs?: number;
}

export interface QuoteRequest {
  /** Contract ids (C…). */
  assetIn: string;
  assetOut: string;
  /** Exact input in stroops. */
  amount: string | bigint;
  slippageBps: number;
}

export interface QuoteRoute {
  platform: "router" | "aggregator";
  paths: { protocol: string; path: string[]; percent: string }[];
}

export interface Quote {
  assetIn: string;
  assetOut: string;
  amountIn: string;
  /** Expected output. */
  amountOut: string;
  /** Minimum output after slippage (`otherAmountThreshold`), what the card and the swap_min_out rule use. */
  minOut: string;
  slippageBps: number;
  route: QuoteRoute;
  priceImpactPct: string | null;
  /** The response body exactly as received (frozen); /quote/build gets it back unchanged. */
  raw: Readonly<Record<string, unknown>>;
}

export interface SoroswapToken {
  code: string;
  /** Contract id (C…). */
  contract: string;
  name: string | null;
  decimals: number;
  issuer: string | null;
}

export interface SoroswapClient {
  /** POST /quote: EXACT_IN over `protocols: ["soroswap"]`. */
  quote(req: QuoteRequest): Promise<Quote>;
  /** POST /quote/build with `from` only: Soroban routes deliver to the signer, so `to` is never sent. */
  build(req: { quote: Quote; from: string }): Promise<{ xdr: string }>;
  /** GET /api/tokens, testnet entries. */
  tokens(): Promise<SoroswapToken[]>;
  /** GET /api/testnet/{name}. */
  contractAddress(name: SoroswapContractName): Promise<string>;
}

/**
 * 428 from /quote/build. CREATE_TRUSTLINE carries an unsigned changeTrust transaction for the owner;
 * it becomes the first signing request of the same approval (plan 5.4), after validateTrustlineXdr.
 */
export class SoroswapActionRequiredError extends PeraError {
  readonly action: string;
  readonly xdr: string | null;
  readonly signer: string | null;
  readonly assetCode: string | null;
  readonly assetIssuer: string | null;

  constructor(input: { action: string; message: string; xdr: string | null; signer: string | null; assetCode: string | null; assetIssuer: string | null }) {
    super(input.action === "CREATE_TRUSTLINE" ? "soroswap_trustline_required" : "soroswap_action_required", input.message, {
      details: { status: 428, action: input.action, signer: input.signer, assetCode: input.assetCode, assetIssuer: input.assetIssuer },
    });
    this.name = "SoroswapActionRequiredError";
    this.action = input.action;
    this.xdr = input.xdr;
    this.signer = input.signer;
    this.assetCode = input.assetCode;
    this.assetIssuer = input.assetIssuer;
  }
}

let shared: RequestQueue | undefined;

/** The queue every client uses unless given another: one Soroswap key per server means one rate limit. */
export function sharedSoroswapQueue(): RequestQueue {
  shared ??= createRequestQueue({ minIntervalMs: SOROSWAP_MIN_INTERVAL_MS });
  return shared;
}

const INT64_MAX = (1n << 63n) - 1n;

export function createSoroswapClient(opts: SoroswapClientOptions): SoroswapClient {
  // Printable ASCII only, so the key can never be echoed by a header-encoding error.
  if (!/^[\x21-\x7e]+$/.test(opts.apiKey)) throw new PeraError("swap_invalid_input", "a Soroswap API key is required");
  const apiKey = opts.apiKey;
  const baseUrl = (opts.baseUrl ?? SOROSWAP_BASE_URL).replace(/\/+$/, "");
  const fetchFn: FetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
  const queue = opts.queue ?? sharedSoroswapQueue();
  const timeoutMs = opts.timeoutMs ?? SOROSWAP_TIMEOUT_MS;
  const maxRetries = opts.maxRetries ?? 2;
  const maxRetryWaitMs = opts.maxRetryWaitMs ?? 10_000;
  const maxQueueWaitMs = opts.maxQueueWaitMs ?? 30_000;

  async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const url = `${baseUrl}${path}?network=${SOROSWAP_NETWORK}`;
    const headers: Record<string, string> = { Accept: "application/json", Authorization: `Bearer ${apiKey}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const init: RequestInit = { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
    for (let attempt = 0; ; attempt++) {
      const queuedMs = queue.estimateWaitMs();
      if (queuedMs > maxQueueWaitMs) {
        throw new PeraError("soroswap_rate_limited", "Soroswap rate limit: try again later or use the classic path", {
          details: { path, waitMs: queuedMs, attempts: attempt },
        });
      }
      await queue.acquire();
      const started = Date.now();
      const res = await fetchText(fetchFn, url, init, { timeoutMs, service: "soroswap" });
      const json = parseJson(res.text);
      log.debug({ method, path, status: res.status, ms: Date.now() - started }, "soroswap request");
      if (res.status >= 200 && res.status < 300) {
        if (json === undefined) throw new PeraError("soroswap_bad_response", `${path} returned a body that is not JSON`, { details: { path, status: res.status } });
        return json;
      }
      if (res.status === 429) {
        const waitMs = retryAfterMs(res.headers.get("retry-after"), json, Date.now()) ?? SOROSWAP_MIN_INTERVAL_MS;
        queue.deferUntil(Date.now() + waitMs);
        if (attempt >= maxRetries || waitMs > maxRetryWaitMs) {
          log.warn({ path, retryAfterMs: waitMs, attempts: attempt + 1 }, "soroswap rate limit, giving up");
          throw new PeraError("soroswap_rate_limited", "Soroswap rate limit: try again later or use the classic path", {
            details: { path, status: 429, retryAfterMs: waitMs, attempts: attempt + 1 },
          });
        }
        log.warn({ path, retryAfterMs: waitMs, attempt: attempt + 1 }, "soroswap rate limit, waiting");
        continue;
      }
      throw errorFor(path, res.status, json, apiKey);
    }
  }

  return {
    async quote(req) {
      const normalized = normalizeQuoteRequest(req);
      const body = await call("POST", "/quote", {
        assetIn: normalized.assetIn,
        assetOut: normalized.assetOut,
        amount: normalized.amount,
        tradeType: "EXACT_IN",
        protocols: [...SOROSWAP_PROTOCOLS],
        slippageBps: normalized.slippageBps,
      });
      return toQuote(body, normalized);
    },

    async build({ quote, from }) {
      if (!isGAddress(from)) throw new PeraError("swap_invalid_input", "from must be the owner's G… account");
      // The quote travels back unchanged, so its derived fields must still describe that raw body.
      const again = toQuote(quote.raw, { assetIn: quote.assetIn, assetOut: quote.assetOut, amount: quote.amountIn, slippageBps: quote.slippageBps });
      if (again.amountOut !== quote.amountOut || again.minOut !== quote.minOut) {
        throw new PeraError("soroswap_quote_mismatch", "quote fields do not match the raw quote body");
      }
      // No `to`: Soroban routes only deliver to the signing account, and the owner is the signer.
      const body = await call("POST", "/quote/build", { quote: quote.raw, from });
      return { xdr: parse(SoroswapBuildSchema, body, "/quote/build").xdr };
    },

    async tokens() {
      const list = parse(SoroswapTokenListSchema, await call("GET", "/api/tokens"), "/api/tokens");
      const testnet = list.find((n) => n.network === SOROSWAP_NETWORK);
      if (!testnet) throw new PeraError("soroswap_bad_response", "/api/tokens has no testnet entry", { details: { path: "/api/tokens" } });
      return testnet.assets.map((a) => ({ code: a.code, contract: a.contract, name: a.name ?? null, decimals: a.decimals, issuer: a.issuer ?? null }));
    },

    async contractAddress(name) {
      const path = `/api/${SOROSWAP_NETWORK}/${name}`;
      return parse(SoroswapContractAddressSchema, await call("GET", path), path).address;
    },
  };
}

interface NormalizedQuoteRequest {
  assetIn: string;
  assetOut: string;
  amount: string;
  slippageBps: number;
}

function normalizeQuoteRequest(req: QuoteRequest): NormalizedQuoteRequest {
  if (!isContractId(req.assetIn) || !isContractId(req.assetOut)) {
    throw new PeraError("swap_invalid_input", "assetIn and assetOut must be contract ids (C…)");
  }
  if (req.assetIn === req.assetOut) throw new PeraError("swap_same_asset", "assetIn and assetOut are the same asset");
  const amount = typeof req.amount === "bigint" ? req.amount.toString() : req.amount;
  if (!/^[1-9][0-9]{0,18}$/.test(amount) || BigInt(amount) > INT64_MAX) {
    throw new PeraError("swap_invalid_amount", "amount must be a positive integer amount in stroops (int64)");
  }
  assertSlippageBps(req.slippageBps);
  return { assetIn: req.assetIn, assetOut: req.assetOut, amount, slippageBps: req.slippageBps };
}

/** Validates a quote body against the request; anything off means pera cannot show or build it. */
function toQuote(body: unknown, req: NormalizedQuoteRequest): Quote {
  const q = parse(SoroswapQuoteSchema, body, "/quote");
  const problems: string[] = [];
  if (q.assetIn !== req.assetIn) problems.push(`assetIn is ${q.assetIn}, not ${req.assetIn}`);
  if (q.assetOut !== req.assetOut) problems.push(`assetOut is ${q.assetOut}, not ${req.assetOut}`);
  if (q.tradeType !== "EXACT_IN") problems.push(`tradeType is ${q.tradeType}`);
  if (q.platform === "sdex") problems.push("platform is sdex; pera only takes Soroban routes from Soroswap");
  if (q.gaslessTrustline !== undefined) problems.push("gasless trustline quotes need a sponsor, and pera has none");
  if (q.amountIn !== req.amount) problems.push(`amountIn is ${q.amountIn}, not the requested ${req.amount}`);
  const out = BigInt(q.amountOut);
  const min = BigInt(q.otherAmountThreshold);
  if (out <= 0n || min <= 0n) problems.push("amountOut and otherAmountThreshold must be positive");
  if (min > out) problems.push("otherAmountThreshold is above amountOut");
  // The API must not widen the slippage pera asked for (1 stroop of rounding tolerated).
  const floor = computeDestMin(out, req.slippageBps);
  if (min + 1n < floor) problems.push(`otherAmountThreshold ${min} allows more than ${req.slippageBps} bps slippage (floor ${floor})`);
  for (const step of q.routePlan ?? []) {
    if (!SOROSWAP_PROTOCOLS.includes(step.swapInfo.protocol)) problems.push(`route step uses ${step.swapInfo.protocol}`);
  }
  // The sdex test is already a problem; repeating it narrows the platform type below.
  if (problems.length > 0 || q.platform === "sdex") {
    throw new PeraError("soroswap_bad_quote", "Soroswap returned a quote pera cannot use", { details: { problems } });
  }
  return {
    assetIn: q.assetIn,
    assetOut: q.assetOut,
    amountIn: q.amountIn,
    amountOut: q.amountOut,
    minOut: q.otherAmountThreshold,
    slippageBps: req.slippageBps,
    route: {
      platform: q.platform,
      paths: (q.routePlan ?? []).map((s) => ({ protocol: s.swapInfo.protocol, path: [...s.swapInfo.path], percent: s.percent })),
    },
    priceImpactPct: q.priceImpactPct ?? null,
    raw: deepFreeze(structuredClone(body as Record<string, unknown>)),
  };
}

function parse<S extends z.ZodType>(schema: S, body: unknown, path: string): z.output<S> {
  const r = schema.safeParse(body);
  if (!r.success) {
    const issues = r.error.issues.slice(0, 10).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new PeraError("soroswap_bad_response", `${path} returned an unexpected body`, { details: { path, issues } });
  }
  return r.data;
}

function errorFor(path: string, status: number, json: unknown, apiKey: string): PeraError {
  const e = SoroswapErrorSchema.safeParse(json);
  const b = e.success ? e.data : {};
  // Server text goes into errors and logs: cap it, and drop the key should a server ever echo it.
  const clean = (s: string) => s.split(apiKey).join("[redacted]").slice(0, 500);
  const message = clean(Array.isArray(b.message) ? b.message.join("; ") : (b.message ?? b.title ?? b.error ?? ""));
  const details: Record<string, unknown> = { path, status, message };
  if (b.code !== undefined) details.code = clean(b.code);
  if (b.detail !== undefined) details.detail = clean(b.detail);
  if (b.errorCode !== undefined) details.errorCode = b.errorCode;
  const say = (text: string) => (message ? `${text}: ${message}` : text);
  if (status === 428) {
    const a = SoroswapActionSchema.safeParse(json);
    const action = a.success ? (a.data.action ?? (typeof a.data.message === "string" ? a.data.message : "UNKNOWN")) : "UNKNOWN";
    const data = a.success ? a.data.actionData : undefined;
    return new SoroswapActionRequiredError({
      action,
      message: say("Soroswap needs a prerequisite transaction first"),
      xdr: data?.xdr ?? null,
      signer: data?.signer ?? null,
      assetCode: data?.assetCode ?? null,
      assetIssuer: data?.assetIssuer ?? null,
    });
  }
  // Quote errors may carry the specific text in title/detail rather than message.
  const text = [message, b.title ?? "", b.detail ?? ""].join(" ");
  if (status === 400 && /no path found/i.test(text)) return new PeraError("soroswap_no_route", say("Soroswap has no route"), { details });
  if (status === 400 && /simulation failed/i.test(text)) return new PeraError("soroswap_simulation_failed", say("Soroswap could not simulate the swap"), { details });
  if (status === 400) return new PeraError("soroswap_bad_request", say("Soroswap rejected the request"), { details });
  if (status === 401 || status === 403) return new PeraError("soroswap_unauthorized", say("Soroswap refused the API key"), { details });
  if (status === 409) return new PeraError("soroswap_quote_stale", say("the quote is stale; quote again"), { details });
  if (status >= 500) return new PeraError("soroswap_unavailable", say("Soroswap is unavailable"), { details: { ...details, retryable: status === 503 } });
  return new PeraError("soroswap_http_error", say(`Soroswap answered ${status}`), { details });
}

/** Failures where the swap tool takes the classic path instead (plan 5.4: Soroswap error, no route, timeout). */
const FALLBACK_CODES = new Set([
  "soroswap_no_route",
  "soroswap_timeout",
  "soroswap_network_error",
  "soroswap_rate_limited",
  "soroswap_unavailable",
  "soroswap_unauthorized",
  "soroswap_bad_request",
  "soroswap_simulation_failed",
  "soroswap_bad_response",
  "soroswap_bad_quote",
  "soroswap_http_error",
]);

/**
 * True when a quote/build failure should send the swap to the classic path (B). Not for a 428
 * (sign the prerequisite, then build again), a stale quote (quote again), pera's own input errors,
 * or an XDR that fails validateSoroswapXdr: that one is a deny, never a reason to try another route.
 */
export function isSoroswapFallbackError(e: unknown): boolean {
  return e instanceof PeraError && !(e instanceof SoroswapActionRequiredError) && FALLBACK_CODES.has(e.code);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}
