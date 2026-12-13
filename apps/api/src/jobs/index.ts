import type { AppContext } from "../context";
import type { Services } from "../services/types";

export interface Jobs {
  /** Runs before the server accepts requests (plan 5.5, 5.6): grant expiry, approval reconciliation. */
  startup(): Promise<void>;
  /** Starts the timers (grant expiry 30 s, approval expiry, unknown-outcome lookups, bridge notifications 5 s). */
  start(): void;
  stop(): Promise<void>;
}

/** Placeholder until implemented. */
export function createJobs(_ctx: AppContext, _services: Services): Jobs {
  throw new Error("jobs: not implemented");
}
