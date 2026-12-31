/**
 * Ask mode (plan 5.5, D1.12-D1.14): the owner's cards. A card waits without a reservation; prepare
 * rebuilds what went stale, compares it with the card, checks the policy under the user's spend lock
 * with current usage and reserves; then a signing session runs the step's execute() with a signer
 * that parks every request on the approval until the owner's browser sends a signature that verifies
 * for the owner's key. pera's own key is never used on this path. Transitions follow
 * APPROVAL_TRANSITIONS (packages/db) exactly; every one wakes approval_status.
 *
 * Signing sessions live in this process only. After a restart reconcile() puts unfinished cards back
 * to pending, and decides a submitting card by the step's recorded outcome or its transaction on chain;
 * expire() does the same for a card left submitting with no run of this process driving it.
 */
import { LEDGER_SECONDS, PeraError, STELLAR_NETWORK, errorMessage, isPeraError, withKeyLock } from "@pera/core";
import {
  OPEN_APPROVAL_STATUSES,
  getApproval,
  getApprovalByOperation,
  getOperation,
  listAgentTokensByIds,
  listApprovals,
  listApprovalsPastSignatureDeadline,
  listChainTxs,
  listExpiredApprovals,
  listExpiredUnknownSpend,
  listIdleApprovals,
  listInFlightApprovals,
  listOperationsByStatus,
  markSpendUnknown,
  recordChainTx,
  releaseExpiredUnknown,
  releaseSpend,
  SIGNING_MARGIN_MS,
  settleSpend,
  signatureDeadline,
  transitionApproval,
  type Approval,
  type ApprovalPatch,
  type ApprovalStatus,
  type ChainTx,
  type Operation,
} from "@pera/db";
import type { Decision, JsonValue, RequestFacts } from "@pera/policy";
import type { AuthorizedTransferResult, SubmitResult } from "@pera/stellar";
import { normaliseSignature, verifySignature } from "@pera/stellar/pure";
import type { AppContext } from "../context";
import { paymentAuthorizationOf, settledPaymentOutcome, settlementQuery } from "../tools/pay-step";
import type { AgentCaller, ApprovalCard, BuiltStep, SigningRequest, StepOutcome, StepSigner, ToolContext, ToolRegistry, ToolResult } from "../tools/types";
import { buildCard, cardMovedValue, compareCards, type CardStep } from "./card";
import { loadOwner } from "./loaders";
import {
  STILL_RUNNING_MESSAGE,
  announceSucceeded,
  chargedOwnerFee,
  closedResult,
  decidedResult,
  deniedResult,
  effectsValidUntilMs,
  emitSafe,
  evaluateAndReserve,
  failedOnChain,
  failedResult,
  finishOperation,
  holdFor,
  isDecidedStatus,
  isoOrNull,
  lookedUpOutcome,
  notifyOperation,
  patchOperation,
  readState,
  recordStepOutcome,
  releaseReserved,
  runStep,
  saveState,
  settleFeeAndRelease,
  stepEffects,
  toolContextFor,
  unknownMessage,
  unknownResult,
  watchOperation,
  type ToolDef,
} from "./pipeline";
import { pipelineDeny } from "./pipeline-deny";
import { checkSigningRequest } from "./signing-request";
import type { ApprovalView, ApprovalsService, EventsService, OperationState, PrepareResult } from "./types";

/** approval_status waits at most this long (plan 5.8). */
export const MAX_STATUS_WAIT_SECONDS = 50;

/** Approvals a user may have between prepare and the end of submission: one (plan 5.3 sequence rule). */
const IN_FLIGHT: readonly ApprovalStatus[] = ["preparing", "awaiting_signature", "submitting"];

/** A card submitting (or preparing) longer than this without a change, and with no run of this process driving it, is reconciled by expire(). */
export const STUCK_SUBMITTING_MS = 2 * 60_000;

/**
 * A transaction not found on chain counts as never landing only this long after its maxTime: RPC
 * serves a ledger a few seconds after it closes, so "not found" right at maxTime is not final yet
 * (about six ledgers).
 */
export const NOT_FOUND_GRACE_MS = 30_000;

/** NOT_FOUND_GRACE_MS in ledgers, for what expires at a ledger rather than a time (an x402 payment's authorization). */
export const NOT_FOUND_GRACE_LEDGERS = Math.ceil(NOT_FOUND_GRACE_MS / (LEDGER_SECONDS * 1000));

type ApprovalRef = Pick<Approval, "id" | "userId" | "operationId">;
type CardApproval = Approval<ApprovalCard>;

/** What the session reports to whoever drives the approval (prepare, submitSignatures). */
type SessionEvent = { kind: "sign"; approval: CardApproval } | { kind: "done"; outcome: StepOutcome } | { kind: "error"; error: unknown };

interface Parked {
  hashHex: string;
  resolve(signature: Uint8Array): void;
  reject(error: unknown): void;
}

/** One step's execute() running with the ask signer, in the background. */
interface Session {
  ref: ApprovalRef;
  step: number;
  built: BuiltStep;
  /** Stored on the approval with the step's first parked request (the card of what is signed), then cleared. */
  card: ApprovalCard | null;
  abort: AbortController;
  parked: Parked | null;
  /** Signatures delivered to this step so far. */
  delivered: number;
  closed: boolean;
  queue: SessionEvent[];
  waiter: ((event: SessionEvent) => void) | null;
}

const stateError = (status: string): PeraError =>
  new PeraError("approval_state", `The approval is ${status}; this action is not possible now.`, { details: { status } });

export function createApprovalsService(ctx: AppContext, deps: { events: EventsService; tools: ToolRegistry }): ApprovalsService {
  const sessions = new Map<string, Session>();
  const nowDate = (): Date => new Date(ctx.clock.now());
  /** Approvals a call or step of this process is driving now (prepare, submitSignatures, reconcile, a running step), with a count. */
  const live = new Map<string, number>();

  /** Marks the approval as driven here until the returned release is called (once). */
  function hold(id: string): () => void {
    live.set(id, (live.get(id) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const left = (live.get(id) ?? 1) - 1;
      if (left > 0) live.set(id, left);
      else live.delete(id);
    };
  }

  async function driving<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const release = hold(id);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  // ── Small helpers ───────────────────────────────────────────────────────

  function toolOrNull(tool: string): ToolDef | null {
    return (Object.hasOwn(deps.tools, tool) ? deps.tools[tool as keyof ToolRegistry] : undefined) ?? null;
  }

  function toolFor(tool: string): ToolDef {
    const def = toolOrNull(tool);
    if (!def) throw new PeraError("tool_unavailable", `No tool named ${tool} is loaded.`);
    return def;
  }

  function stepCount(def: ToolDef, state: OperationState): number {
    try {
      return Math.max(1, def.steps(state.intent).length);
    } catch {
      return 1;
    }
  }

  /** Step `step`'s label as the tool names it, for a step that could not be built; null if unknown. */
  function stepLabel(def: ToolDef, state: OperationState, step: number): string | null {
    try {
      return def.steps(state.intent)[step] ?? null;
    } catch {
      return null;
    }
  }

  async function requireApproval(userId: string, id: string): Promise<CardApproval> {
    const a = typeof id === "string" ? await getApproval<ApprovalCard>(ctx.db, userId, id) : null;
    if (!a) throw new PeraError("approval_not_found", "No such approval.");
    return a;
  }

  async function requireOperation(ref: ApprovalRef): Promise<Operation> {
    const op = await getOperation(ctx.db, ref.userId, ref.operationId);
    if (!op) throw new PeraError("operation_not_found", "The approval's operation is missing.");
    return op;
  }

  /** CAS on the approval (APPROVAL_TRANSITIONS; with signingHash, only while that request is parked); wakes approval_status when it moved. */
  async function transition(ref: ApprovalRef, from: readonly ApprovalStatus[], to: ApprovalStatus, patch?: ApprovalPatch<ApprovalCard>, signingHash?: string): Promise<CardApproval | null> {
    const moved = await transitionApproval<ApprovalCard>(ctx.db, {
      id: ref.id,
      userId: ref.userId,
      from,
      to,
      ...(patch ? { patch } : {}),
      ...(signingHash === undefined ? {} : { signingHash }),
      now: nowDate(),
    });
    if (moved) notifyOperation(ref.operationId);
    return moved;
  }

  const resolvedEvent = (ref: ApprovalRef, tool: string, status: ApprovalStatus): Promise<void> =>
    emitSafe(ctx, deps.events, ref.userId, "approval.resolved", { approvalId: ref.id, operationId: ref.operationId, tool, status });

  /** Back to pending (nothing outstanding, the reservation of what did not reach the chain released). */
  async function backToPending(ref: ApprovalRef, from: readonly ApprovalStatus[], patch: ApprovalPatch<ApprovalCard> = {}): Promise<CardApproval | null> {
    const moved = await transition(ref, from, "pending", { signing: null, signatureDeadline: null, ...patch });
    await releaseReserved(ctx, { id: ref.operationId, userId: ref.userId });
    return moved;
  }

  async function view(a: CardApproval, known?: Operation | null): Promise<ApprovalView> {
    const op = known ?? (await getOperation(ctx.db, a.userId, a.operationId));
    const [token] = op?.tokenId ? await listAgentTokensByIds(ctx.db, a.userId, [op.tokenId]) : [];
    return {
      id: a.id,
      operationId: a.operationId,
      tool: op?.tool ?? a.card.tool,
      assistant: token?.name ?? null,
      status: a.status,
      step: a.step,
      card: a.card,
      signingRequests: a.status === "awaiting_signature" && Array.isArray(a.signing) ? (a.signing as SigningRequest[]) : [],
      signatureDeadline: a.signatureDeadline,
      expiresAt: a.expiresAt,
      createdAt: a.createdAt,
      decidedAt: a.decidedAt,
      result: op ? decidedResult(op.result) : null,
    };
  }

  /** The operation's transactions whose outcome is not recorded yet (signed, maybe sent), oldest first. */
  async function openChainTxs(op: { id: string; userId: string }): Promise<ChainTx[]> {
    const txs = await listChainTxs(ctx.db, op.userId, op.id);
    return txs.filter((t) => t.status === "pending" || t.status === "submitted" || t.status === "unknown");
  }

  /** The latest transaction of the operation whose outcome is not recorded yet (signed, maybe sent). */
  async function openChainTx(op: Pick<Operation, "id" | "userId">): Promise<ChainTx | null> {
    return (await openChainTxs(op)).at(-1) ?? null;
  }

  // ── Terminal outcomes ───────────────────────────────────────────────────

  async function failApproval(ref: ApprovalRef, op: Operation, state: OperationState, error: { code: string; message: string }, rule?: string): Promise<void> {
    await transition(ref, ["preparing", "awaiting_signature", "submitting"], "failed", { signing: null, signatureDeadline: null });
    await releaseReserved(ctx, op);
    await patchOperation(ctx, op, { status: "failed", ...(rule ? { rule } : {}), result: failedResult(op, error, state.outcomes, ref.id) });
    await resolvedEvent(ref, op.tool, "failed");
  }

  async function unknownApproval(ref: ApprovalRef, op: Operation, state: OperationState): Promise<void> {
    await transition(ref, ["submitting"], "unknown", { signing: null, signatureDeadline: null });
    await patchOperation(ctx, op, { status: "unknown", result: unknownResult(op, state.outcomes, ref.id, unknownMessage(state.outcomes)) });
    await resolvedEvent(ref, op.tool, "unknown");
  }

  /** Every step landed: the operation's result, then the card. An operation decided meanwhile keeps its result and the card follows it. */
  async function finishApproval(ref: ApprovalRef, op: Operation, def: ToolDef, state: OperationState): Promise<void> {
    const result = await finishOperation({ ctx, events: deps.events, op, def, state, tctx: await toolContextFor(ctx, op), mode: "ask", approvalId: ref.id, announce: false });
    const to: ApprovalStatus = result.status === "succeeded" || result.status === "submitted" ? "succeeded" : result.status === "unknown" ? "unknown" : "failed";
    const moved = await transition(ref, ["submitting"], to, { signing: null, signatureDeadline: null });
    // Whoever moved the card announced it.
    if (!moved) return;
    await resolvedEvent(ref, op.tool, to);
    if (to === "succeeded") await announceSucceeded(ctx, deps.events, op, result);
  }

  /**
   * After step `step` ended with `outcome` (already recorded), from submitting: tx_bad_seq or a duplicate
   * envelope → pending at that step without its outcome (nothing was applied; the owner prepares again);
   * failed / unknown → decided; succeeded → the end, or "next" when another step follows (the caller
   * builds it, or leaves it for the next prepare).
   */
  async function concludeStep(ref: ApprovalRef, op: Operation, state: OperationState, step: number, outcome: StepOutcome): Promise<"next" | "stop"> {
    if (outcome.status === "failed" && outcome.badSequence) {
      state.outcomes = state.outcomes.slice(0, step);
      await saveState(ctx, op, state);
      await backToPending(ref, ["submitting"], { step });
      return "stop";
    }
    if (outcome.status === "failed") {
      await failApproval(ref, op, state, outcome.error ?? { code: "step_failed", message: `Step ${step + 1} failed.` });
      return "stop";
    }
    if (outcome.status === "unknown") {
      await unknownApproval(ref, op, state);
      return "stop";
    }
    const def = toolFor(op.tool);
    if (step + 1 < stepCount(def, state)) return "next";
    await finishApproval(ref, op, def, state);
    return "stop";
  }

  // ── Signing sessions ────────────────────────────────────────────────────

  function push(s: Session, event: SessionEvent): void {
    const waiter = s.waiter;
    if (waiter) {
      s.waiter = null;
      waiter(event);
    } else {
      s.queue.push(event);
    }
  }

  function nextEvent(s: Session): Promise<SessionEvent> {
    const queued = s.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => {
      s.waiter = resolve;
    });
  }

  /** Forgets a session that has finished its step. */
  function retire(s: Session): void {
    s.closed = true;
    if (sessions.get(s.ref.id) === s) sessions.delete(s.ref.id);
  }

  /** Ends the approval's session: a parked request is refused with `reason` and the tool's signal aborts. */
  function closeSession(approvalId: string, reason: PeraError): void {
    const s = sessions.get(approvalId);
    if (!s) return;
    retire(s);
    const parked = s.parked;
    s.parked = null;
    parked?.reject(reason);
    s.abort.abort(reason);
  }

  /**
   * The ask signer: G5 first (the hash is recomputed from the artefact), then the request is parked on
   * the approval (awaiting_signature, signature_deadline = min(10 min, artefact expiry − 60 s)) and the
   * returned promise waits for submitSignatures, or rejects when the card is rejected, expires or the
   * window passes.
   */
  function askSigner(s: Session): StepSigner {
    const ended = (): PeraError => new PeraError("approval_state", "This signing session has ended.");
    return {
      mode: "ask",
      async sign(request: SigningRequest): Promise<Uint8Array> {
        const hashHex = checkSigningRequest(request);
        if (s.closed) throw ended();
        const now = nowDate();
        const patch: ApprovalPatch<ApprovalCard> = {
          step: s.step,
          signing: [request],
          signatureDeadline: signatureDeadline(now, s.built.staleAt === null ? null : new Date(s.built.staleAt)),
        };
        if (s.card) patch.card = s.card;
        const parked = await transition(s.ref, ["preparing", "submitting"], "awaiting_signature", patch);
        if (!parked) throw new PeraError("approval_state", "The approval moved on before the owner could sign.");
        s.card = null;
        return new Promise<Uint8Array>((resolve, reject) => {
          if (s.closed) {
            reject(ended());
            return;
          }
          s.parked = { hashHex, resolve, reject };
          push(s, { kind: "sign", approval: parked });
        });
      },
    };
  }

  function startSession(p: { ref: ApprovalRef; op: Operation; step: number; built: BuiltStep; state: OperationState; card: ApprovalCard | null; abort: AbortController }): Session {
    closeSession(p.ref.id, new PeraError("approval_state", "Replaced by a new signing session."));
    const s: Session = { ref: p.ref, step: p.step, built: p.built, card: p.card, abort: p.abort, parked: null, delivered: 0, closed: false, queue: [], waiter: null };
    sessions.set(p.ref.id, s);
    // A running step drives the approval: the recovery pass leaves it alone until the step ends.
    const release = hold(p.ref.id);
    runStep({ ctx, events: deps.events, op: p.op, index: p.step, built: p.built, signer: askSigner(s), state: p.state }).then(
      (outcome) => {
        release();
        push(s, { kind: "done", outcome });
      },
      (error: unknown) => {
        release();
        push(s, { kind: "error", error });
      },
    );
    return s;
  }

  /** The card of the steps built so far, for the step about to be signed (rule and ruleText stay the card's). */
  function cardFor(a: CardApproval, op: Operation, def: ToolDef, intent: JsonValue, facts: RequestFacts, state: OperationState, step: number, built: BuiltStep, owner: string): ApprovalCard {
    const earlier: CardStep[] = state.steps.slice(0, step).map((effects) => ({ effects }));
    const current: CardStep = { effects: built.effects, minOut: built.minOut ?? null, summary: built.summary, warnings: built.warnings };
    return buildCard({
      def,
      intent,
      facts,
      steps: [...earlier, current],
      decision: { rule: a.card.rule, reason: a.card.ruleText },
      reason: op.reason,
      now: ctx.clock.now(),
      owner,
      registry: ctx.registry,
    });
  }

  /** evaluate("effects") over every step known so far, under the spend lock, reserving what this operation does not hold yet. */
  function checkAndReserve(op: Operation, owner: string, facts: RequestFacts, state: OperationState, step: number, built: BuiltStep): Promise<Decision> {
    return evaluateAndReserve(ctx, {
      userId: op.userId,
      operationId: op.id,
      owner,
      tool: op.tool,
      facts,
      steps: [...state.steps.slice(0, step).map((e) => stepEffects(e)), stepEffects(built.effects, built.minOut)],
      // The owner decides here: only a deny matters, so no grant, chain or caller is involved.
      caller: "",
      grant: null,
      chain: null,
      reserveOn: ["ask", "allow"],
    });
  }

  /** Whether the owner would have no time to sign `built`: its signing deadline (signatureDeadline) is not in the future. */
  function noTimeToSign(built: BuiltStep): boolean {
    if (built.staleAt === null) return false;
    const now = nowDate();
    return signatureDeadline(now, new Date(built.staleAt)).getTime() <= now.getTime();
  }

  /**
   * Builds a step for the owner to sign (plan 5.5: min(10 min, artefact expiry − 60 s) to sign it). A
   * build that would leave the owner no time is made once more; when that one leaves no time either,
   * nothing is parked: signing_window_passed.
   */
  async function buildSignable<T extends { built: BuiltStep }>(step: number, build: () => Promise<T>): Promise<T> {
    const first = await build();
    if (!noTimeToSign(first.built)) return first;
    const again = await build();
    if (!noTimeToSign(again.built)) return again;
    const { label, staleAt } = again.built;
    throw new PeraError(
      "signing_window_passed",
      `Step ${step + 1} (${label}) leaves no time to sign: what it signs expires within ${SIGNING_MARGIN_MS / 1000} s, the time pera keeps to submit it. Prepare the card again, or reject it if this repeats.`,
      { details: { step, staleAt: isoOrNull(staleAt) } },
    );
  }

  /**
   * Builds and checks step `step` once the previous one landed, and starts its session; null when the
   * approval went elsewhere. A fresh quote below the floor the owner approved (plan 5.4) reopens the
   * card at that step with the new floor: nothing is signed until the owner looks again.
   */
  async function startNextStep(prev: Session, op: Operation, state: OperationState): Promise<Session | null> {
    const ref = prev.ref;
    const step = prev.step + 1;
    retire(prev);
    const a = await requireApproval(ref.userId, ref.id);
    const def = toolFor(op.tool);
    const abort = new AbortController();
    let built: BuiltStep;
    let decision: Decision;
    let tctx: ToolContext;
    try {
      tctx = await toolContextFor(ctx, op, abort.signal);
      const ready = tctx;
      ({ built } = await buildSignable(step, async () => ({ built: await def.build(state.intent, step, state.outcomes.slice(0, step), ready) })));
      decision = await checkAndReserve(op, tctx.owner.address, a.card.facts, state, step, built);
    } catch (e) {
      // A refusal (the pay guard, a route transaction pera refuses to sign) can never be approved: the
      // approval fails at once, like the deny below (plan 5.5).
      const refused = pipelineDeny(e);
      if (refused) {
        const label = stepLabel(def, state, step);
        const message = `Step ${step + 1}${label === null ? "" : ` (${label})`} is no longer allowed: ${refused.reason}`;
        await failApproval(ref, op, state, { code: "step_not_allowed", message }, refused.rule);
        return null;
      }
      // Anything else (RPC down, a quote that failed): the earlier steps are on chain; the owner can prepare this one again.
      ctx.log.warn({ approvalId: ref.id, step, err: errorMessage(e) }, "the next step could not be built");
      await backToPending(ref, ["submitting"], { step });
      return null;
    }
    if (decision.verdict === "deny") {
      const message = `Step ${step + 1} (${built.label}) is no longer allowed: ${decision.reason}`;
      await failApproval(ref, op, state, { code: "step_not_allowed", message }, decision.rule);
      return null;
    }
    const card = cardFor(a, op, def, state.intent, a.card.facts, state, step, built, tctx.owner.address);
    if (compareCards(a.card, card).worseQuote) {
      const moved = await backToPending(ref, ["submitting"], { step, card });
      if (moved) await emitSafe(ctx, deps.events, ref.userId, "approval.requested", { approvalId: ref.id, operationId: ref.operationId, tool: op.tool, title: card.title });
      return null;
    }
    return startSession({ ref, op, step, built, state, card, abort });
  }

  /**
   * Drives the approval from a session event (the approval is submitting): another signature →
   * awaiting it; the step landed → the next step or the end; anything else → its status. Returns
   * whether the owner has something to sign now.
   */
  async function advance(first: Session, firstEvent: SessionEvent): Promise<boolean> {
    let s = first;
    let ev = firstEvent;
    for (;;) {
      if (ev.kind === "sign") return true;
      retire(s);
      const op = await requireOperation(s.ref);
      const state = readState(op);
      if (ev.kind === "error") {
        if (s.delivered === 0) {
          // Nothing was signed for this step: the owner can prepare it again.
          ctx.log.warn({ approvalId: s.ref.id, step: s.step, err: errorMessage(ev.error) }, "step stopped before asking for a signature");
          await backToPending(s.ref, ["submitting"], { step: s.step });
        } else {
          // runStep turns a throw after a signature into an unknown outcome, so this is a failure to
          // record one: what the owner signed may be in use, and its spend stays counted.
          ctx.log.error({ approvalId: s.ref.id, step: s.step, err: errorMessage(ev.error) }, "step outcome could not be recorded after a signature");
          // Until the transaction can no longer land, never the end of the signing window.
          const validUntil = isoOrNull(effectsValidUntilMs(s.built.effects));
          await markSpendUnknown(ctx.db, { userId: s.ref.userId, operationId: s.ref.operationId, validUntil, now: nowDate() });
          await unknownApproval(s.ref, op, state);
        }
        return false;
      }
      if ((await concludeStep(s.ref, op, state, s.step, ev.outcome)) === "stop") return false;
      const next = await startNextStep(s, op, state);
      if (!next) return false;
      s = next;
      ev = await nextEvent(s);
    }
  }

  // ── prepare ─────────────────────────────────────────────────────────────

  /**
   * pending → preparing under the user's lock: one approval in flight per user, an expired card is
   * closed, and a card whose call is already decided is never built again.
   */
  async function claim(userId: string, id: string): Promise<CardApproval> {
    return withKeyLock(`approvals:${userId}`, async () => {
      const a = await requireApproval(userId, id);
      if (a.status !== "pending") throw stateError(a.status);
      if (Date.parse(a.expiresAt) <= ctx.clock.now()) {
        await expireOne(a);
        throw stateError("expired");
      }
      const op = await requireOperation(a);
      if (isDecidedStatus(op.status)) {
        throw new PeraError("approval_state", `This call is already ${op.status}; its card cannot be signed again.`, { details: { status: a.status, operationStatus: op.status } });
      }
      const busy = (await listApprovals<ApprovalCard>(ctx.db, { userId, status: IN_FLIGHT })).filter((b) => b.id !== a.id);
      if (busy.length > 0) {
        throw new PeraError("approval_state", "Another approval is being signed; finish or reject it first.", { details: { status: a.status, busy: busy[0]!.id } });
      }
      const moved = await transition(a, ["pending"], "preparing");
      if (!moved) throw stateError((await getApproval(ctx.db, userId, id))?.status ?? a.status);
      return moved;
    });
  }

  async function closeDenied(a: CardApproval, op: Operation, state: OperationState, d: Decision, card: ApprovalCard): Promise<PrepareResult> {
    if (state.outcomes.slice(0, a.step).some((o) => o.status === "succeeded")) {
      // An earlier step is on chain: the call cannot be denied as a whole any more.
      await failApproval(a, op, state, { code: "step_not_allowed", message: `Step ${a.step + 1} is no longer allowed: ${d.reason}` }, d.rule);
    } else {
      await transition(a, ["preparing"], "denied", { card, signing: null, signatureDeadline: null });
      await releaseReserved(ctx, op);
      await patchOperation(ctx, op, { status: "denied", verdict: "deny", rule: d.rule, result: deniedResult(op, d) });
      await resolvedEvent(a, op.tool, "denied");
    }
    return { approval: await view(await requireApproval(a.userId, a.id)), refreshed: true };
  }

  async function prepareClaimed(a: CardApproval): Promise<PrepareResult> {
    const abort = new AbortController();
    const step = a.step;
    let op: Operation;
    let def: ToolDef;
    let state: OperationState;
    let tctx: ToolContext;
    let intent: JsonValue;
    let facts: RequestFacts;
    let built: BuiltStep;
    let loaded: { op: Operation; state: OperationState } | null = null;
    try {
      op = await requireOperation(a);
      def = toolFor(op.tool);
      state = readState(op);
      loaded = { op, state };
      tctx = await toolContextFor(ctx, op, abort.signal);
      const known = { op, def, state, tctx };
      ({ intent, facts, built } = await buildSignable(step, async () => {
        if (step === 0) {
          // A fresh 402 offer or quote: what the owner signs is built now, not when the card was opened.
          const looked = await known.def.resolve(known.op.request, known.tctx);
          const resolved = known.def.hold?.(looked, a.card.facts) ?? looked;
          const fresh: JsonValue = resolved.intent;
          return { intent: fresh, facts: resolved.facts, built: await known.def.build(fresh, 0, [], known.tctx) };
        }
        const stored = known.state.intent;
        return { intent: stored, facts: a.card.facts, built: await known.def.build(stored, step, known.state.outcomes.slice(0, step), known.tctx) };
      }));
    } catch (e) {
      // The pay guard refused the URL, or the swap route built a transaction pera refuses to sign: a
      // deny like the policy's below (plan 5.4, 5.5 preparing → denied), never a card to approve again.
      const refused = pipelineDeny(e);
      if (refused && loaded) return closeDenied(a, loaded.op, loaded.state, refused, a.card);
      await backToPending(a, ["preparing"]);
      throw e;
    }

    const card = cardFor(a, op, def, intent, facts, state, step, built, tctx.owner.address);
    if (cardMovedValue(compareCards(a.card, card))) {
      // More of an asset leaving, or a recipient the card did not name: the owner sees the new card first.
      const refreshed = await transition(a, ["preparing"], "pending", { card, signing: null, signatureDeadline: null });
      await emitSafe(ctx, deps.events, a.userId, "approval.requested", { approvalId: a.id, operationId: a.operationId, tool: op.tool, title: card.title });
      return { approval: await view(refreshed ?? (await requireApproval(a.userId, a.id)), op), refreshed: true };
    }

    let decision: Decision;
    try {
      decision = await checkAndReserve(op, tctx.owner.address, facts, state, step, built);
    } catch (e) {
      await backToPending(a, ["preparing"]);
      throw e;
    }
    if (decision.verdict === "deny") return closeDenied(a, op, state, decision, card);

    state.intent = intent;
    await saveState(ctx, op, state);
    const s = startSession({ ref: a, op, step, built, state, card, abort });
    const ev = await nextEvent(s);
    if (ev.kind === "sign") return { approval: await view(ev.approval, op), refreshed: false };
    if (ev.kind === "error") {
      retire(s);
      // The pay guard refused the payment's own 402 read before anything was signed: the same deny
      // as at the card's read (plan 5.4), never a card to approve again.
      const refused = pipelineDeny(ev.error);
      if (refused) return closeDenied(a, op, state, refused, card);
      await backToPending(a, ["preparing", "awaiting_signature"]);
      throw ev.error;
    }
    // The step ended without asking for a signature: record it through the same path as a signed one.
    await transition(a, ["preparing"], "awaiting_signature", { card });
    await transition(a, ["awaiting_signature"], "submitting");
    await advance(s, ev);
    return { approval: await view(await requireApproval(a.userId, a.id)), refreshed: false };
  }

  /**
   * The call of a card the owner rejected or the clock expired, while it still waits for the owner
   * (pending_approval). A call decided another way first (runTool failed after the card opened) keeps
   * its result.
   */
  async function closeOperation(op: Operation, status: "rejected" | "expired", approvalId: string): Promise<void> {
    const moved = await patchOperation(ctx, op, { status, result: closedResult(op, status, approvalId) }, ["pending_approval"]);
    if (!moved) ctx.log.warn({ operationId: op.id, approvalId, status: op.status }, `card ${status}, but its call was already decided; the call keeps its result`);
  }

  // ── expiry ──────────────────────────────────────────────────────────────

  async function expireOne(a: CardApproval): Promise<boolean> {
    const moved = await transition(a, ["pending", "awaiting_signature"], "expired", { signing: null, signatureDeadline: null });
    if (!moved) return false;
    closeSession(a.id, new PeraError("approval_expired", "The approval expired before the owner signed."));
    await releaseReserved(ctx, { id: a.operationId, userId: a.userId });
    const op = await getOperation(ctx.db, a.userId, a.operationId);
    if (op) await closeOperation(op, "expired", a.id);
    await resolvedEvent(a, op?.tool ?? a.card.tool, "expired");
    return true;
  }

  // ── reconcile ───────────────────────────────────────────────────────────

  /** The effects a step was signed with: the card holds the build of the step in flight, the state the steps that ran. */
  function effectsOfStep(a: CardApproval | null, state: OperationState, step: number) {
    const effects = a?.card.effects[step] ?? state.steps[step] ?? a?.card.effects.at(-1) ?? state.steps.at(-1);
    if (!effects) throw new PeraError("operation_state_missing", "The step's effects were never recorded.");
    return effects;
  }

  /** The signing requests delivered for the step in flight (kept on the approval while it submits). */
  const deliveredRequests = (a: CardApproval): SigningRequest[] => (Array.isArray(a.signing) ? (a.signing as SigningRequest[]) : []);

  /** The step's delivered transaction once chain_txs holds its outcome (which may not have reached the operation). */
  async function decidedChainTx(op: Operation, a: CardApproval): Promise<ChainTx | null> {
    const hashes = new Set(deliveredRequests(a).flatMap((r) => (r.kind === "tx" ? [r.hashHex.toLowerCase()] : [])));
    if (hashes.size === 0) return null;
    const txs = await listChainTxs(ctx.db, op.userId, op.id);
    return txs.filter((t) => hashes.has(t.hash) && (t.status === "succeeded" || t.status === "failed")).at(-1) ?? null;
  }

  /**
   * The step's outcome from its transaction on chain. When the lookup finds nothing, a landing chain_txs
   * recorded stands; a recorded failure that is not on the ledger was refused at submission, nothing
   * applied: null.
   */
  async function chainOutcome(op: Operation, state: OperationState, index: number, tx: ChainTx): Promise<StepOutcome | null> {
    const looked = await ctx.stellar.lookup(tx.hash);
    if (looked.status === "unknown" && tx.status === "failed") return null;
    const known: SubmitResult = looked.status === "unknown" && tx.status === "succeeded" ? { status: "success", hash: tx.hash } : looked;
    return lookedUpOutcome(ctx, { op, def: toolOrNull(op.tool), state, index, tx }, known);
  }

  /** concludeStep for a reconciled step; a later step needs a fresh build, so the card waits for the owner again. */
  async function concludeReconciled(a: CardApproval, op: Operation, state: OperationState, step: number, outcome: StepOutcome): Promise<void> {
    if ((await concludeStep(a, op, state, step, outcome)) !== "next") return;
    const moved = await backToPending(a, ["submitting"], { step: step + 1 });
    if (moved) await emitSafe(ctx, deps.events, a.userId, "approval.requested", { approvalId: a.id, operationId: a.operationId, tool: op.tool, title: a.card.title });
  }

  /**
   * A card left in submitting with no run of this process driving it (a restart, or a call that stopped
   * halfway). The step's recorded outcome decides first (it may have landed, even finished the call),
   * then its transaction on chain; with neither, what was delivered: transactions only → none sent,
   * pending again; an authorization or message → unknown.
   */
  async function reconcileSubmitting(a: CardApproval): Promise<void> {
    const op = await requireOperation(a);
    const state = readState(op);
    // A step after a.step that ran without a signature leaves its outcome too: the last one decides.
    const last = state.outcomes.length - 1;
    const recorded = last >= a.step ? state.outcomes[last] : undefined;
    if (recorded) {
      await concludeReconciled(a, op, state, last, recorded);
      return;
    }
    const tx = (await openChainTx(op)) ?? (await decidedChainTx(op, a));
    const outcome = tx ? await chainOutcome(op, state, a.step, tx) : null;
    if (tx && outcome) {
      const step = { label: tx.kind, effects: effectsOfStep(a, state, a.step) };
      await recordStepOutcome({ ctx, events: deps.events, op, index: a.step, step, state }, outcome);
      await concludeReconciled(a, op, state, a.step, outcome);
      return;
    }
    const delivered = deliveredRequests(a);
    if (delivered.length > 0 && delivered.every((r) => r.kind === "tx")) {
      // The runner records a transaction before the tool sees its signature: none recorded (or refused), none applied.
      await backToPending(a, ["submitting"], { step: a.step });
      return;
    }
    // An authorization or message signature reached the tool; whether it was used cannot be known.
    const validUntil = isoOrNull(effectsValidUntilMs(effectsOfStep(a, state, a.step)));
    await markSpendUnknown(ctx.db, { userId: a.userId, operationId: op.id, validUntil, now: nowDate() });
    await unknownApproval(a, op, state);
  }

  /**
   * An auto call (or one not decided yet) that a restart interrupted. Its last recorded outcome decides
   * first (unknown, failed, or every step landed), then the open transaction of the step after it.
   */
  async function reconcileRunning(op: Operation): Promise<void> {
    const state = readState(op);
    const from = [op.status];
    const recorded = state.outcomes.at(-1);
    if (recorded?.status === "unknown") {
      await patchOperation(ctx, op, { status: "unknown", result: unknownResult(op, state.outcomes) }, from);
      return;
    }
    if (recorded?.status === "failed" && !recorded.badSequence) {
      await releaseReserved(ctx, op);
      const error = recorded.error ?? { code: "step_failed", message: `Step ${state.outcomes.length} failed.` };
      await patchOperation(ctx, op, { status: "failed", result: failedResult(op, error, state.outcomes) }, from);
      return;
    }
    // tx_bad_seq: nothing was applied, so that step did not run.
    if (recorded?.status === "failed") state.outcomes = state.outcomes.slice(0, -1);
    const known = toolOrNull(op.tool);
    if (recorded?.status === "succeeded" && known && state.outcomes.length >= stepCount(known, state)) {
      await finishOperation({ ctx, events: deps.events, op, def: known, state, tctx: await toolContextFor(ctx, op), mode: "auto" });
      return;
    }
    const index = state.outcomes.length;
    const tx = await openChainTx(op);
    if (!tx && state.signedArtefact?.index === index) {
      // An authorization or message signature reached the tool (an x402 payment header may have left): unknown, still counted.
      const validUntil = isoOrNull(effectsValidUntilMs(state.steps[index]));
      await markSpendUnknown(ctx.db, { userId: op.userId, operationId: op.id, validUntil, now: nowDate() });
      const message = "pera restarted after this step signed an authorization; it may have been used. Do not retry: check approval_status later.";
      await patchOperation(ctx, op, { status: "unknown", result: unknownResult(op, state.outcomes, null, message) }, from);
      return;
    }
    if (!tx) {
      await releaseReserved(ctx, op);
      const message = index > 0 ? `pera restarted after step ${index} landed; the steps after it did not run.` : "pera restarted before this step signed anything; nothing was sent for it.";
      await patchOperation(ctx, op, { status: "failed", result: failedResult(op, { code: "interrupted", message }, state.outcomes) }, from);
      return;
    }
    const outcome = await lookedUpOutcome(ctx, { op, def: toolOrNull(op.tool), state, index, tx }, await ctx.stellar.lookup(tx.hash));
    await recordStepOutcome({ ctx, events: deps.events, op, index, step: { label: tx.kind, effects: effectsOfStep(null, state, index) }, state }, outcome);
    if (outcome.status === "unknown") {
      await patchOperation(ctx, op, { status: "unknown", result: unknownResult(op, state.outcomes) }, from);
      return;
    }
    if (outcome.status === "failed") {
      await patchOperation(ctx, op, { status: "failed", result: failedResult(op, outcome.error ?? { code: "step_failed", message: "The step failed." }, state.outcomes) }, from);
      return;
    }
    const def = toolFor(op.tool);
    if (index + 1 >= stepCount(def, state)) {
      await finishOperation({ ctx, events: deps.events, op, def, state, tctx: await toolContextFor(ctx, op), mode: "auto" });
      return;
    }
    await releaseReserved(ctx, op);
    const error = { code: "interrupted", message: `pera restarted after step ${index + 1} landed; the steps after it did not run.` };
    await patchOperation(ctx, op, { status: "failed", result: failedResult(op, error, state.outcomes) }, from);
  }

  // ── unknown outcomes ────────────────────────────────────────────────────

  /**
   * Step `index` of an unknown operation turned out to have landed (its outcome is recorded): the call
   * finishes when it was the last step (an approval in unknown stays unknown, which is terminal;
   * approval_status reads this result), else it fails, because the steps after it never ran.
   */
  async function finishLanded(op: Operation, state: OperationState, index: number, approval: Approval | null): Promise<void> {
    const approvalId = approval?.id ?? null;
    const def = toolFor(op.tool);
    if (index + 1 >= stepCount(def, state)) {
      await finishOperation({
        ctx,
        events: deps.events,
        op,
        def,
        state,
        tctx: await toolContextFor(ctx, op),
        mode: op.mode ?? (approval ? "ask" : "auto"),
        approvalId,
        settleFrom: ["unknown", "reserved"],
        from: ["unknown"],
      });
      return;
    }
    await settleSpend(ctx.db, { userId: op.userId, operationId: op.id, from: ["unknown"], now: nowDate() });
    await releaseReserved(ctx, op);
    const error = { code: "interrupted", message: `Step ${index + 1} landed after all, but the steps after it never ran.` };
    await patchOperation(ctx, op, { status: "failed", result: failedResult(op, error, state.outcomes, approvalId) }, ["unknown"]);
  }

  /** Operations whose settlement lookup was unavailable, logged once each. */
  const settlementLookupLogged = new Set<string>();

  /**
   * An x402 payment whose settlement is unknown (plan 5.2, 5.4). The facilitator submits it, so there
   * is no hash to look up: the owner's transfer to the payee carrying the signed nonce is searched for
   * in the ledgers the authorization could land in. Settled → the call succeeds with the settlement
   * hash and the spend is settled. None once the expiry ledger is NOT_FOUND_GRACE_LEDGERS behind → the
   * authorization can never be used: the spend is released and the call fails. Otherwise it waits
   * (false) with the spend still counted: the window has not closed, RPC no longer holds it or failed,
   * or the outcome was stored before the authorization was kept.
   */
  async function resolveUnknownPayment(op: Operation): Promise<boolean> {
    if (op.status !== "unknown") return false;
    const state = readState(op);
    const index = state.outcomes.length - 1;
    const outcome = state.outcomes[index];
    if (outcome?.status === "succeeded" && outcome.chainTxs.some((t) => t.kind === "x402_settlement")) {
      // Only the found branch below saves this outcome on an unknown call: that pass stopped before
      // the call finished (a database error, a restart), so it finishes now, without looking again.
      await finishLanded(op, state, index, await getApprovalByOperation(ctx.db, op.userId, op.id));
      return true;
    }
    const authorization = paymentAuthorizationOf(outcome);
    if (!outcome || !authorization) return false;
    let found: AuthorizedTransferResult;
    try {
      found = await ctx.stellar.findAuthorizedTransfer(settlementQuery(authorization));
    } catch (e) {
      // RPC errors come back as unavailable; a throw is a query the gateway refused. Only its code is
      // logged: an error message may carry the RPC URL.
      found = { status: "unavailable", reason: isPeraError(e) ? e.code : "lookup_failed" };
    }
    if (found.status === "unavailable" || found.status === "not_yet") {
      if (found.status === "unavailable" && !settlementLookupLogged.has(op.id)) {
        settlementLookupLogged.add(op.id);
        ctx.log.warn({ operationId: op.id, reason: found.reason }, "x402 settlement lookup unavailable; the payment stays unknown and its spend counted");
      }
      return false;
    }
    const approval = await getApprovalByOperation(ctx.db, op.userId, op.id);
    if (found.status === "found" && found.successful) {
      settlementLookupLogged.delete(op.id);
      await recordChainTx(ctx.db, { userId: op.userId, operationId: op.id, network: STELLAR_NETWORK, hash: found.txHash, kind: "x402_settlement", status: "succeeded", now: nowDate() });
      state.outcomes = [...state.outcomes.slice(0, index), settledPaymentOutcome(outcome, found.txHash)];
      await saveState(ctx, op, state);
      await finishLanded(op, state, index, approval);
      return true;
    }
    // Absent, or only failed attempts (which changed nothing, the nonce included): final once RPC is past the grace.
    if (found.latestLedger < authorization.expiration_ledger + NOT_FOUND_GRACE_LEDGERS) return false;
    settlementLookupLogged.delete(op.id);
    const error = { code: "x402_not_settled", message: `The signed payment was not settled before it expired at ledger ${authorization.expiration_ledger}; nothing was spent.` };
    const moved = await patchOperation(ctx, op, { status: "failed", result: failedResult(op, error, state.outcomes.slice(0, index), approval?.id ?? null) }, ["unknown"]);
    // Only the call this pass decided frees its spend.
    if (moved) await releaseSpend(ctx.db, { userId: op.userId, operationId: op.id, from: ["unknown", "reserved"], now: nowDate() });
    return moved !== null;
  }

  /**
   * An operation whose outcome was unknown: its transaction is looked up once. Found → the outcome is
   * recorded (failed on chain: the owner's fee stays settled, the rest is released). Not found → it never
   * landed once its maxTime is NOT_FOUND_GRACE_MS behind; before that, or with no maxTime, it waits
   * (false). An x402 payment is looked up by its settlement (resolveUnknownPayment); any other
   * operation with no transaction to look up waits too.
   */
  async function resolveUnknownOperation(op: Operation): Promise<boolean> {
    const tx = await openChainTx(op);
    // An authorization entry or message: its fate stays unknown (plan 5.2).
    if (!tx) return resolveUnknownPayment(op);
    const state = readState(op);
    const index = Math.max(0, state.outcomes.length - 1);
    const approval = await getApprovalByOperation(ctx.db, op.userId, op.id);
    const approvalId = approval?.id ?? null;
    const looked = await ctx.stellar.lookup(tx.hash);
    const now = nowDate();
    const selector = { userId: op.userId, operationId: op.id, now };
    if (looked.status === "success" || looked.status === "failed") {
      const outcome = await lookedUpOutcome(ctx, { op, def: toolOrNull(op.tool), state, index, tx }, looked);
      await recordChainTx(ctx.db, { userId: op.userId, operationId: op.id, network: tx.network, hash: tx.hash, kind: tx.kind, status: outcome.status === "succeeded" ? "succeeded" : "failed", now });
      state.outcomes = [...state.outcomes.slice(0, index), outcome];
      await saveState(ctx, op, state);
      for (const e of outcome.events ?? []) await emitSafe(ctx, deps.events, op.userId, e.type, e.payload);
      if (outcome.status === "failed") {
        const effects = state.steps[index];
        if (failedOnChain(outcome) && effects) await settleFeeAndRelease(ctx, op, chargedOwnerFee(effects), ["unknown", "reserved"], now);
        else await releaseSpend(ctx.db, { ...selector, from: ["unknown", "reserved"] });
        await patchOperation(ctx, op, { status: "failed", result: failedResult(op, outcome.error ?? { code: "tx_failed", message: "The transaction failed." }, state.outcomes, approvalId) }, ["unknown"]);
        return true;
      }
      await finishLanded(op, state, index, approval);
      return true;
    }
    // Not found: once the transaction can no longer land (and RPC has caught up with that ledger), it never will.
    const until = effectsValidUntilMs(state.steps[index]);
    if (until === null || until + NOT_FOUND_GRACE_MS > now.getTime()) return false;
    await releaseExpiredUnknown(ctx.db, selector);
    await recordChainTx(ctx.db, { userId: op.userId, operationId: op.id, network: tx.network, hash: tx.hash, kind: tx.kind, status: "failed", now });
    const error = { code: "not_on_chain", message: "The transaction did not reach the network before it expired; nothing was spent." };
    await patchOperation(ctx, op, { status: "failed", result: failedResult(op, error, state.outcomes.slice(0, index), approvalId) }, ["unknown"]);
    return true;
  }

  /** The fee an applied transaction of the operation charged the owner, from the effects of the step that signed it (0 when unknown). */
  function chargedFeeOf(state: OperationState, hash: string): bigint {
    const h = hash.toLowerCase();
    const index = state.outcomes.findIndex((o) => o.unsubmitted?.hash?.toLowerCase() === h || o.chainTxs.some((t) => t.hash.toLowerCase() === h));
    const effects = index < 0 ? undefined : state.steps[index];
    return effects ? chargedOwnerFee(effects) : 0n;
  }

  /**
   * Spend still counted as unknown past its validUntil (`validUntil`: the latest, in ms), of an operation
   * resolveUnknownOperation does not decide. Not a transaction (authorization entry, message): it stays
   * spent (plan 5.2). An x402 payment never comes here: its spend carries no validUntil, and only
   * resolveUnknownPayment decides it. Transactions are looked up: one landed → settled; failed on chain
   * → the owner's fee settled, the rest released; not found → never landed only once validUntil (its
   * maxTime) is NOT_FOUND_GRACE_MS behind, waiting until then. An unknown operation with an open
   * transaction belongs to resolveUnknownOperation, which may be waiting on it: left alone (false).
   */
  async function resolveExpiredSpend(ref: { userId: string; operationId: string; validUntil: number }): Promise<boolean> {
    const now = nowDate();
    const selector = { userId: ref.userId, operationId: ref.operationId, now };
    const open = await openChainTxs({ id: ref.operationId, userId: ref.userId });
    if (open.length === 0) {
      await settleSpend(ctx.db, { ...selector, from: ["unknown"] });
      return true;
    }
    const op = await getOperation(ctx.db, ref.userId, ref.operationId);
    if (op?.status === "unknown") return false;
    const looked: { tx: ChainTx; result: SubmitResult }[] = [];
    for (const tx of open) looked.push({ tx, result: await ctx.stellar.lookup(tx.hash) });
    const landed = looked.some((l) => l.result.status === "success");
    const final = ref.validUntil + NOT_FOUND_GRACE_MS <= now.getTime();
    if (!landed && !final && looked.some((l) => l.result.status === "unknown")) return false;
    for (const { tx, result } of looked) {
      await recordChainTx(ctx.db, { userId: ref.userId, operationId: ref.operationId, network: tx.network, hash: tx.hash, kind: tx.kind, status: result.status === "success" ? "succeeded" : "failed", now });
    }
    if (landed) {
      await settleSpend(ctx.db, { ...selector, from: ["unknown"] });
      return true;
    }
    const state = op ? readState(op) : null;
    const fee = looked.reduce((sum, l) => sum + (l.result.status === "failed" && l.result.rejected !== true && state ? chargedFeeOf(state, l.tx.hash) : 0n), 0n);
    if (fee > 0n) await settleFeeAndRelease(ctx, { id: ref.operationId, userId: ref.userId }, fee, ["unknown"], now);
    else await releaseExpiredUnknown(ctx.db, selector);
    return true;
  }

  // ── approval_status ─────────────────────────────────────────────────────

  function classify(op: Operation, a: CardApproval | null): { final: boolean; result: ToolResult } {
    if (a && (OPEN_APPROVAL_STATUSES as readonly string[]).includes(a.status)) {
      return { final: false, result: { status: "waiting", operation_id: op.id, tool: op.tool, approval_id: a.id, approval_status: a.status, expires_at: a.expiresAt } };
    }
    const stored = decidedResult(op.result);
    // The card closed by the owner or the clock speaks for the call, unless the call was decided another way first.
    if (a && (a.status === "rejected" || a.status === "expired") && (!stored || stored.status === a.status)) return { final: true, result: closedResult(op, a.status, a.id) };
    // Bridge: burned, the mint is still coming; worth waiting for.
    if (stored && op.status === "submitted") return { final: false, result: stored };
    if (stored) return { final: true, result: stored };
    return { final: false, result: unknownResult(op, [], a?.id ?? null, STILL_RUNNING_MESSAGE) };
  }

  return {
    async list(userId, opts = {}) {
      const rows = await listApprovals<ApprovalCard>(ctx.db, { userId, status: opts.status ?? null });
      return Promise.all(rows.map((a) => view(a)));
    },

    async get(userId, id) {
      const a = typeof id === "string" ? await getApproval<ApprovalCard>(ctx.db, userId, id) : null;
      return a ? view(a) : null;
    },

    async prepare(userId, id) {
      return driving(id, async () => prepareClaimed(await claim(userId, id)));
    },

    async submitSignatures(userId, id, signatures) {
      const seen = await requireApproval(userId, id);
      if (seen.status !== "awaiting_signature") throw stateError(seen.status);
      if (!Array.isArray(signatures) || signatures.length !== 1) {
        throw new PeraError("invalid_signatures", "Send exactly one signature per signing request.", {
          details: { expected: 1, got: Array.isArray(signatures) ? signatures.length : 0 },
        });
      }
      let signature: Uint8Array;
      try {
        signature = normaliseSignature(signatures[0] as string);
      } catch {
        throw new PeraError("bad_signature", "A signature must be 64 bytes, as base64 or hex.");
      }
      const seenHash = deliveredRequests(seen)[0]?.hashHex ?? null;
      return driving(id, async () => {
        // One delivery at a time per approval, against the approval and request as they are now: a
        // repeated or late delivery finds the step moved on and never resolves the next request.
        const s = await withKeyLock(`approvals:signatures:${id}`, async () => {
          const owner = await loadOwner(ctx, userId);
          const a = await requireApproval(userId, id);
          if (a.status !== "awaiting_signature") throw stateError(a.status);
          const current = sessions.get(id);
          if (!current || current.closed) {
            // The session that would submit is gone (a restart): the card goes back to pending.
            await backToPending(a, ["awaiting_signature"]);
            throw new PeraError("stale_card", "This card's signing session is gone (pera restarted). Prepare it again.");
          }
          const parked = current.parked;
          if (!parked) throw stateError(a.status);
          if (!verifySignature(owner.address, parked.hashHex, signature)) {
            if (seenHash !== null && seenHash.toLowerCase() !== parked.hashHex.toLowerCase() && verifySignature(owner.address, seenHash, signature)) {
              throw new PeraError("approval_state", "This signature is for a request the approval has moved past.", { details: { status: a.status } });
            }
            throw new PeraError("bad_signature", "The signature does not verify for the owner's key over the requested hash.");
          }
          // Kept at submitting: reconcile reads what was delivered.
          const moved = await transition(a, ["awaiting_signature"], "submitting", { signatureDeadline: null }, parked.hashHex);
          if (!moved) throw stateError((await getApproval(ctx.db, userId, id))?.status ?? a.status);
          current.parked = null;
          current.delivered += 1;
          parked.resolve(signature);
          return current;
        });
        const next = await advance(s, await nextEvent(s));
        return { ...(await view(await requireApproval(userId, id))), next };
      });
    },

    async reject(userId, id) {
      const a = await requireApproval(userId, id);
      const moved = await transition(a, ["pending", "awaiting_signature"], "rejected", { signing: null, signatureDeadline: null });
      if (!moved) throw stateError((await getApproval(ctx.db, userId, id))?.status ?? a.status);
      closeSession(id, new PeraError("approval_rejected", "The owner rejected this approval."));
      await releaseReserved(ctx, { id: a.operationId, userId });
      const op = await getOperation(ctx.db, userId, a.operationId);
      if (op) await closeOperation(op, "rejected", id);
      await resolvedEvent(a, op?.tool ?? a.card.tool, "rejected");
      return view(moved);
    },

    async status(caller: AgentCaller, ref, waitSeconds) {
      const userId = caller.userId;
      let operationId: string;
      let approvalId: string | null = null;
      if (typeof ref.approvalId === "string") {
        const a = await getApproval(ctx.db, userId, ref.approvalId);
        if (!a) throw new PeraError("approval_not_found", "No such approval.");
        operationId = a.operationId;
        approvalId = a.id;
      } else if (typeof ref.operationId === "string") {
        const op = await getOperation(ctx.db, userId, ref.operationId);
        if (!op) throw new PeraError("operation_not_found", "No such operation.");
        operationId = op.id;
      } else {
        throw new PeraError("invalid_request", "Give an approval_id or an operation_id.");
      }
      const seconds = Number.isFinite(waitSeconds) ? Math.min(MAX_STATUS_WAIT_SECONDS, Math.max(0, waitSeconds)) : 0;
      const hold = holdFor(seconds * 1000);
      let timeUp = !(seconds > 0);
      void hold.done.then(() => {
        timeUp = true;
      });
      try {
        for (;;) {
          // Listening before reading: a change in between still wakes the wait.
          const watch = watchOperation(operationId);
          try {
            const op = await getOperation(ctx.db, userId, operationId);
            if (!op) throw new PeraError("operation_not_found", "No such operation.");
            const a = approvalId ? await getApproval<ApprovalCard>(ctx.db, userId, approvalId) : await getApprovalByOperation<ApprovalCard>(ctx.db, userId, operationId);
            const answer = classify(op, a);
            if (answer.final || timeUp) return answer.result;
            await Promise.race([watch.changed, hold.done]);
          } finally {
            watch.cancel();
          }
        }
      } finally {
        hold.cancel();
      }
    },

    async reconcile() {
      for (const a of await listInFlightApprovals<ApprovalCard>(ctx.db)) {
        if (live.has(a.id)) continue;
        try {
          await driving(a.id, async () => {
            closeSession(a.id, new PeraError("approval_state", "Reconciled after a restart."));
            if (a.status === "submitting") await reconcileSubmitting(a);
            else await backToPending(a, [a.status]);
          });
        } catch (e) {
          ctx.log.error({ approvalId: a.id, err: errorMessage(e) }, "could not reconcile an approval");
        }
      }
      for (const op of await listOperationsByStatus(ctx.db, { statuses: ["received", "running"], limit: 1000 })) {
        try {
          await reconcileRunning(op);
        } catch (e) {
          ctx.log.error({ operationId: op.id, err: errorMessage(e) }, "could not reconcile an operation");
        }
      }
    },

    async expire() {
      const now = nowDate();
      let changed = 0;
      for (const a of await listExpiredApprovals<ApprovalCard>(ctx.db, now)) {
        try {
          if (await expireOne(a)) changed++;
        } catch (e) {
          ctx.log.error({ approvalId: a.id, err: errorMessage(e) }, "could not expire an approval");
        }
      }
      for (const a of await listApprovalsPastSignatureDeadline<ApprovalCard>(ctx.db, now)) {
        try {
          const moved = await transition(a, ["awaiting_signature"], "pending", { signing: null, signatureDeadline: null });
          if (!moved) continue;
          closeSession(a.id, new PeraError("signing_window_passed", "The signing window for this step passed; prepare the card again."));
          await releaseReserved(ctx, { id: a.operationId, userId: a.userId });
          changed++;
        } catch (e) {
          ctx.log.error({ approvalId: a.id, err: errorMessage(e) }, "could not reopen an approval past its signing window");
        }
      }
      // A card left submitting by a call that stopped halfway, with no run of this process on it: as after a restart.
      for (const a of await listIdleApprovals<ApprovalCard>(ctx.db, { status: "submitting", updatedBefore: new Date(now.getTime() - STUCK_SUBMITTING_MS) })) {
        if (live.has(a.id)) continue;
        try {
          const reconciled = await driving(a.id, async () => {
            const current = await getApproval<ApprovalCard>(ctx.db, a.userId, a.id);
            if (current?.status !== "submitting" || current.updatedAt !== a.updatedAt) return false;
            closeSession(a.id, new PeraError("approval_state", "Reconciled: no run was driving this approval."));
            await reconcileSubmitting(current);
            return true;
          });
          if (reconciled) changed++;
        } catch (e) {
          ctx.log.error({ approvalId: a.id, err: errorMessage(e) }, "could not reconcile an approval left submitting");
        }
      }
      // A card left preparing (a prepare whose own way back to pending failed): pending again, as after a restart.
      for (const a of await listIdleApprovals<ApprovalCard>(ctx.db, { status: "preparing", updatedBefore: new Date(now.getTime() - STUCK_SUBMITTING_MS) })) {
        if (live.has(a.id)) continue;
        try {
          const reopened = await driving(a.id, async () => {
            const current = await getApproval<ApprovalCard>(ctx.db, a.userId, a.id);
            if (current?.status !== "preparing" || current.updatedAt !== a.updatedAt) return false;
            closeSession(a.id, new PeraError("approval_state", "Reopened: no run was preparing this approval."));
            return (await backToPending(current, ["preparing"])) !== null;
          });
          if (reopened) changed++;
        } catch (e) {
          ctx.log.error({ approvalId: a.id, err: errorMessage(e) }, "could not reopen an approval left preparing");
        }
      }
      return changed;
    },

    async resolveUnknown() {
      let changed = 0;
      const handled = new Set<string>();
      for (const op of await listOperationsByStatus(ctx.db, { statuses: ["unknown"], limit: 1000 })) {
        try {
          if (await resolveUnknownOperation(op)) {
            changed++;
            handled.add(op.id);
          }
        } catch (e) {
          ctx.log.error({ operationId: op.id, err: errorMessage(e) }, "could not resolve an unknown operation");
        }
      }
      const pending = new Map<string, { userId: string; operationId: string; validUntil: number }>();
      for (const e of await listExpiredUnknownSpend(ctx.db, nowDate())) {
        if (handled.has(e.operationId)) continue;
        const until = e.validUntil === null ? 0 : Date.parse(e.validUntil);
        const seen = pending.get(e.operationId);
        if (!seen || until > seen.validUntil) pending.set(e.operationId, { userId: e.userId, operationId: e.operationId, validUntil: until });
      }
      for (const ref of pending.values()) {
        try {
          if (await resolveExpiredSpend(ref)) changed++;
        } catch (e) {
          ctx.log.error({ operationId: ref.operationId, err: errorMessage(e) }, "could not resolve unknown spend");
        }
      }
      return changed;
    },
  };
}
