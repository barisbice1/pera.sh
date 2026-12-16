/**
 * Background work of the API process (plan 5.5, 5.6, 5.7).
 *
 * startup() runs before the server accepts a request: grants past their expiry end first, then
 * approvals left mid-flight by the previous process go back to pending. Its errors propagate, so
 * the process never serves with stale grant or approval state.
 *
 * start() then runs each job on its own timer. A job never overlaps itself (a tick while the previous
 * run is still going is skipped), and a failing run is logged, never thrown out of the timer. Missing
 * a tick is harmless: the policy checks expiry itself (now < expiresAt), so a late job never lets a
 * signature through.
 */
import { errorMessage, isPeraError } from "@pera/core";
import type { AppContext } from "../context";
import type { Services } from "../services/types";
import { notifyBridgeTransfers } from "./bridge";

export interface Jobs {
  /** Runs before the server accepts requests (plan 5.5, 5.6): grant expiry, approval reconciliation. */
  startup(): Promise<void>;
  /** Starts the timers (grant expiry 30 s, approval expiry, unknown-outcome lookups, bridge notifications 5 s). */
  start(): void;
  stop(): Promise<void>;
}

/** Interval of each job, in milliseconds. */
export const JOB_INTERVALS_MS = {
  /** Plan 5.6: active grants past expiresAt → ended(expired); stale drafts and recordings → abandoned. */
  "grants.expire": 30_000,
  /** Plan 5.5: cards past 30 min → expired; steps past their signing window → pending; cards submitting 2 min with no run on them → reconciled. */
  "approvals.expire": 15_000,
  /** Plan 5.2: submitted transactions with no outcome yet → looked up on chain. */
  "approvals.resolveUnknown": 30_000,
  /** Plan 5.7: transfers the relayer minted or failed → operation result and bridge.minted. */
  "bridge.notify": 5_000,
} as const;

export type JobName = keyof typeof JOB_INTERVALS_MS;

export interface JobsOptions {
  /** Timer functions (tests); default the global ones, with the timers unref'd. */
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

function defaultSetInterval(fn: () => void, ms: number): unknown {
  const handle = setInterval(fn, ms);
  // The HTTP server keeps the process alive; a stray job timer must not.
  (handle as { unref?: () => void }).unref?.();
  return handle;
}

const defaultClearInterval = (handle: unknown): void => clearInterval(handle as ReturnType<typeof setInterval>);

export function createJobs(ctx: AppContext, services: Services, opts: JobsOptions = {}): Jobs {
  const schedule = opts.setInterval ?? defaultSetInterval;
  const unschedule = opts.clearInterval ?? defaultClearInterval;

  // Methods are looked up per run, so a service replaced in tests is the one that runs.
  const tasks: Record<JobName, () => Promise<number>> = {
    "grants.expire": () => services.grants.expire(),
    "approvals.expire": () => services.approvals.expire(),
    "approvals.resolveUnknown": () => services.approvals.resolveUnknown(),
    "bridge.notify": () => notifyBridgeTransfers(ctx, services),
  };

  const running = new Map<JobName, Promise<void>>();
  let timers: unknown[] = [];
  let started = false;
  let stopped = false;

  function tick(name: JobName): void {
    if (stopped || running.has(name)) return;
    // The task starts on the next microtask, after `running` holds this run: even a task that throws
    // synchronously cannot finish before it is registered and leave the job marked as running forever.
    const run = Promise.resolve()
      .then(() => tasks[name]())
      .then(
        (changed) => {
          if (typeof changed === "number" && changed > 0) ctx.log.info({ job: name, changed }, "job changed state");
        },
        (e: unknown) => {
          ctx.log.error({ job: name, code: isPeraError(e) ? e.code : undefined, err: errorMessage(e) }, "job failed");
        },
      )
      .finally(() => {
        running.delete(name);
      });
    running.set(name, run);
  }

  return {
    async startup() {
      const ended = await services.grants.expire();
      await services.approvals.reconcile();
      ctx.log.info({ grantsEnded: ended }, "startup: grants expired, approvals reconciled");
    },

    start() {
      if (started || stopped) return;
      started = true;
      timers = (Object.keys(JOB_INTERVALS_MS) as JobName[]).map((name) => schedule(() => tick(name), JOB_INTERVALS_MS[name]));
    },

    async stop() {
      stopped = true;
      for (const handle of timers) unschedule(handle);
      timers = [];
      await Promise.allSettled([...running.values()]);
    },
  };
}
