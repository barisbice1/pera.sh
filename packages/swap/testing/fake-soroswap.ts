// Test-only stand-in for the Soroswap API: answers from the recorded fixtures by route, so offline
// suites can drive createSoroswapClient({ fetch }) without a key or a network.
import { aggregatorSwap, contractsBody, quoteAggregatorBody, quoteRouterBody, routerSwap, tokensBody } from "../fixtures/load";
import type { FetchFn } from "../src/http";

export interface FakeReply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface FakeSoroswapCall {
  method: string;
  /** Path without the query string. */
  path: string;
  /** The `network` query parameter as sent. */
  network: string | null;
  authorization: string | null;
  body: unknown;
}

export interface FakeSoroswapOptions {
  /** POST /quote answer: a reply, or a function of the request body. Default: the router quote fixture. */
  quote?: FakeReply | ((body: unknown) => FakeReply);
  /** POST /quote/build answer. Default: the simulated tx matching the quote's platform. */
  build?: FakeReply | ((body: unknown) => FakeReply);
}

const asReply = (r: FakeReply | ((body: unknown) => FakeReply), body: unknown): FakeReply => (typeof r === "function" ? r(body) : r);

/** Default build: the recorded router or aggregator tx, chosen by the platform of the quote sent back. */
function defaultBuild(body: unknown): FakeReply {
  const platform = (body as { quote?: { platform?: unknown } } | null)?.quote?.platform;
  return { status: 201, body: { xdr: platform === "aggregator" ? aggregatorSwap().xdr : routerSwap().xdr } };
}

export function fakeSoroswapFetch(opts: FakeSoroswapOptions = {}): { fetch: FetchFn; calls: FakeSoroswapCall[] } {
  const calls: FakeSoroswapCall[] = [];
  const contracts = contractsBody();
  const fetch: FetchFn = async (url, init) => {
    const u = new URL(url);
    const headers = new Headers(init.headers);
    const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const method = init.method ?? "GET";
    calls.push({ method, path: u.pathname, network: u.searchParams.get("network"), authorization: headers.get("authorization"), body });
    let reply: FakeReply;
    const name = /^\/api\/testnet\/(router|aggregator|factory)$/.exec(u.pathname)?.[1] as keyof typeof contracts | undefined;
    if (method === "POST" && u.pathname === "/quote") reply = asReply(opts.quote ?? { status: 201, body: quoteRouterBody() }, body);
    else if (method === "POST" && u.pathname === "/quote/build") reply = asReply(opts.build ?? defaultBuild, body);
    else if (method === "GET" && u.pathname === "/api/tokens") reply = { status: 200, body: tokensBody() };
    else if (method === "GET" && name) reply = { status: 200, body: contracts[name] };
    else reply = { status: 404, body: { statusCode: 404, message: `Cannot ${method} ${u.pathname}`, error: "Not Found" } };
    const text = reply.body === undefined ? "" : typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    return new Response(text, { status: reply.status, headers: reply.headers });
  };
  return { fetch, calls };
}

/** The aggregator-platform quote fixture, for fakes that should route through the aggregator. */
export const aggregatorQuoteReply = (): FakeReply => ({ status: 201, body: quoteAggregatorBody() });
