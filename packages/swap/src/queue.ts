/**
 * Start-time rate limiter. Soroswap's free plan allows 1 request/s per API key, and pera has one
 * key for the whole server, so every Soroswap request in the process goes through one queue
 * (plan 5.4, risk table 11). Waiters are released in FIFO order, at least `minIntervalMs` apart.
 */
export interface RequestQueue {
  /** Resolves when the caller may send its request. */
  acquire(): Promise<void>;
  /**
   * Holds every waiter, queued or future, until `atMs` (epoch ms). Used after a 429: the bucket is
   * empty for the whole key, not just for the request that saw it.
   */
  deferUntil(atMs: number): void;
  /** How long a request queued now would wait (ms), so callers can fail fast instead of hanging. */
  estimateWaitMs(): number;
}

export interface RequestQueueOptions {
  minIntervalMs: number;
  /** Epoch ms clock; tests use fake timers, which also fake Date.now. */
  now?: () => number;
}

export function createRequestQueue(opts: RequestQueueOptions): RequestQueue {
  const now = opts.now ?? Date.now;
  const waiters: Array<() => void> = [];
  let nextAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const pump = (): void => {
    timer = null;
    while (waiters.length > 0) {
      const t = now();
      if (t < nextAt) {
        timer = setTimeout(pump, nextAt - t);
        return;
      }
      nextAt = t + opts.minIntervalMs;
      waiters.shift()?.();
    }
  };

  return {
    acquire() {
      return new Promise<void>((resolve) => {
        waiters.push(resolve);
        if (timer === null) pump();
      });
    },
    deferUntil(atMs) {
      if (atMs <= nextAt) return;
      nextAt = atMs;
      // Re-arm so waiters already scheduled for an earlier slot wait for the new one.
      if (timer !== null) {
        clearTimeout(timer);
        pump();
      }
    },
    estimateWaitMs() {
      const t = now();
      return Math.max(nextAt, t) + waiters.length * opts.minIntervalMs - t;
    },
  };
}
