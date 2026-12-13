import { isPeraError } from "@pera/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { error401Body, quoteAggregatorBody, quoteRouterBody, tokensBody } from "../fixtures/load";
import { OWNER } from "../testing/xdr";
import type { FetchFn } from "./http";
import { createRequestQueue } from "./queue";
import { SoroswapActionRequiredError, type Quote, createSoroswapClient, isSoroswapFallbackError, sharedSoroswapQueue } from "./soroswap-client";

const KEY = "sk_test_0123456789abcdef";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const SUSDC = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";
const REQ = { assetIn: XLM, assetOut: SUSDC, amount: "10000000", slippageBps: 50 };

interface Reply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}
interface Call {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: unknown;
  at: number;
}

/** A fetch stand-in answering from a script; records when and what was asked. */
function scripted(replies: Array<Reply | (() => Promise<Response>)>) {
  const calls: Call[] = [];
  const fetch: FetchFn = async (url, init) => {
    calls.push({
      url,
      method: init.method,
      headers: { ...(init.headers as Record<string, string>) },
      body: typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      at: Date.now(),
    });
    const next = replies.shift();
    if (!next) throw new Error(`unexpected request ${url}`);
    if (typeof next === "function") return next();
    const text = next.body === undefined ? "" : typeof next.body === "string" ? next.body : JSON.stringify(next.body);
    return { status: next.status, headers: new Headers(next.headers), text: async () => text } as unknown as Response;
  };
  return { fetch, calls };
}

const ok = (body: unknown): Reply => ({ status: 200, body });
const clientWith = (replies: Parameters<typeof scripted>[0], opts: { maxRetries?: number; maxRetryWaitMs?: number } = {}) => {
  const s = scripted(replies);
  const client = createSoroswapClient({ apiKey: KEY, fetch: s.fetch, queue: createRequestQueue({ minIntervalMs: 1000 }), ...opts });
  return { client, calls: s.calls };
};

/** Settles a promise into its error (or fails), so fake-timer tests never leave a rejection unhandled. */
const errorOf = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e,
  );

const expectNoKey = (e: unknown) => {
  const text = isPeraError(e) ? `${e.message} ${JSON.stringify(e.details)}` : String(e);
  expect(text).not.toContain(KEY);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-13T12:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("rate limiting", () => {
  it("spaces requests at least 1 s apart, in order", async () => {
    const { client, calls } = clientWith([ok(quoteRouterBody()), ok(quoteRouterBody()), ok(quoteRouterBody())]);
    const all = Promise.all([client.quote(REQ), client.quote(REQ), client.quote(REQ)]);
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    await all;
    const t0 = calls[0]?.at ?? 0;
    expect(calls.map((c) => c.at - t0)).toEqual([0, 1000, 2000]);
  });

  it("waits Retry-After seconds after a 429, then retries", async () => {
    const { client, calls } = clientWith([{ status: 429, headers: { "Retry-After": "3" }, body: { message: "Too Many Requests" } }, ok(quoteRouterBody())]);
    const p = client.quote(REQ);
    await vi.advanceTimersByTimeAsync(2999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await expect(p).resolves.toMatchObject({ minOut: "1220231" });
  });

  it("falls back to the body's retryAfter, then to the 1 s interval", async () => {
    const { client, calls } = clientWith([{ status: 429, body: { retryAfter: 2 } }, { status: 429 }, ok(quoteRouterBody())]);
    const p = client.quote(REQ);
    await vi.advanceTimersByTimeAsync(5000);
    await p;
    const t0 = calls[0]?.at ?? 0;
    expect(calls.map((c) => c.at - t0)).toEqual([0, 2000, 3000]);
  });

  it("holds every queued request after a 429, not just the one that saw it", async () => {
    const { client, calls } = clientWith([{ status: 429, headers: { "Retry-After": "5" } }, ok(quoteRouterBody()), ok(quoteRouterBody())]);
    const both = Promise.all([client.quote(REQ), client.quote(REQ)]);
    await vi.advanceTimersByTimeAsync(10_000);
    await both;
    const t0 = calls[0]?.at ?? 0;
    expect(calls.map((c) => c.at - t0)).toEqual([0, 5000, 6000]);
  });

  it("gives up after the retries, or at once when Retry-After is too long", async () => {
    const limited: Reply = { status: 429, headers: { "Retry-After": "1" } };
    const a = clientWith([limited, limited, limited]);
    const e1 = errorOf(a.client.quote(REQ));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await e1).toMatchObject({ code: "soroswap_rate_limited", details: { attempts: 3, status: 429 } });
    expect(a.calls).toHaveLength(3);

    const b = clientWith([{ status: 429, headers: { "Retry-After": "3600" } }, ok(quoteRouterBody())]);
    const e2 = errorOf(b.client.quote(REQ));
    await vi.advanceTimersByTimeAsync(0);
    expect(await e2).toMatchObject({ code: "soroswap_rate_limited", details: { retryAfterMs: 3_600_000, attempts: 1 } });
    // Within the server's window, later calls fail fast without a request instead of hanging.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await errorOf(b.client.quote(REQ))).toMatchObject({ code: "soroswap_rate_limited", details: { waitMs: 3_540_000, attempts: 0 } });
    expect(b.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_540_000);
    await b.client.quote(REQ);
    expect(b.calls).toHaveLength(2);
  });

  it("fails fast when the backlog exceeds maxQueueWaitMs", async () => {
    const s = scripted([ok(quoteRouterBody()), ok(quoteRouterBody()), ok(quoteRouterBody())]);
    const client = createSoroswapClient({ apiKey: KEY, fetch: s.fetch, queue: createRequestQueue({ minIntervalMs: 1000 }), maxQueueWaitMs: 1500 });
    const first = [client.quote(REQ), client.quote(REQ)];
    expect(await errorOf(client.quote(REQ))).toMatchObject({ code: "soroswap_rate_limited", details: { waitMs: 2000 } });
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all(first);
    expect(s.calls).toHaveLength(2);
  });

  it("shares one process-wide queue between clients by default", async () => {
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    expect(sharedSoroswapQueue()).toBe(sharedSoroswapQueue());
    const s = scripted([ok(quoteRouterBody()), ok(quoteRouterBody())]);
    const one = createSoroswapClient({ apiKey: KEY, fetch: s.fetch });
    const two = createSoroswapClient({ apiKey: KEY, fetch: s.fetch });
    const both = Promise.all([one.quote(REQ), two.quote(REQ)]);
    await vi.advanceTimersByTimeAsync(1000);
    await both;
    expect((s.calls[1]?.at ?? 0) - (s.calls[0]?.at ?? 0)).toBe(1000);
  });
});

describe("timeouts and transport errors", () => {
  it("aborts after 10 s with soroswap_timeout", async () => {
    let aborted = false;
    const hang: FetchFn = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      });
    const client = createSoroswapClient({ apiKey: KEY, fetch: hang, queue: createRequestQueue({ minIntervalMs: 1000 }) });
    const e = errorOf(client.quote(REQ));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await e).toMatchObject({ code: "soroswap_timeout", details: { path: "/quote", timeoutMs: 10_000 } });
    expect(aborted).toBe(true);
  });

  it("times out a body that never finishes", async () => {
    const stalled = async () => ({ status: 200, headers: new Headers(), text: () => new Promise<string>(() => {}) }) as unknown as Response;
    const { client } = clientWith([stalled]);
    const e = errorOf(client.quote(REQ));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await e).toMatchObject({ code: "soroswap_timeout" });
  });

  it("maps a failed fetch to soroswap_network_error", async () => {
    const { client } = clientWith([() => Promise.reject(new TypeError("fetch failed"))]);
    const e = await errorOf(client.quote(REQ));
    expect(e).toMatchObject({ code: "soroswap_network_error", details: { path: "/quote" } });
    expectNoKey(e);
  });
});

describe("quote", () => {
  it("posts an EXACT_IN soroswap-only quote on testnet with the bearer key", async () => {
    const { client, calls } = clientWith([ok(quoteRouterBody())]);
    await client.quote({ ...REQ, amount: 10_000_000n });
    expect(calls[0]).toMatchObject({
      url: "https://api.soroswap.finance/quote?network=testnet",
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", Accept: "application/json" },
      body: { assetIn: XLM, assetOut: SUSDC, amount: "10000000", tradeType: "EXACT_IN", protocols: ["soroswap"], slippageBps: 50 },
    });
  });

  it("maps a router quote and keeps the raw body, frozen", async () => {
    const { client } = clientWith([ok(quoteRouterBody())]);
    const q = await client.quote(REQ);
    expect(q).toEqual({
      assetIn: XLM,
      assetOut: SUSDC,
      amountIn: "10000000",
      amountOut: "1226363",
      minOut: "1220231",
      slippageBps: 50,
      route: { platform: "router", paths: [{ protocol: "soroswap", path: [XLM, SUSDC], percent: "100" }] },
      priceImpactPct: "0.08",
      raw: quoteRouterBody(),
    });
    expect(Object.isFrozen(q.raw)).toBe(true);
    expect(Object.isFrozen(q.raw.rawTrade)).toBe(true);
  });

  it("accepts the numeric amounts the OpenAPI schema allows (aggregator quote)", async () => {
    const { client } = clientWith([ok(quoteAggregatorBody())]);
    expect(await client.quote(REQ)).toMatchObject({ amountOut: "1226363", minOut: "1220231", route: { platform: "aggregator" } });
  });

  it("rejects bad input before any request", async () => {
    const { client, calls } = clientWith([]);
    const bad: Array<[Partial<typeof REQ> | { amount: bigint }, string]> = [
      [{ assetIn: OWNER }, "swap_invalid_input"],
      [{ assetOut: "USDC" }, "swap_invalid_input"],
      [{ assetOut: XLM }, "swap_same_asset"],
      [{ amount: "0" }, "swap_invalid_amount"],
      [{ amount: "-1" }, "swap_invalid_amount"],
      [{ amount: "1.5" }, "swap_invalid_amount"],
      [{ amount: "9223372036854775808" }, "swap_invalid_amount"],
      [{ amount: -5n }, "swap_invalid_amount"],
      [{ slippageBps: -1 }, "swap_invalid_slippage"],
      [{ slippageBps: 10_001 }, "swap_invalid_slippage"],
      [{ slippageBps: 0.5 }, "swap_invalid_slippage"],
    ];
    for (const [patch, code] of bad) {
      await expect(client.quote({ ...REQ, ...patch }), JSON.stringify(patch, (_k, v: unknown) => (typeof v === "bigint" ? `${v}n` : v))).rejects.toMatchObject({ code });
    }
    expect(calls).toHaveLength(0);
  });

  it("rejects a body that does not match the schema", async () => {
    const { otherAmountThreshold: _, ...missing } = quoteRouterBody();
    for (const body of [missing, { ...quoteRouterBody(), amountOut: "12.5" }, { ...quoteRouterBody(), amountOut: -1 }, [], "nope"]) {
      const { client } = clientWith([ok(body)]);
      const e = errorOf(client.quote(REQ));
      await vi.advanceTimersByTimeAsync(0);
      expect(await e).toMatchObject({ code: "soroswap_bad_response" });
    }
  });

  it("rejects a quote that is not the one asked for or not usable", async () => {
    const base = quoteRouterBody();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ assetOut: XLM }, "assetOut"],
      [{ amountIn: "20000000" }, "amountIn"],
      [{ tradeType: "EXACT_OUT" }, "tradeType"],
      [{ platform: "sdex" }, "sdex"],
      [{ otherAmountThreshold: "1226364" }, "above amountOut"],
      [{ otherAmountThreshold: "1000000" }, "slippage"],
      [{ amountOut: "0", otherAmountThreshold: "0" }, "positive"],
      [{ routePlan: [{ swapInfo: { protocol: "aqua", path: [XLM, SUSDC] }, percent: "100" }] }, "aqua"],
      [{ gaslessTrustline: "create" }, "sponsor"],
    ];
    for (const [patch, needle] of cases) {
      const { client } = clientWith([ok({ ...base, ...patch })]);
      const e = await errorOf(client.quote(REQ));
      expect(e, needle).toMatchObject({ code: "soroswap_bad_quote" });
      expect(JSON.stringify((e as { details?: unknown }).details), needle).toContain(needle);
    }
  });

  it("maps API errors to codes without echoing the key", async () => {
    const cases: Array<[Reply, string]> = [
      [{ status: 400, body: { statusCode: 400, message: "No path found", error: "Bad Request" } }, "soroswap_no_route"],
      [{ status: 400, body: { statusCode: 400, message: ["amount must be a string"], error: "Bad Request" } }, "soroswap_bad_request"],
      [{ status: 401, body: error401Body() }, "soroswap_unauthorized"],
      [{ status: 403, body: { statusCode: 403, message: "Forbidden" } }, "soroswap_unauthorized"],
      [{ status: 409, body: { message: "Quote stale" } }, "soroswap_quote_stale"],
      [{ status: 503, body: { message: "Service Unavailable" } }, "soroswap_unavailable"],
      [{ status: 500, body: "<html>oops</html>" }, "soroswap_unavailable"],
      [{ status: 418, body: { message: `bad key ${KEY}` } }, "soroswap_http_error"],
      [{ status: 200, body: "not json" }, "soroswap_bad_response"],
    ];
    for (const [reply, code] of cases) {
      const { client } = clientWith([reply]);
      const e = await errorOf(client.quote(REQ));
      expect(e, code).toMatchObject({ code });
      expectNoKey(e);
    }
    const { client } = clientWith([{ status: 401, body: error401Body() }]);
    expect(await errorOf(client.quote(REQ))).toMatchObject({ details: { status: 401, code: "MISSING_CREDENTIAL" } });
  });

  it("finds the no-route and simulation cases in title or detail too", async () => {
    const a = clientWith([{ status: 400, body: { statusCode: 400, message: "Bad Request", title: "No path found", detail: "no route for 10000000" } }]);
    expect(await errorOf(a.client.quote(REQ))).toMatchObject({ code: "soroswap_no_route" });
    const b = clientWith([{ status: 400, body: { message: "Bad Request", title: "Simulation Failed", errorCode: 10 } }]);
    expect(await errorOf(b.client.quote(REQ))).toMatchObject({ code: "soroswap_simulation_failed", details: { errorCode: 10 } });
  });

  it("refuses an empty or malformed key at construction", () => {
    for (const apiKey of ["", "sk_with space", "sk_tab\t", "sk_ünï"]) {
      expect(() => createSoroswapClient({ apiKey }), JSON.stringify(apiKey)).toThrow(expect.objectContaining({ code: "swap_invalid_input" }));
    }
  });
});

describe("build", () => {
  const quoted = async (): Promise<Quote> => {
    const { client } = clientWith([ok(quoteRouterBody())]);
    return client.quote(REQ);
  };

  it("posts the quote unchanged with from, and never a to", async () => {
    const quote = await quoted();
    const { client, calls } = clientWith([{ status: 201, body: { xdr: "AAAAAgAAAAA=" } }]);
    expect(await client.build({ quote, from: OWNER })).toEqual({ xdr: "AAAAAgAAAAA=" });
    expect(calls[0]?.url).toBe("https://api.soroswap.finance/quote/build?network=testnet");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toEqual({ quote: quoteRouterBody(), from: OWNER });
    expect(Object.keys(calls[0]?.body as object)).not.toContain("to");
  });

  it("refuses a bad owner or a quote edited after the fact", async () => {
    const quote = await quoted();
    const { client, calls } = clientWith([]);
    await expect(client.build({ quote, from: XLM })).rejects.toMatchObject({ code: "swap_invalid_input" });
    await expect(client.build({ quote: { ...quote, minOut: "1" }, from: OWNER })).rejects.toMatchObject({ code: "soroswap_quote_mismatch" });
    expect(calls).toHaveLength(0);
  });

  it("rejects a build response without base64 XDR", async () => {
    const quote = await quoted();
    for (const body of [{}, { xdr: "" }, { xdr: "not base64!" }]) {
      const { client } = clientWith([ok(body)]);
      await expect(client.build({ quote, from: OWNER })).rejects.toMatchObject({ code: "soroswap_bad_response" });
    }
  });

  it("surfaces 428 CREATE_TRUSTLINE with its unsigned changeTrust XDR", async () => {
    const quote = await quoted();
    const body = {
      action: "CREATE_TRUSTLINE",
      message: "Trustline required",
      actionData: { xdr: "AAAAAgAAAAB=", signer: OWNER, assetCode: "USDC", assetIssuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" },
    };
    const { client } = clientWith([{ status: 428, body }]);
    const e = await errorOf(client.build({ quote, from: OWNER }));
    expect(e).toBeInstanceOf(SoroswapActionRequiredError);
    expect(e).toMatchObject({ code: "soroswap_trustline_required", action: "CREATE_TRUSTLINE", xdr: "AAAAAgAAAAB=", signer: OWNER, assetCode: "USDC" });
  });

  it("maps a stale quote and a failed simulation", async () => {
    const quote = await quoted();
    const a = clientWith([{ status: 409, body: { message: "Quote is stale" } }]);
    await expect(a.client.build({ quote, from: OWNER })).rejects.toMatchObject({ code: "soroswap_quote_stale" });
    const b = clientWith([{ status: 400, body: { message: "Simulation Failed", detail: "HostError: Error(Contract, #2)" } }]);
    await expect(b.client.build({ quote, from: OWNER })).rejects.toMatchObject({ code: "soroswap_simulation_failed", details: { detail: "HostError: Error(Contract, #2)" } });
  });
});

describe("isSoroswapFallbackError", () => {
  it("sends API failures, timeouts and rate limits to the classic path", async () => {
    const replies: Reply[] = [
      { status: 400, body: { message: "No path found" } },
      { status: 503, body: { message: "Routing unavailable" } },
      { status: 401, body: error401Body() },
      { status: 200, body: { ...quoteRouterBody(), platform: "sdex" } },
      { status: 429, headers: { "Retry-After": "3600" } },
    ];
    for (const reply of replies) {
      const { client } = clientWith([reply]);
      const e = errorOf(client.quote(REQ));
      await vi.advanceTimersByTimeAsync(0);
      expect(isSoroswapFallbackError(await e), String(reply.status)).toBe(true);
    }
    const hang: FetchFn = () => new Promise(() => {});
    const slow = createSoroswapClient({ apiKey: KEY, fetch: hang, queue: createRequestQueue({ minIntervalMs: 1000 }) });
    const timedOut = errorOf(slow.quote(REQ));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(isSoroswapFallbackError(await timedOut)).toBe(true);
  });

  it("keeps prerequisites, stale quotes, pera's own input errors and foreign values out", async () => {
    const quote = await clientWith([ok(quoteRouterBody())]).client.quote(REQ);
    const trust = clientWith([{ status: 428, body: { action: "CREATE_TRUSTLINE", actionData: { xdr: "AAAA" } } }]);
    expect(isSoroswapFallbackError(await errorOf(trust.client.build({ quote, from: OWNER })))).toBe(false);
    const stale = clientWith([{ status: 409, body: { message: "Quote stale" } }]);
    expect(isSoroswapFallbackError(await errorOf(stale.client.build({ quote, from: OWNER })))).toBe(false);
    expect(isSoroswapFallbackError(await errorOf(clientWith([]).client.quote({ ...REQ, amount: "0" })))).toBe(false);
    expect(isSoroswapFallbackError(new Error("No path found"))).toBe(false);
    expect(isSoroswapFallbackError(undefined)).toBe(false);
  });
});

describe("tokens and contract addresses", () => {
  it("reads the testnet token list", async () => {
    const { client, calls } = clientWith([ok(tokensBody())]);
    const tokens = await client.tokens();
    expect(calls[0]).toMatchObject({ url: "https://api.soroswap.finance/api/tokens?network=testnet", method: "GET" });
    expect(tokens).toHaveLength(13);
    expect(tokens.find((t) => t.code === "USDC")).toEqual({ code: "USDC", contract: SUSDC, name: "USDCoin", decimals: 7, issuer: null });
  });

  it("reads a contract address from /api/testnet/{name}", async () => {
    const s = scripted([ok({ address: "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD" }), ok({ address: "GABC" })]);
    const client = createSoroswapClient({ apiKey: KEY, fetch: s.fetch, baseUrl: "https://example.test/", queue: createRequestQueue({ minIntervalMs: 0 }) });
    expect(await client.contractAddress("router")).toBe("CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD");
    expect(s.calls[0]?.url).toBe("https://example.test/api/testnet/router?network=testnet");
    await expect(client.contractAddress("aggregator")).rejects.toMatchObject({ code: "soroswap_bad_response" });
  });
});
