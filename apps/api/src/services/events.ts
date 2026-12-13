import type { AppContext } from "../context";
import type { EventsService } from "./types";

/** Events table + per-user SSE fan-out + one-use stream tickets. Placeholder until implemented. */
export function createEventsService(_ctx: AppContext): EventsService {
  throw new Error("events service: not implemented");
}
