import type { AppContext } from "../context";
import type { EventsService, GrantsService } from "./types";

/** Auto grant lifecycle (plan 5.6). Placeholder until implemented. */
export function createGrantsService(_ctx: AppContext, _deps: { events: EventsService }): GrantsService {
  throw new Error("grants service: not implemented");
}
