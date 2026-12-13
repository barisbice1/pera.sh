// Adapted from pera-wallet@09cf7f73:packages/core/src/lock.ts
// Changed: entries are removed once their queue drains (the original kept one promise per key forever).

const tails = new Map<string, Promise<void>>();

/**
 * Per-key async mutex inside one process. Serialises work that shares a Stellar source account
 * (sequence read → sign → submit) so concurrent calls cannot hit tx_bad_seq. The API runs as a
 * single instance (plan 5.3); cross-process exclusion uses Postgres advisory locks instead.
 */
export async function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => mine);
  tails.set(key, tail);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}

/** Account-scoped alias kept for readability at call sites. */
export const withAccountLock = withKeyLock;

/** Number of keys with queued or running work (tests and diagnostics). */
export const lockedKeyCount = (): number => tails.size;
