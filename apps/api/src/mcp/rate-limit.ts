/**
 * Per-token limits on /mcp (plan 5.3 step 1, 5.8): at most 30 tools/call messages per rolling minute
 * and 5 tool calls in flight per pat_ token. A JSON-RPC batch holds one concurrency slot per tools/call
 * it carries (a request without one, such as tools/list, holds one), because the SDK runs a batch's
 * calls side by side. A request over either limit is refused whole, before the MCP server sees it, and
 * consumes nothing; one carrying more tool calls than could ever run at once is refused for good
 * (batch_too_large). The state lives in this process's memory: every API instance counts on its own,
 * and a restart forgets the window.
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
  /** Tool calls of one token in flight at once. Default 5. */
  maxConcurrent?: number;
}

export type McpAdmission =
  | { ok: true; release: () => void }
  | { ok: false; reason: "calls_per_window" | "concurrency"; retryAfterSeconds: number; message: string }
  /** More tool calls in one request than the limits ever admit: retrying the same request cannot help. */
  | { ok: false; reason: "batch_too_large"; maxToolCalls: number; message: string };

export interface McpRateLimiter {
  /**
   * Admits one POST carrying `toolCalls` tools/call messages for `tokenId`. On ok the calls are counted
   * in the window and the request holds max(1, toolCalls) concurrency slots until release() (idempotent).
   */
  admit(tokenId: string, toolCalls: number): McpAdmission;
  /** Calls counted in the current window and concurrency slots held, for one token. */
  usage(tokenId: string): { calls: number; inFlight: number };
}

export function createMcpRateLimiter(opts: McpRateLimitOptions): McpRateLimiter {
  const limit = opts.callsPerWindow ?? MCP_CALLS_PER_WINDOW;
  const windowMs = opts.windowMs ?? MCP_WINDOW_MS;
  const maxConcurrent = opts.maxConcurrent ?? MCP_MAX_CONCURRENT;
  /** The most tool calls one request may carry: more could never fit in the window or the slots. */
  const maxPerRequest = Math.min(limit, maxConcurrent);
  const windowSeconds = Math.ceil(windowMs / 1000);
  /** Admission times of counted tools/call messages per token, oldest first. */
  const calls = new Map<string, number[]>();
  /** Concurrency slots held per token. */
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

  function releaser(tokenId: string, slots: number): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (inFlight.get(tokenId) ?? slots) - slots;
      if (left <= 0) inFlight.delete(tokenId);
      else inFlight.set(tokenId, left);
    };
  }

  return {
    admit(tokenId, toolCalls) {
      if (toolCalls > maxPerRequest) {
        return {
          ok: false,
          reason: "batch_too_large",
          maxToolCalls: maxPerRequest,
          message: `One request may carry at most ${maxPerRequest} tool calls: send the others in separate requests.`,
        };
      }
      const now = opts.clock.now();
      const slots = Math.max(1, toolCalls);
      const running = inFlight.get(tokenId) ?? 0;
      if (running + slots > maxConcurrent) {
        return {
          ok: false,
          reason: "concurrency",
          retryAfterSeconds: 1,
          message: `Too many requests at once: at most ${maxConcurrent} tool calls in flight per token. Wait for one to finish.`,
        };
      }
      const log = current(tokenId, now);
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
      inFlight.set(tokenId, running + slots);
      return { ok: true, release: releaser(tokenId, slots) };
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
