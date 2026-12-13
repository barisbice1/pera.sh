import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { PeraError, childLogger, errorMessage, isPeraError } from "@pera/core";
import { Agent, fetch as undiciFetch } from "undici";
import { trackTruncation } from "./body";
import { classifyIp, isIpLiteral, type IpCheckOptions } from "./ip";

const log = childLogger("x402.fetch");

/** Resolves a host name to every address it has (getaddrinfo by default). Injected in tests. */
export type Resolver = (hostname: string) => Promise<ReadonlyArray<{ address: string; family?: number }>>;

/** What a test transport receives instead of a socket (see GuardedFetchOptions.transport). */
export interface TransportInit {
  method: string;
  headers: Headers;
  signal: AbortSignal;
  redirect: "manual";
}

export interface GuardedFetchOptions {
  /** Default deadline per request (headers and body); a request may pass its own `timeoutMs`. */
  timeoutMs: number;
  /** Bodies are capped here: a larger 402 body is an error, any other body is cut (see readBody). */
  maxBodyBytes: number;
  /**
   * Local and test only (ALLOW_HTTP_PAY): for exactly this `host[:port]` (URL.host of
   * DEMO_RESOURCE_URL) plain http, any port and loopback addresses are allowed. Every other
   * private range stays blocked, and every other host keeps the https/443 rule.
   */
  allowHttpHost?: string | null;
  /** DNS resolver; every resolved address is checked when the connection is opened. */
  lookup?: Resolver;
  /**
   * Tests only: replaces the network call with a recorded transport. URL rules, the resolved-address
   * check (done right before the call), redirect refusal and body caps still apply.
   */
  transport?: (url: URL, init: TransportInit) => Promise<Response>;
}

export interface GuardedFetchInit extends RequestInit {
  /** Overrides GuardedFetchOptions.timeoutMs for this request. */
  timeoutMs?: number;
  /** "auto" (default): 402 bodies above the cap are an error, other bodies are cut. */
  overflow?: "auto" | "error" | "truncate";
}

export type GuardedFetchFn = (input: string | URL | Request, init?: GuardedFetchInit) => Promise<Response>;

export interface GuardedFetch extends GuardedFetchFn {
  /** Closes the connection pools. */
  close(): Promise<void>;
}

const guardedFetches = new WeakSet<object>();

/** True only for functions made by createGuardedFetch: pay never runs over an unguarded fetch. */
export const isGuardedFetch = (f: unknown): f is GuardedFetchFn => typeof f === "function" && guardedFetches.has(f);

const blocked = (stage: "url" | "connect" | "response", reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new PeraError("pay_url_blocked", message, { details: { stage, reason, ...extra } });

function normalizeAllowHost(h: string | null | undefined): string | null {
  if (h === undefined || h === null || h === "") return null;
  let u: URL;
  try {
    u = new URL(`http://${h}`);
  } catch {
    throw new PeraError("invalid_config", "allowHttpHost must be host[:port]");
  }
  if (u.username || u.password || u.pathname !== "/" || u.search || u.hash) {
    throw new PeraError("invalid_config", "allowHttpHost must be host[:port]");
  }
  return u.host;
}

function checkUrl(input: string | URL, allowHost: string | null): { url: URL; relaxed: boolean } {
  let url: URL;
  try {
    url = new URL(input instanceof URL ? input.href : input);
  } catch {
    throw blocked("url", "invalid_url", "The URL is not valid.");
  }
  if (url.username || url.password) throw blocked("url", "credentials", "URLs with credentials are not fetched.");
  const relaxed = allowHost !== null && url.host === allowHost;
  if (url.protocol !== "https:" && !(relaxed && url.protocol === "http:")) {
    throw blocked("url", "scheme", `Only https URLs are fetched (got ${url.protocol}).`);
  }
  // URL drops an explicit :443 on https, so any port left here is not 443.
  if (!relaxed && url.port !== "") throw blocked("url", "port", "Only port 443 is allowed.");
  const hostname = url.hostname;
  if (isIpLiteral(hostname)) {
    // Node connects to IP literals without a lookup, so they are checked here.
    const v = classifyIp(hostname, { allowLoopback: relaxed });
    if (v.blocked) throw blocked("url", "address", `${hostname} is not a public address.`, { address: hostname, why: v.reason });
  } else if (!relaxed) {
    const h = hostname.replace(/\.$/, "");
    if (h === "localhost" || h.endsWith(".localhost")) throw blocked("url", "localhost", "localhost is not fetched.");
    if (!h.includes(".")) throw blocked("url", "single_label_host", "Single-label host names are not fetched.");
  }
  return { url, relaxed };
}

/**
 * Static checks, no outbound request: https on 443, no credentials, no private IP literal, no
 * localhost or single-label name. Used in the request phase (deny before anything is sent).
 */
export function checkPayUrl(input: string | URL, opts: { allowHttpHost?: string | null } = {}): URL {
  return checkUrl(input, normalizeAllowHost(opts.allowHttpHost)).url;
}

const familyOf = (f: LookupOptions["family"]): 0 | 4 | 6 => (f === 4 || f === "IPv4" ? 4 : f === 6 || f === "IPv6" ? 6 : 0);

function screen(hostname: string, addrs: ReadonlyArray<{ address: string; family?: number }>, opts: IpCheckOptions): LookupAddress[] {
  if (addrs.length === 0) {
    throw Object.assign(new Error(`${hostname} has no address`), { code: "ENOTFOUND", hostname });
  }
  const out: LookupAddress[] = [];
  for (const a of addrs) {
    const v = classifyIp(a.address, opts);
    // One non-public address blocks the host: a mixed answer is how rebinding attacks look.
    if (v.blocked) {
      throw blocked("connect", "address", `${hostname} resolves to a non-public address.`, { host: hostname, address: a.address, why: v.reason });
    }
    out.push({ address: a.address, family: a.family === 4 || a.family === 6 ? a.family : isIP(a.address) });
  }
  return out;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * net.connect lookup hook: every address is checked when the socket is about to connect, so the
 * address that was checked is the address that is used (no check-then-resolve gap).
 */
export function createGuardedLookup(resolver: Resolver, opts: IpCheckOptions) {
  return (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    resolver(hostname).then(
      (addrs) => {
        let usable: LookupAddress[];
        try {
          const fam = familyOf(options.family);
          usable = screen(hostname, addrs, opts).filter((a) => fam === 0 || a.family === fam);
          if (usable.length === 0) throw Object.assign(new Error(`${hostname} has no IPv${fam} address`), { code: "ENOTFOUND", hostname });
        } catch (e) {
          callback(e as NodeJS.ErrnoException, []);
          return;
        }
        const first = usable[0]!;
        if (options.all) callback(null, usable);
        else callback(null, first.address, first.family);
      },
      (e: unknown) => callback(e as NodeJS.ErrnoException, []),
    );
  };
}

const defaultResolver: Resolver = (hostname) => dnsLookup(hostname, { all: true });

function findBlocked(e: unknown): PeraError | null {
  let cur: unknown = e;
  for (let i = 0; i < 6 && cur !== undefined && cur !== null; i += 1) {
    if (isPeraError(cur) && cur.code === "pay_url_blocked") return cur;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

interface NormalizedRequest {
  url: string;
  method: string;
  headers: Headers;
  signal: AbortSignal | null;
}

const isRequestLike = (x: unknown): x is Request =>
  typeof x === "object" && x !== null && !(x instanceof URL) && typeof (x as Request).url === "string" && typeof (x as Request).headers === "object";

// undici's fetch does not accept the global Request class (it stringifies it), so requests built by
// @x402/fetch are taken apart here.
function normalize(input: string | URL | Request, init: GuardedFetchInit): NormalizedRequest {
  if (isRequestLike(input)) {
    const headers = new Headers(input.headers);
    if (init.headers) new Headers(init.headers).forEach((v, k) => headers.set(k, v));
    return { url: input.url, method: (init.method ?? input.method).toUpperCase(), headers, signal: init.signal ?? input.signal ?? null };
  }
  return {
    url: input instanceof URL ? input.href : input,
    method: (init.method ?? "GET").toUpperCase(),
    headers: new Headers(init.headers),
    signal: init.signal ?? null,
  };
}

function capBody(res: Response, maxBytes: number, overflow: "error" | "truncate"): Response {
  const init = { status: res.status, headers: res.headers };
  if (!res.body || res.status === 204 || res.status === 205) {
    void res.body?.cancel().catch(() => {});
    return new Response(null, init);
  }
  const source = res.body.getReader();
  const state = { truncated: false };
  let total = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await source.read();
      } catch (e) {
        controller.error(e);
        return;
      }
      if (chunk.done) {
        controller.close();
        return;
      }
      const v = chunk.value;
      if (total + v.byteLength <= maxBytes) {
        total += v.byteLength;
        controller.enqueue(v);
        return;
      }
      if (overflow === "error") {
        controller.error(new PeraError("pay_body_too_large", `response body is larger than ${maxBytes} bytes`, { details: { maxBytes } }));
      } else {
        const rest = maxBytes - total;
        if (rest > 0) controller.enqueue(v.subarray(0, rest));
        total = maxBytes;
        state.truncated = true;
        controller.close();
      }
      void source.cancel().catch(() => {});
    },
    cancel(reason) {
      return source.cancel(reason);
    },
  });
  const out = new Response(stream, init);
  trackTruncation(out, state);
  return out;
}

/**
 * The one fetch pay uses (plan 5.4): https on port 443 only, every address checked at connect time,
 * redirects refused, bodies capped. Errors are PeraErrors: pay_url_blocked (details.stage "url" or
 * "connect": nothing was sent; "response": a 3xx came back), pay_timeout, pay_fetch_failed,
 * pay_method_not_allowed; reading a capped 402 body can fail with pay_body_too_large.
 */
export function createGuardedFetch(opts: GuardedFetchOptions): GuardedFetch {
  if (!(Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0)) throw new PeraError("invalid_config", "timeoutMs must be positive");
  if (!(Number.isInteger(opts.maxBodyBytes) && opts.maxBodyBytes > 0)) throw new PeraError("invalid_config", "maxBodyBytes must be a positive integer");
  const allowHost = normalizeAllowHost(opts.allowHttpHost);
  const resolver = opts.lookup ?? defaultResolver;
  const transport = opts.transport;
  const strict = transport ? null : new Agent({ connect: { lookup: createGuardedLookup(resolver, { allowLoopback: false }) } });
  const relaxed = transport || allowHost === null ? null : new Agent({ connect: { lookup: createGuardedLookup(resolver, { allowLoopback: true }) } });

  const guarded = async (input: string | URL | Request, init: GuardedFetchInit = {}): Promise<Response> => {
    const req = normalize(input, init);
    let checked: { url: URL; relaxed: boolean };
    try {
      checked = checkUrl(req.url, allowHost);
    } catch (e) {
      log.warn({ reason: isPeraError(e) ? e.details?.reason : undefined }, "pay url blocked");
      throw e;
    }
    const { url } = checked;
    if (req.method !== "GET" && req.method !== "HEAD") {
      throw new PeraError("pay_method_not_allowed", `Only GET is used for pay (got ${req.method}).`);
    }
    const timeoutMs = init.timeoutMs ?? opts.timeoutMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = req.signal ? AbortSignal.any([timeout, req.signal]) : timeout;

    let res: Response;
    try {
      if (transport) {
        if (!isIpLiteral(url.hostname)) screen(url.hostname, await resolver(url.hostname), { allowLoopback: checked.relaxed });
        res = await transport(url, { method: req.method, headers: req.headers, signal, redirect: "manual" });
      } else {
        const dispatcher = checked.relaxed ? relaxed! : strict!;
        const r = await undiciFetch(url, { method: req.method, headers: Array.from(req.headers), redirect: "manual", signal, dispatcher });
        res = r as unknown as Response;
      }
    } catch (e) {
      const b = findBlocked(e);
      if (b) {
        log.warn({ host: url.host, reason: b.details?.reason, why: b.details?.why }, "pay address blocked");
        throw b;
      }
      if (timeout.aborted) {
        throw new PeraError("pay_timeout", `No response from ${url.host} within ${timeoutMs} ms.`, { cause: e, details: { stage: "headers", timeoutMs } });
      }
      if (req.signal?.aborted) throw new PeraError("pay_aborted", "The request was aborted.", { cause: e });
      const cause = (e as { cause?: unknown }).cause ?? e;
      throw new PeraError("pay_fetch_failed", `Request to ${url.host} failed: ${errorMessage(cause)}`, { cause: e });
    }

    if (res.status >= 300 && res.status < 400) {
      void res.body?.cancel().catch(() => {});
      log.warn({ host: url.host, status: res.status }, "pay redirect refused");
      throw blocked("response", "redirect", `Redirects are not followed (HTTP ${res.status}).`, { status: res.status });
    }
    if (res.status < 200 || res.status > 599) {
      void res.body?.cancel().catch(() => {});
      throw new PeraError("pay_fetch_failed", `Unexpected HTTP status ${res.status}.`);
    }
    const overflow = init.overflow === "error" || init.overflow === "truncate" ? init.overflow : res.status === 402 ? "error" : "truncate";
    return capBody(res, opts.maxBodyBytes, overflow);
  };

  const fn: GuardedFetch = Object.assign(guarded, {
    close: async () => {
      await Promise.all([strict?.close(), relaxed?.close()]);
    },
  });
  guardedFetches.add(fn);
  return fn;
}
