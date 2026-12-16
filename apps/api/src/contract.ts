/**
 * The API's contract for tools that run beside it (the OpenAPI generator, the dev mock, the
 * cannot-do suite): the dashboard route table, error statuses, event and MCP constants, response
 * schemas and view types. Imported as "@pera/api/contract"; nothing here starts a server or reads env.
 */
export { DASHBOARD_ROUTES, type RouteSpec } from "./http/schemas";
export {
  ApprovalCardSchema,
  ApprovalListSchema,
  ApprovalViewSchema,
  CardItemSchema,
  DecodedEffectsSchema,
  JsonValueSchema,
  PrepareResultSchema,
  RequestFactsSchema,
  SignaturesResultSchema,
  SigningRequestSchema,
} from "./http/approval-schemas";
export { ERROR_STATUS, errorBody, statusFor } from "./http/errors";
export { EVENT_TYPES, type ApprovalView, type EventType, type GrantView, type PrepareResult, type Services } from "./services/types";
export type { CreatedAgentToken } from "./routes/agent-tokens";
export type { BridgeDestinationChallenge } from "./routes/bridge-destination";
export type { UnsignedOwnerTx } from "./routes/owner-tx";
export type { PolicyView } from "./routes/route-helpers";
export { encodeEventCursor, HEARTBEAT_MS, MAX_EVENTS_PAGE, MAX_REPLAY } from "./routes/events";
export { TICKET_TTL_MS } from "./services/events";
export { APPROVAL_MAX_WAIT_SECONDS, MCP_SERVER_INFO, ToolResultSchema } from "./mcp/server";
export { MCP_CALLS_PER_WINDOW, MCP_MAX_CONCURRENT, MCP_WINDOW_MS } from "./mcp/rate-limit";
export { WalletViewSchema } from "./mcp/wallet";
export { notifyBridgeTransfers } from "./jobs/bridge";
