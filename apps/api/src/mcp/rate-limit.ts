/**
 * Per-token limits on /mcp (plan 5.3 step 1, 5.8): at most 30 tools/call messages per rolling minute
 * and 5 requests in flight per pat_ token. A request over either limit is refused whole, before the
 * MCP server sees it, and consumes nothing. The state lives in this process's memory: every API
 * instance counts on its own, and a restart forgets the window.
 */
import type { Clock } from "../context";

export const MCP_CALLS_PER_WINDOW = 30;
export const MCP_WINDOW_MS = 60_000;
export const MCP_MAX_CONCURRENT = 5;

export interface McpRateLimitOptions {
  /** The API clock (ctx.clock); tests pass a ManualClock. */
  clock: Clock;
  /** tools/call messages one token may send in any window. Default 30. */
  callsPerWindow?: number;
  /** Length of the rolling window. Default 60 s. */
  windowMs?: number;
  /** Requests of one token in flight at once. Default 5. */
  maxConcurrent?: number;
}

export type McpAdmission =
  | { ok: true; release: () => void }
  | { ok: false; reason: "calls_per_window" | "concurrency"; retryAfterSeconds: number; message: string };

export interface McpRateLimiter {
  /**
   * Admits one POST carrying `toolCalls` tools/call messages for `tokenId`. On ok the calls are counted
   * in the window and the request holds a concurrency slot until release() (idempotent) is called.
   */
  admit(tokenId: string, toolCalls: number): McpAdmission;
  /** Calls counted in the current window and requests in flight, for one token. */
  usage(tokenId: string): { calls: number; inFlight: number };
}

export function createMcpRateLimiter(opts: McpRateLimitOptions): McpRateLimiter {
  const limit = opts.callsPerWindow ?? MCP_CALLS_PER_WINDOW;
  const windowMs = opts.windowMs ?? MCP_WINDOW_MS;
  const maxConcurrent = opts.maxConcurrent ?? MCP_MAX_CONCURRENT;
  const windowSeconds = Math.ceil(windowMs / 1000);
  /** Admission times of counted tools/call messages per token, oldest first. */
  const calls = new Map<string, number[]>();
  const inFlight = new Map<string, number>();

  /** Drops entries that left the window; forgets tokens with none left so the map cannot grow without bound. */
  function current(tokenId: string, now: number): number[] {
    const log = calls.get(tokenId);
    if (!log) return [];
    let expired = 0;
    while (expired < log.length && log[expired]! <= now - windowMs) expired++;
    if (expired > 0) log.splice(0, expired);
    if (log.length === 0) calls.delete(tokenId);
    return log;
  }

  function releaser(tokenId: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (inFlight.get(tokenId) ?? 1) - 1;
      if (left <= 0) inFlight.delete(tokenId);
      else inFlight.set(tokenId, left);
    };
  }

  return {
    admit(tokenId, toolCalls) {
      const now = opts.clock.now();
      const running = inFlight.get(tokenId) ?? 0;
      if (running >= maxConcurrent) {
        return {
          ok: false,
          reason: "concurrency",
          retryAfterSeconds: 1,
          message: `Too many requests at once: at most ${maxConcurrent} in flight per token. Wait for one to finish.`,
        };
      }
      const log = current(tokenId, now);
      if (toolCalls > limit) {
        return { ok: false, reason: "calls_per_window", retryAfterSeconds: windowSeconds, message: `One request may carry at most ${limit} tool calls.` };
      }
      if (toolCalls > 0 && log.length + toolCalls > limit) {
        // The call fits once enough of the oldest entries have left the window.
        const mustLeave = log.length + toolCalls - limit;
        const freeAt = log[mustLeave - 1]! + windowMs;
        const retryAfterSeconds = Math.max(1, Math.ceil((freeAt - now) / 1000));
        return {
          ok: false,
          reason: "calls_per_window",
          retryAfterSeconds,
          message: `Rate limit: at most ${limit} tool calls per ${windowSeconds} s per token. Retry in ${retryAfterSeconds} s.`,
        };
      }
      if (toolCalls > 0) {
        const entries = calls.get(tokenId) ?? [];
        for (let i = 0; i < toolCalls; i++) entries.push(now);
        calls.set(tokenId, entries);
      }
      inFlight.set(tokenId, running + 1);
      return { ok: true, release: releaser(tokenId) };
    },

    usage(tokenId) {
      return { calls: current(tokenId, opts.clock.now()).length, inFlight: inFlight.get(tokenId) ?? 0 };
    },
  };
}

/** tools/call messages in a JSON-RPC body: one request object, or each element of a batch. */
export function countToolCalls(body: unknown): number {
  const isCall = (m: unknown): boolean => typeof m === "object" && m !== null && (m as { method?: unknown }).method === "tools/call";
  if (Array.isArray(body)) return body.filter(isCall).length;
  return isCall(body) ? 1 : 0;
}
