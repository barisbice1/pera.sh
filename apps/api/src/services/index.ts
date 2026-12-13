import type { AppContext } from "../context";
import { TOOLS } from "../tools";
import type { ToolRegistry } from "../tools/types";
import { createApprovalsService } from "./approvals";
import { createEventsService } from "./events";
import { createGrantsService } from "./grants";
import { createOperationsService } from "./operations";
import { createSigningService } from "./signing";
import type { Services } from "./types";

/** Wires the services in dependency order. Tests pass `tools` to run the pipeline over fake tools. */
export function createServices(ctx: AppContext, opts: { tools?: ToolRegistry } = {}): Services {
  const tools = opts.tools ?? TOOLS;
  const events = createEventsService(ctx);
  const grants = createGrantsService(ctx, { events });
  const signing = createSigningService(ctx, { grants, events });
  const approvals = createApprovalsService(ctx, { events, tools });
  const operations = createOperationsService(ctx, { events, grants, signing, approvals, tools });
  return { events, grants, signing, approvals, operations };
}
