import type { AppContext } from "../context";
import type { Authenticators } from "./types";

/**
 * Dashboard (Privy identity token) and agent (pat_) authentication, plan 5.1 / 5.8. Placeholder
 * until implemented.
 */
export function createAuthenticators(_ctx: AppContext): Authenticators {
  throw new Error("authenticators: not implemented");
}
