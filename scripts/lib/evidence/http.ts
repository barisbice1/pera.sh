/**
 * HTTP for the verifier: read-only GETs with a timeout and one retry on transient failures. fetch is
 * injected so tests serve hand-written responses and never reach the network; so is the bare TCP
 * connect the retired-host check makes.
 */
import net from "node:net";
import { pass, fail, type CheckResult } from "./checks";

export interface HttpOptions {
  fetch: typeof fetch;
  /**
   * Per request. Keep it above undici's 10 s connect timeout: a host that never takes the connection
   * then fails with UND_ERR_CONNECT_TIMEOUT, and only a connected, silent server reaches this one.
   */
  timeoutMs: number;
  /** Attempts for transient failures (network error, 429, 5xx). */
  attempts: number;
  retryDelayMs: number;
}

/** Opens a TCP connection and closes it at once; rejects with the socket's error, or ETIMEDOUT when nothing takes the connection in time. */
export type TcpConnect = (host: string, port: number, timeoutMs: number) => Promise<void>;

export const tcpConnect: TcpConnect = (host, port, timeoutMs) =>
  new Promise<void>((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => finish(Object.assign(new Error("connect timed out"), { code: "ETIMEDOUT" })), timeoutMs);
    function finish(err?: Error): void {
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve();
    }
    socket.once("connect", () => finish());
    socket.once("error", (e) => finish(e));
  });

export interface RetiredOptions extends HttpOptions {
  connect: TcpConnect;
}

const USER_AGENT = "pera-evidence-verify";

const sleep = (ms: number): Promise<void> => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/**
 * A stable label for a failed request: the error code undici or Node put on the cause chain
 * (ENOTFOUND, ECONNREFUSED, CERT_HAS_EXPIRED…), "timeout", or "network error". Never the message,
 * which may vary between runs or carry a URL.
 */
export function networkErrorCode(e: unknown): string {
  let cur: unknown = e;
  for (let depth = 0; depth < 5 && cur !== null && typeof cur === "object"; depth++) {
    const err = cur as { name?: unknown; code?: unknown; cause?: unknown };
    if (err.name === "TimeoutError" || err.name === "AbortError") return "timeout";
    if (typeof err.code === "string" && /^[A-Z0-9_]{2,40}$/.test(err.code)) return err.code;
    cur = err.cause;
  }
  return "network error";
}

export class HttpError extends Error {
  constructor(
    readonly label: string,
    readonly status: number | null,
  ) {
    super(label);
    this.name = "HttpError";
  }
}

const transient = (status: number): boolean => status === 429 || status >= 500;

async function send(url: string, init: RequestInit, o: HttpOptions): Promise<Response> {
  let last: unknown;
  for (let attempt = 1; attempt <= Math.max(1, o.attempts); attempt++) {
    if (attempt > 1) await sleep(o.retryDelayMs);
    try {
      const res = await o.fetch(url, { ...init, signal: AbortSignal.timeout(o.timeoutMs) });
      if (!transient(res.status) || attempt >= o.attempts) return res;
      void res.body?.cancel().catch(() => {});
      last = new HttpError(`HTTP ${res.status}`, res.status);
    } catch (e) {
      last = e;
    }
  }
  if (last instanceof HttpError) throw last;
  throw new HttpError(`no HTTP response (${networkErrorCode(last)})`, null);
}

export type JsonGet = { status: "ok"; body: unknown } | { status: "not_found" };

/** GET a JSON document. 404 is "not_found"; other non-2xx answers and unreadable bodies throw HttpError. */
export async function getJson(url: string, o: HttpOptions, opts: { maxBytes?: number } = {}): Promise<JsonGet> {
  const res = await send(url, { headers: { accept: "application/json", "user-agent": USER_AGENT } }, o);
  if (res.status === 404) {
    void res.body?.cancel().catch(() => {});
    return { status: "not_found" };
  }
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new HttpError(`HTTP ${res.status}`, res.status);
  }
  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    throw new HttpError(`no HTTP response (${networkErrorCode(e)})`, null);
  }
  if (opts.maxBytes !== undefined && Buffer.byteLength(text, "utf8") > opts.maxBytes) throw new HttpError(`response larger than ${opts.maxBytes} bytes`, res.status);
  try {
    return { status: "ok", body: JSON.parse(text) as unknown };
  } catch {
    throw new HttpError("response is not JSON", res.status);
  }
}

const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"]);

/**
 * YouTube answers 200 for any watch URL, even a deleted video, so a video link is checked through
 * its oEmbed endpoint, which answers 200 only for a public or unlisted video.
 */
export function youtubeOembedUrl(url: string): string | null {
  const u = new URL(url);
  if (!YOUTUBE_HOSTS.has(u.hostname)) return null;
  return `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(u.href)}`;
}

const NPM_HOSTS = new Set(["npmjs.com", "www.npmjs.com"]);

/**
 * npmjs.com answers 403 to anything but a browser, so a package page is checked through npm's public
 * registry, which answers 200 only for a version that is published.
 */
export function npmRegistryUrl(url: string): string | null {
  const u = new URL(url);
  if (!NPM_HOSTS.has(u.hostname)) return null;
  const m = /^\/package\/((?:@[^/]+\/)?[^/@]+)(?:\/v\/([^/]+))?\/?$/.exec(u.pathname);
  if (!m) return null;
  return `https://registry.npmjs.org/${m[1]!.replace("/", "%2F")}/${m[2] ?? "latest"}`;
}

/** Where a link is really asked, when its own page cannot tell whether the thing exists. */
function askedThrough(url: string): { url: string; via: string } {
  const oembed = youtubeOembedUrl(url);
  if (oembed) return { url: oembed, via: " (YouTube oEmbed)" };
  const registry = npmRegistryUrl(url);
  if (registry) return { url: registry, via: " (npm registry)" };
  return { url, via: "" };
}

/** The link answers 200 (redirects followed). Only the status is read; the body is never downloaded. */
export async function checkLink(url: string, o: HttpOptions): Promise<CheckResult> {
  const { url: target, via } = askedThrough(url);
  try {
    const res = await send(target, { redirect: "follow", headers: { accept: "*/*", "user-agent": USER_AGENT } }, o);
    void res.body?.cancel().catch(() => {});
    return res.status === 200 ? pass("link", `HTTP 200${via}`) : fail("link", `HTTP ${res.status}${via}`);
  } catch (e) {
    return fail("link", `${e instanceof HttpError ? e.label : "no HTTP response"}${via}`);
  }
}

/**
 * Failures that show no connection was made: no DNS record, a refused connection, or a connect
 * timeout. A request that timed out ("timeout") is not one: with timeoutMs above undici's connect
 * timeout it means a server took the connection and stayed silent.
 */
const GONE_CODES = new Set(["ENOTFOUND", "ECONNREFUSED", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"]);
/** Certificate and handshake failures: something took the connection and answered it. */
const TLS_CODE = /CERT|TLS|SSL|EPROTO|UNABLE_TO_VERIFY/;

export interface RetiredPorts {
  https: number;
  http: number;
}
const DEFAULT_PORTS: RetiredPorts = { https: 443, http: 80 };

type HttpProbe = { status: number } | { code: string };
type TcpProbe = "open" | { code: string };

async function probeHttp(url: string, o: HttpOptions): Promise<HttpProbe> {
  try {
    const res = await o.fetch(url, { redirect: "manual", headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(o.timeoutMs) });
    void res.body?.cancel().catch(() => {});
    return { status: res.status };
  } catch (e) {
    return { code: networkErrorCode(e) };
  }
}

async function probeTcp(host: string, port: number, o: RetiredOptions): Promise<TcpProbe> {
  try {
    await o.connect(host, port, o.timeoutMs);
    return "open";
  } catch (e) {
    return { code: networkErrorCode(e) };
  }
}

/**
 * A retired host passes only when, on every attempt, neither https://host/ nor http://host/ gets an
 * answer and nothing takes a TCP connection on port 443 or 80: no DNS record, a refused connection or
 * a connect timeout. Any status, a 404 or a redirect included, any TLS error (a proxy's default
 * certificate, say) and any accepted connection mean something still serves the name, so the DNS
 * records have to go too. Other failures (a reset, a DNS server error, a request that timed out after
 * connecting) prove nothing either way and fail. `ports` exist for tests on loopback.
 */
export async function checkRetired(host: string, o: RetiredOptions, ports: RetiredPorts = DEFAULT_PORTS): Promise<CheckResult> {
  const url = (scheme: keyof RetiredPorts): string => `${scheme}://${host}${ports[scheme] === DEFAULT_PORTS[scheme] ? "" : `:${ports[scheme]}`}/`;
  const codes: string[] = [];
  for (let attempt = 1; attempt <= Math.max(1, o.attempts); attempt++) {
    if (attempt > 1) await sleep(o.retryDelayMs);
    const [https, http, tcpHttps, tcpHttp] = await Promise.all([probeHttp(url("https"), o), probeHttp(url("http"), o), probeTcp(host, ports.https, o), probeTcp(host, ports.http, o)]);
    if ("status" in https) return fail("retired", `still answers: HTTP ${https.status}`);
    if ("status" in http) return fail("retired", `still answers: HTTP ${http.status} over plain http`);
    const tls = [https.code, http.code].find((c) => TLS_CODE.test(c));
    if (tls !== undefined) return fail("retired", `still answers: something took the connection (${tls})`);
    if (tcpHttps === "open") return fail("retired", `still answers: port ${ports.https} accepts connections`);
    if (tcpHttp === "open") return fail("retired", `still answers: port ${ports.http} accepts connections`);
    codes.push(https.code, http.code, tcpHttps.code, tcpHttp.code);
  }
  const unclear = codes.find((c) => !GONE_CODES.has(c));
  if (unclear !== undefined) return fail("retired", `cannot tell: ${unclear} does not show that nothing serves the name`);
  return pass("retired", `no HTTP response (${[...new Set(codes)].join(", ")})`);
}
