import type { AppContext } from "../context";
import type { EventsService, GrantsService, SigningService } from "./types";

/** auto-mode signer (plan 5.3 step 8, 5.6). Placeholder until implemented. */
export function createSigningService(_ctx: AppContext, _deps: { grants: GrantsService; events: EventsService }): SigningService {
  throw new Error("signing service: not implemented");
}
