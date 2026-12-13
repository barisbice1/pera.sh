import { PeraError, errorMessage } from "@pera/core";

/** The subset of fetch this package uses; injectable so tests stay offline. */
export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface HttpResult {
  status: number;
  headers: Headers;
  text: string;
}

const pathOf = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return "(invalid url)";
  }
};

/**
 * One HTTP exchange under a hard deadline. The deadline covers the body too, so a server that
 * stalls mid-response cannot hold a tool call open; the request is aborted when it fires.
 * Failures become `<service>_timeout` or `<service>_network_error`. Only the path is reported:
 * credentials live in headers and are never part of an error.
 */
export async function fetchText(
  fetchFn: FetchFn,
  url: string,
  init: RequestInit,
  opts: { timeoutMs: number; service: string },
): Promise<HttpResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new PeraError(`${opts.service}_timeout`, `${opts.service} did not answer within ${opts.timeoutMs} ms`, {
          details: { path: pathOf(url), timeoutMs: opts.timeoutMs },
        }),
      );
    }, opts.timeoutMs);
  });
  const exchange = (async (): Promise<HttpResult> => {
    let res: Response;
    try {
      res = await fetchFn(url, { ...init, signal: controller.signal });
    } catch (e) {
      throw new PeraError(`${opts.service}_network_error`, `${opts.service} request failed: ${errorMessage(e)}`, {
        cause: e,
        details: { path: pathOf(url) },
      });
    }
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      throw new PeraError(`${opts.service}_network_error`, `${opts.service} response body failed: ${errorMessage(e)}`, {
        cause: e,
        details: { path: pathOf(url), status: res.status },
      });
    }
    return { status: res.status, headers: res.headers, text };
  })();
  try {
    return await Promise.race([exchange, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** JSON body or undefined (empty or not JSON). */
export function parseJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Retry-After as milliseconds: delta-seconds or an HTTP date (RFC 9110 §10.2.3), falling back to a
 * numeric `retryAfter` (seconds) in the JSON body, which Soroswap also sends. null when absent.
 */
export function retryAfterMs(header: string | null, body: unknown, nowMs: number): number | null {
  const h = header?.trim();
  if (h) {
    if (/^\d+$/.test(h)) return Number(h) * 1000;
    const at = Date.parse(h);
    if (!Number.isNaN(at)) return Math.max(0, at - nowMs);
  }
  if (body && typeof body === "object" && "retryAfter" in body) {
    const s = (body as { retryAfter: unknown }).retryAfter;
    if (typeof s === "number" && Number.isFinite(s) && s >= 0) return Math.ceil(s * 1000);
    if (typeof s === "string" && /^\d+$/.test(s)) return Number(s) * 1000;
  }
  return null;
}
