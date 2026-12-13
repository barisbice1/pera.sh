import type { AppContext } from "../context";
import type { ToolRegistry } from "../tools/types";
import type { ApprovalsService, EventsService, GrantsService, OperationsService, SigningService } from "./types";

/** The tool pipeline (plan 5.3). Placeholder until implemented. */
export function createOperationsService(
  _ctx: AppContext,
  _deps: { events: EventsService; grants: GrantsService; signing: SigningService; approvals: ApprovalsService; tools: ToolRegistry },
): OperationsService {
  throw new Error("operations service: not implemented");
}
