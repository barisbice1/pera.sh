/**
 * Records every HTTP exchange of the Soroswap spike for its evidence file: method, URL, request body,
 * status and response body. Headers are never recorded (the API key travels only in Authorization),
 * and any copy of a secret in a body is replaced before it is stored.
 */
import type { FetchFn } from "@pera/swap";

export interface Exchange {
  at: string;
  service: string;
  method: string;
  url: string;
  request: unknown;
  /** null when no response arrived. */
  status: number | null;
  response: unknown;
  ms: number;
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/**
 * The parts of a URL that may carry a key, for scrub(): the userinfo and the path, query and fragment
 * as they appear in the URL, then each of them alone. A part alone counts only from 8 characters:
 * scrub() replaces every copy, in keys too, and "/v1" is no key.
 */
export function urlSecrets(u: URL): string[] {
  const userinfo = u.username || u.password ? `${u.username}${u.password ? `:${u.password}` : ""}@` : "";
  const path = u.pathname === "/" ? "" : u.pathname;
  const alone = [u.username, u.password, path, u.search, u.hash].filter((s) => s.length >= 8);
  return [...new Set([userinfo, `${path}${u.search}${u.hash}`, ...alone].filter((s) => s.length > 0))];
}

/** Every string in `value` with each secret replaced. */
export function scrub<T>(value: T, secrets: readonly string[]): T {
  const live = secrets.filter((s) => s.length > 0);
  if (live.length === 0) return value;
  const clean = (v: unknown): unknown => {
    if (typeof v === "string") return live.reduce((s, secret) => s.split(secret).join("[redacted]"), v);
    if (Array.isArray(v)) return v.map(clean);
    if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [clean(k) as string, clean(x)]));
    return v;
  };
  return clean(value) as T;
}

export function recordingFetch(inner: FetchFn, opts: { secrets: readonly string[]; service: (url: URL) => string; now?: () => Date }): { fetch: FetchFn; exchanges: Exchange[] } {
  const exchanges: Exchange[] = [];
  const now = opts.now ?? (() => new Date());
  const fetch: FetchFn = async (url, init) => {
    const started = now();
    const u = new URL(url);
    const entry: Exchange = {
      at: started.toISOString(),
      service: opts.service(u),
      method: init.method ?? "GET",
      url: scrub(u.href, opts.secrets),
      request: typeof init.body === "string" ? scrub(parse(init.body), opts.secrets) : null,
      status: null,
      response: null,
      ms: 0,
    };
    exchanges.push(entry);
    try {
      const res = await inner(url, init);
      const text = await res.text();
      entry.status = res.status;
      entry.response = scrub(parse(text), opts.secrets);
      return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers });
    } catch (err) {
      entry.response = { error: scrub(err instanceof Error ? err.message : String(err), opts.secrets) };
      throw err;
    } finally {
      entry.ms = now().getTime() - started.getTime();
    }
  };
  return { fetch, exchanges };
}
