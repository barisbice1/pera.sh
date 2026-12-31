/**
 * The contract between the operation pipeline (services/operations.ts, services/approvals.ts) and
 * the five tools (plan 5.3, 5.4). A tool knows how to read its input, look things up, build each
 * step and run it with a signer; the pipeline owns the policy, the database, the spend ledger,
 * approvals and who signs. The same `execute(signer)` runs in both modes: ask passes a signer that
 * waits for the owner's browser, auto passes one that calls Privy raw_sign with pera's key.
 */
import type { Tool } from "@pera/core/types";
import type { DecodedEffects, JsonValue, Policy, RequestFacts } from "@pera/policy";
import type { JsonObject } from "@pera/db";
import type { z } from "zod";
import type { AppContext } from "../context";
import type { EventType } from "../services/types";

/** An assistant calling through /mcp with a pat_ token. */
export interface AgentCaller {
  userId: string;
  tokenId: string;
  /** sha256 hex of the pat_ secret: the `caller` evaluate() checks against grant.agentTokenHashes. */
  tokenHash: string;
  tokenName: string;
  /** MCP clientInfo (name/version) when the client sent one; evidence only. */
  client: { name: string; version?: string } | null;
}

/** The wallet a tool acts for (the caller's user). */
export interface OwnerWallet {
  userId: string;
  /** G… address, exactly as Privy reports it. */
  address: string;
  privyWalletId: string;
}

export interface ToolContext {
  app: AppContext;
  owner: OwnerWallet;
  operationId: string;
  /** Current policy; bridgeDestination comes from the confirmed SEP-53 registration (or null). */
  policy: Policy;
  /** Aborted when the operation is abandoned (approval rejected/expired, shutdown). */
  signal: AbortSignal;
}

/**
 * Something the owner's key must sign. pera computed hashHex itself with the testnet passphrase; the
 * browser recomputes it from the artefact and refuses on mismatch (plan 5.5, 6.2).
 */
export type SigningRequest =
  /** A transaction envelope; hashHex = TransactionBuilder.fromXDR(xdr, TESTNET).hash(). */
  | { kind: "tx"; xdr: string; hashHex: string }
  /**
   * A Soroban authorization: hashHex = sha256(preimageXdr). entryXdr is the unsigned entry when pera
   * holds it (write, sign), absent for x402 where the payment library owns the entry.
   */
  | { kind: "auth_entry"; preimageXdr: string; hashHex: string; validUntilLedger: number; entryXdr?: string }
  /** SEP-53: hashHex = sha256("Stellar Signed Message:\n" + message). */
  | { kind: "message"; message: string; hashHex: string };

/**
 * Who signs. Both implementations return only a signature that verifies against the owner's key for
 * request.hashHex; they throw PeraError otherwise. ask: parks the request on the approval and waits
 * for POST /v1/approvals/:id/signatures. auto: re-checks pera's signer on the wallet and calls Privy
 * raw_sign (signer_missing ends the grant, see services/signing.ts).
 */
export interface StepSigner {
  readonly mode: "ask" | "auto";
  sign(request: SigningRequest): Promise<Uint8Array>;
}

/** A transaction this operation put on a chain (chain_txs row). */
export interface ChainTxRecord {
  network: "stellar:testnet" | "eip155:84532";
  /** Stellar: 64 lower-case hex. Base: 0x + 64 hex. */
  hash: string;
  /** e.g. "payment", "approve", "burn", "swap", "x402_settlement", "mint". */
  kind: string;
  status: "submitted" | "succeeded" | "failed" | "unknown";
}

export interface StepOutcome {
  status: "succeeded" | "failed" | "unknown";
  chainTxs: ChainTxRecord[];
  /** JSON-safe, for the assistant (signed XDR when not submitted, pay response, return value…). */
  result: JsonValue;
  /** failed / unknown: why, in plain words (no secrets, no tokens). */
  error?: { code: string; message: string };
  /** tx_bad_seq at submit: the pipeline rebuilds the step (auto) or returns the card to pending (ask). */
  badSequence?: boolean;
  /**
   * A signed artefact left pera without pera submitting it (sign submit:false, sign auth_entry, an x402
   * payment whose settlement is not confirmed). Plan 5.2: its spend counts from signing; a tx is
   * released once validUntil passes and its hash never landed; an x402 payment is settled or released
   * by its settlement lookup (approvals.resolveUnknown); anything else stays counted.
   */
  unsubmitted?: { kind: "tx" | "auth_entry" | "message" | "x402"; hash: string | null; validUntil: string | null };
  /** Events the pipeline emits after it records this outcome (e.g. bridge.burned); tools never emit themselves. */
  events?: { type: EventType; payload: JsonObject }[];
}

export interface BuiltStep {
  /** Short label shown on the card, e.g. "approve", "burn", "payment", "transaction". */
  label: string;
  /** Decoded effects of what will be signed, from a simulation when the step is Soroban. */
  effects: DecodedEffects;
  /** Swap A path: the quote's minimum output to the owner (plan 5.2 condition q). */
  minOut?: { asset: string; amount: string } | null;
  /** Epoch ms after which the built artefact is stale (tx maxTime, Soroswap 180 s, x402 expiry). */
  staleAt: number | null;
  /** Card lines for this step (contract, function, amount, recipient, fee, validity). */
  summary: CardItem[];
  /** Plain-language problems the owner should see (e.g. "not enough USDC", "no maxTime"). */
  warnings: string[];
  /**
   * Runs the step exactly once: asks `signer` for every signature it needs (in order), then
   * submits or settles. Must not throw for chain-level failures; return status "failed"/"unknown".
   * Throws only for programming/infrastructure errors and signer refusals (PeraError).
   */
  execute(signer: StepSigner): Promise<StepOutcome>;
}

export interface CardItem {
  label: string;
  value: string;
  /** Explorer or resource link for the value, when there is one. */
  href?: string;
}

/** What the owner sees before approving (plan 5.5: tool, contract and function, amount and asset, recipient, reason, effects, fee, network). */
export interface ApprovalCard {
  tool: Tool;
  title: string;
  /** The assistant's reason, verbatim. */
  reason: string;
  network: "stellar:testnet";
  /** Why it is ask: rule code and text from @pera/policy. */
  rule: string;
  ruleText: string;
  /** Step labels in order, e.g. ["approve", "burn"]. */
  steps: string[];
  items: CardItem[];
  warnings: string[];
  /** Effects of the steps built so far, in order. */
  effects: DecodedEffects[];
  facts: RequestFacts;
  /** Per-asset outflow of the call (callOutflows), stroop strings: what prepare compares against. */
  outflows: Record<string, string>;
  /** Every counterparty that receives value or an allowance, sorted: what prepare compares against. */
  recipients: string[];
  createdAt: string;
}

/** Every tool input carries the assistant's reason and an optional idempotency key. */
export interface ToolInputBase {
  reason: string;
  client_request_id?: string | undefined;
}

/**
 * One tool. Intent must be JSON-safe (amounts as strings): the pipeline stores it in operations.effects
 * (OperationState) and builds later steps from it after a restart. A tool may write its own side table
 * inside execute() (bridge: bridge_transfers); everything else (operations, approvals, chain_txs,
 * spend_ledger, events) belongs to the pipeline.
 */
export interface ToolDefinition<I extends ToolInputBase = ToolInputBase, Intent extends JsonValue = JsonValue> {
  name: Tool;
  title: string;
  /** MCP tool description: what it does, what it never does, what it returns. */
  description: string;
  /** zod schema of the MCP input: z.object({ ...inputBase, ... }) (reason and client_request_id from ./common). */
  input: z.ZodType<I>;
  /** Phase "request" facts from the input alone. Must not make any outbound request (plan 5.3 step 3). */
  requestFacts(input: I, ctx: ToolContext): RequestFacts;
  /**
   * Read-only lookups (402 offer, quote, contract spec, Iris fee) → the intent and the facts to
   * check again (step 4). Nothing is signed or submitted. Throws PeraError for bad input
   * (e.g. invalid_args) or unreachable services.
   */
  resolve(input: I, ctx: ToolContext): Promise<{ intent: Intent; facts: RequestFacts }>;
  /**
   * Optional. The owner is about to sign a card whose facts were `shown`, and the call was resolved
   * again for it. Returns the fresh lookup with what the card promised kept, where the fresh one still
   * allows that (swap: the least the owner receives), so that a tiny move does not send the card back.
   */
  hold?(fresh: { intent: Intent; facts: RequestFacts }, shown: RequestFacts): { intent: Intent; facts: RequestFacts };
  /** Step labels once resolved, e.g. ["approve", "burn"] or ["transaction"]. */
  steps(intent: Intent): string[];
  /**
   * Builds step `index` against current chain state (fresh sequence, fresh simulation). `done` holds
   * the outcomes of earlier steps, all succeeded. Called again whenever the pipeline needs a fresh
   * build (stale, tx_bad_seq, card refresh).
   */
  build(intent: Intent, index: number, done: StepOutcome[], ctx: ToolContext): Promise<BuiltStep>;
  /** Card title from the intent, e.g. "Pay 0.01 USDC to demo.example". */
  cardTitle(intent: Intent): string;
  /**
   * Once every step succeeded: the result for the assistant. "submitted" when the work goes on off this
   * process (bridge: burned, the relayer mints); the operation then stays submitted until the job
   * that follows it up moves it on.
   */
  finish(intent: Intent, outcomes: StepOutcome[], ctx: ToolContext): { status: "succeeded" | "submitted"; result: JsonValue };
  /**
   * Optional. A step's transaction that pera found on chain by looking its hash up, not through
   * execute(): a restart cut the step off mid-submit, or its outcome was unknown and landed later.
   * execute() never saw it land, so the tool brings its own side table in line here, as execute()
   * would have (bridge: bridge_transfers), and returns the events to emit. `kind` is the chain_txs kind
   * (the step label). Must be idempotent; the pipeline logs a throw and goes on.
   */
  landed?(intent: Intent, tx: { index: number; kind: string; hash: string }, ctx: ToolContext): Promise<NonNullable<StepOutcome["events"]>>;
}

/** The five tools by name; services take it as a dependency so tests can pass fakes. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ToolRegistry = Record<Tool, ToolDefinition<any, any>>;

/** MCP structured result of the five tools and approval_status (plan 5.8). */
export type ToolResult =
  | { status: "succeeded"; operation_id: string; tool: Tool; mode: "ask" | "auto"; tx_hashes: string[]; explorer: string[]; result: JsonValue; approval_id?: string }
  /** auto bridge: burned, mint pending; poll approval_status with operation_id. */
  | { status: "submitted"; operation_id: string; tool: Tool; mode: "ask" | "auto"; tx_hashes: string[]; explorer: string[]; result: JsonValue; approval_id?: string }
  | { status: "pending_approval"; operation_id: string; tool: Tool; approval_id: string; approve_url: string; expires_at: string; rule: string; reason: string }
  | { status: "denied"; operation_id: string; tool: Tool; rule: string; reason: string }
  | { status: "failed"; operation_id: string; tool: Tool; error: { code: string; message: string }; tx_hashes: string[]; approval_id?: string }
  /** The payment or transaction may have gone through: do not retry; check approval_status later. */
  | { status: "unknown"; operation_id: string; tool: Tool; message: string; tx_hashes: string[]; approval_id?: string }
  /** approval_status only: still with the owner, or in flight. */
  | { status: "waiting"; operation_id: string; tool: Tool; approval_id: string; approval_status: string; expires_at: string }
  | { status: "rejected" | "expired"; operation_id: string; tool: Tool; approval_id: string };
