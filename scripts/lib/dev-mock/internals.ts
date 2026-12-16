/**
 * What the OpenAPI generator and the dev mock take from apps/api: its contract entry
 * ("@pera/api/contract"), and the source paths the generator scans for raised error codes.
 */
export {
  APPROVAL_MAX_WAIT_SECONDS,
  ApprovalCardSchema,
  ApprovalListSchema,
  ApprovalViewSchema,
  CardItemSchema,
  DASHBOARD_ROUTES,
  DecodedEffectsSchema,
  ERROR_STATUS,
  EVENT_TYPES,
  HEARTBEAT_MS,
  JsonValueSchema,
  MAX_EVENTS_PAGE,
  MAX_REPLAY,
  MCP_CALLS_PER_WINDOW,
  MCP_MAX_CONCURRENT,
  MCP_SERVER_INFO,
  MCP_WINDOW_MS,
  PrepareResultSchema,
  RequestFactsSchema,
  SignaturesResultSchema,
  SigningRequestSchema,
  TICKET_TTL_MS,
  ToolResultSchema,
  WalletViewSchema,
  encodeEventCursor,
  errorBody,
  notifyBridgeTransfers,
  statusFor,
  type ApprovalView,
  type BridgeDestinationChallenge,
  type CreatedAgentToken,
  type EventType,
  type GrantView,
  type PolicyView,
  type PrepareResult,
  type RouteSpec,
  type Services,
  type UnsignedOwnerTx,
} from "@pera/api/contract";

/** apps/api/src, scanned for the PeraError codes the API raises. */
export const API_SOURCE_DIR = new URL("../../../apps/api/src/", import.meta.url);
/** apps/api/package.json: the version in the document's info. */
export const API_PACKAGE_JSON = new URL("../../../apps/api/package.json", import.meta.url);
