/**
 * Service interfaces shared by routes, /mcp and jobs. Each service lives in its own file and is
 * composed in services/index.ts. Services take user ids from authenticated callers only and scope
 * every lookup by user (another user's id behaves as not found).
 */
import type { Tool } from "@pera/core/types";
import type { ApprovalStatus, Grant, GrantEndReason, JsonObject } from "@pera/db";
import type { DecodedEffects, GrantRules, JsonValue } from "@pera/policy";
import type { AgentCaller, ApprovalCard, OwnerWallet, SigningRequest, StepOutcome, StepSigner, ToolResult } from "../tools/types";

/**
 * Persisted pipeline state (survives restarts):
 * - operations.request: the parsed tool input (without client_request_id).
 * - operations.effects: OperationState below.
 * - operations.result: the final ToolResult once the operation is decided (idempotent replays return it).
 * - approvals.card: ApprovalCard. approvals.signing: SigningRequest[] outstanding for the owner, or null.
 */
export interface OperationState {
  /** Latest resolve() output; step 0 of an ask card is resolved again on prepare, later steps reuse it. */
  intent: JsonValue | null;
  /** Effects of each step as last built (index = step). */
  steps: DecodedEffects[];
  /** Outcomes of the steps that ran, in order; all succeeded except possibly the last. */
  outcomes: StepOutcome[];
  /**
   * Set when an authorization entry or message signature reached the tool for step `index`, cleared
   * when that step's outcome is recorded. Such an artefact can leave pera before the outcome does (an
   * x402 payment header), so after a restart the step is unknown with its spend counted, not
   * "interrupted" with the spend released (plan 5.2: an artefact counts from signing).
   */
  signedArtefact?: { index: number; kind: "auth_entry" | "message" };
}

/** Where the owner approves a card: `${DASHBOARD_URL}/approvals/${approvalId}`. */
export const approveUrl = (dashboardUrl: string, approvalId: string): string => `${dashboardUrl}/approvals/${encodeURIComponent(approvalId)}`;

/** SSE / events table types (plan 6.1). Never emitted for deny (D1.11: a denied call never reaches the owner). */
export const EVENT_TYPES = [
  "approval.requested",
  "approval.resolved",
  "operation.succeeded",
  "grant.recorded",
  "grant.activated",
  "grant.ended",
  "bridge.burned",
  "bridge.minted",
  "wallet.funded",
  "wallet.other_chain",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface StreamEvent {
  id: string;
  type: EventType;
  ts: string;
  payload: JsonObject;
}

export interface EventsService {
  /** Inserts an events row, then pushes it to the user's open SSE streams. */
  emit(userId: string, type: EventType, payload: JsonObject): Promise<void>;
  /** Live events for one user; returns the unsubscribe function. */
  subscribe(userId: string, listener: (event: StreamEvent) => void): () => void;
  /** One-use SSE ticket (30 s) for GET /v1/events/stream?ticket=…; tokens never go in a query string. */
  issueTicket(userId: string): { ticket: string; expiresAt: string };
  /** Consumes a ticket; null if unknown, used or expired. */
  redeemTicket(ticket: string): string | null;
}

export interface OperationsService {
  /**
   * The tool pipeline (plan 5.3): parse → operations row (idempotent per token + client_request_id)
   * → request-phase policy → resolve → request-phase policy again → build step 0 → effects-phase
   * policy → deny | ask (approval + card + SSE) | allow (reserve, sign with pera's signer, submit,
   * every step). Never throws for a policy or chain outcome: returns a ToolResult. Throws PeraError
   * only for malformed input (invalid_request) or a missing wallet (wallet_missing).
   */
  runTool(caller: AgentCaller, tool: Tool, input: unknown): Promise<ToolResult>;
}

/** An approval as the dashboard sees it. */
export interface ApprovalView {
  id: string;
  operationId: string;
  tool: Tool;
  /** The name the owner gave the assistant that asks; null when its token is gone. */
  assistant: string | null;
  status: ApprovalStatus;
  step: number;
  card: ApprovalCard;
  /** Signing requests waiting for the owner (status awaiting_signature), else []. */
  signingRequests: SigningRequest[];
  signatureDeadline: string | null;
  expiresAt: string;
  createdAt: string;
  decidedAt: string | null;
  /** Terminal outcome for the assistant, once known. */
  result: ToolResult | null;
}

export interface PrepareResult {
  approval: ApprovalView;
  /**
   * true when the fresh build moved value beyond the card (amount up, new recipient) or the policy
   * no longer allows it: the card was replaced (status back to pending) or closed (denied); nothing
   * to sign. The dashboard shows the new card or the reason.
   */
  refreshed: boolean;
}

export interface ApprovalsService {
  list(userId: string, opts?: { status?: ApprovalStatus | readonly ApprovalStatus[] }): Promise<ApprovalView[]>;
  get(userId: string, id: string): Promise<ApprovalView | null>;
  /**
   * POST /v1/approvals/:id/prepare (plan 5.5): rebuilds what went stale, compares with the card,
   * re-evaluates under the user's spend lock with current usage, reserves, and returns the signing
   * requests of the current step (status awaiting_signature). One awaiting_signature card per wallet.
   * A card whose operation is already decided is refused (approval_state) without building anything.
   * A build that leaves no time to sign (signing deadline not in the future) is made once more; if that
   * one leaves none either, the card goes back to pending: signing_window_passed.
   */
  prepare(userId: string, id: string): Promise<PrepareResult>;
  /**
   * POST /v1/approvals/:id/signatures: one signature per pending request, in order (base64 or hex,
   * 64 bytes). Deliveries to one approval run one at a time; each is verified against the owner's key
   * over the request parked now (a signature for a request the step moved past → approval_state);
   * then the step submits. Multi-step tools return status awaiting_signature with the next step's
   * requests (`next`), or pending if the next step must be prepared again (also when its fresh quote
   * is below the card's floor: the card shows the new floor).
   */
  submitSignatures(userId: string, id: string, signatures: string[]): Promise<ApprovalView & { next: boolean }>;
  /** POST /v1/approvals/:id/reject: pending | awaiting_signature → rejected; reservation released. */
  reject(userId: string, id: string): Promise<ApprovalView>;
  /** approval_status (MCP): by approval id, or by operation id (auto bridge mint); long-polls up to waitSeconds (0-50). */
  status(caller: AgentCaller, ref: { approvalId?: string; operationId?: string }, waitSeconds: number): Promise<ToolResult>;

  // Jobs (jobs/index.ts schedules them).
  /**
   * Startup, before requests: preparing | awaiting_signature → pending (in-memory signing sessions are
   * gone); a submitting card is settled by its step's recorded outcome, else by looking its transaction
   * up (a landed last step finishes the call; an earlier one reopens the card at the next step);
   * received and running operations are settled by their last recorded outcome, else their signed
   * transaction is looked up on chain, and those without one fail as "interrupted" with nothing spent.
   * A transaction found on chain goes through the tool's landed() hook.
   */
  reconcile(): Promise<void>;
  /**
   * Cards past expires_at → expired; steps past their signing window → pending (prepared again);
   * reservations released; cards submitting for 2 min with no run of this process on them → settled
   * as reconcile() does. Returns how many changed.
   */
  expire(): Promise<number>;
  /**
   * Unknown outcomes (plan 5.2): hash found on chain → settled/succeeded (through the tool's landed()
   * hook), or failed with the owner's fee settled and the rest released; not found → released/failed
   * once maxTime is NOT_FOUND_GRACE_MS behind (RPC lag), waiting until then. An x402 payment is looked
   * up by its settlement (the owner's transfer carrying the signed nonce): found → succeeded and
   * settled; none once its expiry ledger is NOT_FOUND_GRACE_LEDGERS behind → failed (x402_not_settled)
   * and released. Other unsent artefacts that are no transaction (authorization entry, message) stay
   * spent (settled) past validUntil.
   */
  resolveUnknown(): Promise<number>;
}

export interface SigningService {
  /**
   * The auto-mode signer of one operation: before every signature it re-reads the wallet's signer
   * list (Privy wallets().get); then raw_sign with idempotency_key = hex(sha256(operationId + ':' +
   * hash)) and request_expiry now + 30 s; verifies the returned signature. signer_missing → the
   * active grant ends (signer_missing) and sign() throws PeraError("signer_removed").
   */
  autoSigner(owner: OwnerWallet, operationId: string): StepSigner;
}

/** A grant as the dashboard sees it. */
export interface GrantView {
  id: string;
  status: Grant["status"];
  endReason: GrantEndReason | null;
  rules: GrantRules;
  rulesHash: string;
  signerId: string;
  expiresAt: string;
  manageDataTx: string | null;
  createdAt: string;
  recordedAt: string | null;
  activatedAt: string | null;
  endedAt: string | null;
  /** Explorer link of the grant record transaction. */
  explorer: string | null;
}

export interface GrantsService {
  /**
   * POST /v1/grants (plan 5.6 D2.9): rules from the current policy, the chosen agent tokens and
   * the expiry (days 1-30, default 7; seconds only with GRANT_MIN_SECONDS) → draft + the unsigned
   * manage_data("pera.grant", sha256(JCS(rules))) transaction the owner signs.
   */
  create(user: OwnerWallet, input: { days?: number; seconds?: number; agentTokenIds: string[] }): Promise<{ grant: GrantView; tx: { xdr: string; hashHex: string } }>;
  /**
   * POST /v1/grants/:id/record {xdr, signature}: the transaction create() returned and the owner's
   * signature over its hash. Checks it is exactly the grant transaction for this grant's hash
   * (inspectOwnerTx), verifies the signature, attaches it, submits, marks recorded (the previous
   * grant becomes replaced).
   */
  record(user: OwnerWallet, id: string, input: { xdr: string; signature: string }): Promise<GrantView>;
  /** POST /v1/grants/:id/activate: pera's signer is on the wallet (Privy) and pera.grant holds the hash (Horizon) → active. */
  activate(user: OwnerWallet, id: string): Promise<GrantView>;
  /** POST /v1/grants/:id/kill: ended(kill_switch) at once; returns the kill transaction (delete pera.grant + bumpSequence) for the browser to sign and send. */
  kill(user: OwnerWallet, id: string): Promise<{ grant: GrantView; tx: { xdr: string; hashHex: string; bumpTo: string } }>;
  /** POST /v1/grants/:id/signer-removed: the browser removed pera's signer itself (one tap) → ended(removed_by_owner). */
  signerRemoved(user: OwnerWallet, id: string): Promise<GrantView>;
  /** POST /v1/grants/:id/signer-cleared: chain-based cleanup after expiry; returns the grant-clear transaction when pera.grant is still set. */
  signerCleared(user: OwnerWallet, id: string): Promise<{ grant: GrantView; tx: { xdr: string; hashHex: string } | null }>;
  current(userId: string): Promise<GrantView | null>;
  /** GET /v1/public/grants/:hash: the rule JSON anyone can hash again. */
  publicByHash(rulesHash: string): Promise<{ rules: GrantRules; rulesHash: string; status: Grant["status"]; manageDataTx: string | null } | null>;
  /** Ends a grant from inside pera (signer_missing, record_removed). Idempotent. */
  end(userId: string, id: string, reason: GrantEndReason): Promise<void>;
  /** Expiry job (every 30 s and once at startup before requests): drafts > 24 h, recorded > 1 h → abandoned; active past expiresAt → expired. */
  expire(): Promise<number>;
}

export interface Services {
  events: EventsService;
  operations: OperationsService;
  approvals: ApprovalsService;
  signing: SigningService;
  grants: GrantsService;
}
