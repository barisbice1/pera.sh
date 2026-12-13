import type { AppContext } from "../context";
import type { ToolRegistry } from "../tools/types";
import type { ApprovalsService, EventsService } from "./types";

/** Owner approvals (plan 5.5). Placeholder until implemented. */
export function createApprovalsService(_ctx: AppContext, _deps: { events: EventsService; tools: ToolRegistry }): ApprovalsService {
  throw new Error("approvals service: not implemented");
}
