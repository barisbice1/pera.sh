/**
 * Ask mode (plan 5.5, D1.12-D1.14): the owner's cards. A card waits without a reservation; prepare
 * rebuilds what went stale, compares it with the card, checks the policy under the user's spend lock
 * with current usage and reserves; then a signing session runs the step's execute() with a signer
 * that parks every request on the approval until the owner's browser sends a signature that verifies
 * for the owner's key. pera's own key is never used on this path. Transitions follow
 * APPROVAL_TRANSITIONS (packages/db) exactly; every one wakes approval_status.
 *
 * Signing sessions live in this process only. After a restart reconcile() puts unfinished cards back
 * to pending, and looks submitted transactions up on chain.
 */
import { PeraError, errorMessage, withKeyLock } from "@pera/core";
import {
  OPEN_APPROVAL_STATUSES,
  getApproval,
  getApprovalByOperation,
  getOperation,
  listApprovals,
  listApprovalsPastSignatureDeadline,
  listChainTxs,
  listExpiredApprovals,
  listExpiredUnknownSpend,
  listInFlightApprovals,
  listOperationsByStatus,
  markSpendUnknown,
  recordChainTx,
  releaseExpiredUnknown,
  releaseSpend,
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
import { normaliseSignature, verifySignature } from "@pera/stellar/pure";
import type { AppContext } from "../context";
import type { AgentCaller, ApprovalCard, BuiltStep, SigningRequest, StepOutcome, StepSigner, ToolContext, ToolRegistry, ToolResult } from "../tools/types";
import { buildCard, cardMovedValue, compareCards, type CardStep } from "./card";
import { loadOwner } from "./loaders";
import {
  STILL_RUNNING_MESSAGE,
  announceSucceeded,
  closedResult,
  decidedResult,
  deniedResult,
  effectsValidUntilMs,
  emitSafe,
  evaluateAndReserve,
  failedResult,
  finishOperation,
  holdFor,
  isoOrNull,
  lookedUpOutcome,
  notifyOperation,
  patchOperation,
  readState,
  recordStepOutcome,
  releaseReserved,
  runStep,
  saveState,
  stepEffects,
  toolContextFor,
  unknownResult,
  watchOperation,
  type ToolDef,
} from "./pipeline";
import { checkSigningRequest } from "./signing-request";
import type { ApprovalView, ApprovalsService, EventsService, OperationState, PrepareResult } from "./types";

/** approval_status waits at most this long (plan 5.8). */
export const MAX_STATUS_WAIT_SECONDS = 50;

/** Approvals a user may have between prepare and the end of submission: one (plan 5.3 sequence rule). */
const IN_FLIGHT: readonly ApprovalStatus[] = ["preparing", "awaiting_signature", "submitting"];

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

  /** CAS on the approval (APPROVAL_TRANSITIONS); wakes approval_status when it moved. */
  async function transition(ref: ApprovalRef, from: readonly ApprovalStatus[], to: ApprovalStatus, patch?: ApprovalPatch<ApprovalCard>): Promise<CardApproval | null> {
    const moved = await transitionApproval<ApprovalCard>(ctx.db, { id: ref.id, userId: ref.userId, from, to, ...(patch ? { patch } : {}), now: nowDate() });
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
    return {
      id: a.id,
      operationId: a.operationId,
      tool: op?.tool ?? a.card.tool,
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

  /** The latest transaction of the operation whose outcome is not recorded yet (signed, maybe sent). */
  async function openChainTx(op: Pick<Operation, "id" | "userId">): Promise<ChainTx | null> {
    const txs = await listChainTxs(ctx.db, op.userId, op.id);
    return txs.filter((t) => t.status === "pending" || t.status === "submitted" || t.status === "unknown").at(-1) ?? null;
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
    await patchOperation(ctx, op, { status: "unknown", result: unknownResult(op, state.outcomes, ref.id) });
    await resolvedEvent(ref, op.tool, "unknown");
  }

  async function finishApproval(ref: ApprovalRef, op: Operation, def: ToolDef, state: OperationState): Promise<void> {
    const result = await finishOperation({ ctx, events: deps.events, op, def, state, tctx: await toolContextFor(ctx, op), mode: "ask", approvalId: ref.id, announce: false });
    await transition(ref, ["submitting"], "succeeded", { signing: null, signatureDeadline: null });
    await resolvedEvent(ref, op.tool, "succeeded");
    await announceSucceeded(ctx, deps.events, op, result);
  }

  /**
   * After step `step` ended with `outcome` (already recorded), from submitting: tx_bad_seq → pending
   * (the owner prepares again); failed / unknown → decided; succeeded → the end, or "next" when another
   * step follows (the caller builds it, or leaves it for the next prepare).
   */
  async function concludeStep(ref: ApprovalRef, op: Operation, state: OperationState, step: number, outcome: StepOutcome): Promise<"next" | "stop"> {
    if (outcome.status === "failed" && outcome.badSequence) {
      await backToPending(ref, ["submitting"]);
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
    runStep({ ctx, events: deps.events, op: p.op, index: p.step, built: p.built, signer: askSigner(s), state: p.state }).then(
      (outcome) => push(s, { kind: "done", outcome }),
      (error: unknown) => push(s, { kind: "error", error }),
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

  /** Builds and checks step `step` once the previous one landed, and starts its session; null when the approval went elsewhere. */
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
      built = await def.build(state.intent, step, state.outcomes.slice(0, step), tctx);
      decision = await checkAndReserve(op, tctx.owner.address, a.card.facts, state, step, built);
    } catch (e) {
      // The earlier steps are on chain; the owner can prepare this one again.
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
          const validUntil = isoOrNull(s.built.staleAt ?? effectsValidUntilMs(s.built.effects));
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

  /** pending → preparing under the user's lock: one approval in flight per user, an expired card is closed. */
  async function claim(userId: string, id: string): Promise<CardApproval> {
    return withKeyLock(`approvals:${userId}`, async () => {
      const a = await requireApproval(userId, id);
      if (a.status !== "pending") throw stateError(a.status);
      if (Date.parse(a.expiresAt) <= ctx.clock.now()) {
        await expireOne(a);
        throw stateError("expired");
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
    if (state.outcomes.length > 0) {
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
    try {
      op = await requireOperation(a);
      def = toolFor(op.tool);
      state = readState(op);
      tctx = await toolContextFor(ctx, op, abort.signal);
      if (step === 0) {
        // A fresh 402 offer or quote: what the owner signs is built now, not when the card was opened.
        ({ intent, facts } = await def.resolve(op.request, tctx));
        built = await def.build(intent, 0, [], tctx);
      } else {
        intent = state.intent;
        facts = a.card.facts;
        built = await def.build(intent, step, state.outcomes.slice(0, step), tctx);
      }
    } catch (e) {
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
      await backToPending(a, ["preparing", "awaiting_signature"]);
      throw ev.error;
    }
    // The step ended without asking for a signature: record it through the same path as a signed one.
    await transition(a, ["preparing"], "awaiting_signature", { card });
    await transition(a, ["awaiting_signature"], "submitting");
    await advance(s, ev);
    return { approval: await view(await requireApproval(a.userId, a.id)), refreshed: false };
  }

  // ── expiry ──────────────────────────────────────────────────────────────

  async function expireOne(a: CardApproval): Promise<boolean> {
    const moved = await transition(a, ["pending", "awaiting_signature"], "expired", { signing: null, signatureDeadline: null });
    if (!moved) return false;
    closeSession(a.id, new PeraError("approval_expired", "The approval expired before the owner signed."));
    await releaseReserved(ctx, { id: a.operationId, userId: a.userId });
    const op = await getOperation(ctx.db, a.userId, a.operationId);
    if (op) await patchOperation(ctx, op, { status: "expired", result: closedResult(op, "expired", a.id) });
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

  /** A card a previous process left in submitting: the step's transaction decides. */
  async function reconcileSubmitting(a: CardApproval): Promise<void> {
    const op = await requireOperation(a);
    const state = readState(op);
    const tx = await openChainTx(op);
    if (!tx) {
      const delivered = Array.isArray(a.signing) ? (a.signing as SigningRequest[]) : [];
      if (delivered.length > 0 && delivered.every((r) => r.kind === "tx")) {
        // The runner records a transaction before the tool sees its signature: none recorded, none sent.
        await backToPending(a, ["submitting"]);
        return;
      }
      // An authorization or message signature reached the tool; whether it was used cannot be known.
      const validUntil = isoOrNull(effectsValidUntilMs(effectsOfStep(a, state, a.step)));
      await markSpendUnknown(ctx.db, { userId: a.userId, operationId: op.id, validUntil, now: nowDate() });
      await unknownApproval(a, op, state);
      return;
    }
    const outcome = await lookedUpOutcome(ctx, { op, def: toolOrNull(op.tool), state, index: a.step, tx }, await ctx.stellar.lookup(tx.hash));
    const step = { label: tx.kind, effects: effectsOfStep(a, state, a.step), staleAt: null };
    await recordStepOutcome({ ctx, events: deps.events, op, index: a.step, step, state }, outcome);
    // A later step needs a fresh build: the owner prepares it.
    if ((await concludeStep(a, op, state, a.step, outcome)) === "next") await backToPending(a, ["submitting"], { step: a.step + 1 });
  }

  /** An auto call (or one not decided yet) that a restart interrupted. */
  async function reconcileRunning(op: Operation): Promise<void> {
    const state = readState(op);
    const index = state.outcomes.length;
    const tx = await openChainTx(op);
    if (!tx && state.signedArtefact?.index === index) {
      // An authorization or message signature reached the tool (an x402 payment header may have left): unknown, still counted.
      const validUntil = isoOrNull(effectsValidUntilMs(state.steps[index]));
      await markSpendUnknown(ctx.db, { userId: op.userId, operationId: op.id, validUntil, now: nowDate() });
      const message = "pera restarted after this step signed an authorization; it may have been used. Do not retry: check approval_status later.";
      await patchOperation(ctx, op, { status: "unknown", result: unknownResult(op, state.outcomes, null, message) });
      return;
    }
    if (!tx) {
      await releaseReserved(ctx, op);
      const error = { code: "interrupted", message: "pera restarted before this step signed anything; nothing was sent for it." };
      await patchOperation(ctx, op, { status: "failed", result: failedResult(op, error, state.outcomes) }, [op.status]);
      return;
    }
    const outcome = await lookedUpOutcome(ctx, { op, def: toolOrNull(op.tool), state, index, tx }, await ctx.stellar.lookup(tx.hash));
    await recordStepOutcome({ ctx, events: deps.events, op, index, step: { label: tx.kind, effects: effectsOfStep(null, state, index), staleAt: null }, state }, outcome);
    if (outcome.status === "unknown") {
      await patchOperation(ctx, op, { status: "unknown", result: unknownResult(op, state.outcomes) });
      return;
    }
    if (outcome.status === "failed") {
      await patchOperation(ctx, op, { status: "failed", result: failedResult(op, outcome.error ?? { code: "step_failed", message: "The step failed." }, state.outcomes) });
      return;
    }
    const def = toolFor(op.tool);
    if (index + 1 >= stepCount(def, state)) {
      await finishOperation({ ctx, events: deps.events, op, def, state, tctx: await toolContextFor(ctx, op), mode: "auto" });
      return;
    }
    await releaseReserved(ctx, op);
    const error = { code: "interrupted", message: `pera restarted after step ${index + 1} landed; the steps after it did not run.` };
    await patchOperation(ctx, op, { status: "failed", result: failedResult(op, error, state.outcomes) });
  }

  // ── unknown outcomes ────────────────────────────────────────────────────

  /** An operation whose outcome was unknown: its transaction is looked up once. */
  async function resolveUnknownOperation(op: Operation): Promise<boolean> {
    const tx = await openChainTx(op);
    // An authorization entry, message or x402 payment: its fate stays unknown (plan 5.2).
    if (!tx) return false;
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
        await releaseSpend(ctx.db, { ...selector, from: ["unknown", "reserved"] });
        await patchOperation(ctx, op, { status: "failed", result: failedResult(op, outcome.error ?? { code: "tx_failed", message: "The transaction failed." }, state.outcomes, approvalId) }, ["unknown"]);
        return true;
      }
      const def = toolFor(op.tool);
      if (index + 1 >= stepCount(def, state)) {
        // An approval in unknown stays unknown (terminal); approval_status reads this result.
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
      } else {
        await settleSpend(ctx.db, { ...selector, from: ["unknown"] });
        await releaseReserved(ctx, op);
        const error = { code: "interrupted", message: `Step ${index + 1} landed after all, but the steps after it never ran.` };
        await patchOperation(ctx, op, { status: "failed", result: failedResult(op, error, state.outcomes, approvalId) }, ["unknown"]);
      }
      return true;
    }
    // Not found: once the transaction can no longer land, it never will.
    const until = effectsValidUntilMs(state.steps[index]);
    if (until === null || until > now.getTime()) return false;
    await releaseExpiredUnknown(ctx.db, selector);
    await recordChainTx(ctx.db, { userId: op.userId, operationId: op.id, network: tx.network, hash: tx.hash, kind: tx.kind, status: "failed", now });
    const error = { code: "not_on_chain", message: "The transaction did not reach the network before it expired; nothing was spent." };
    await patchOperation(ctx, op, { status: "failed", result: failedResult(op, error, state.outcomes.slice(0, index), approvalId) }, ["unknown"]);
    return true;
  }

  /** Spend still counted as unknown past its validUntil (artefacts pera signed and did not send). */
  async function resolveExpiredSpend(ref: { userId: string; operationId: string }): Promise<boolean> {
    const now = nowDate();
    const selector = { ...ref, now };
    const open = (await listChainTxs(ctx.db, ref.userId, ref.operationId)).filter((t) => t.status === "pending" || t.status === "submitted" || t.status === "unknown");
    if (open.length === 0) {
      // Not a transaction (authorization entry, message, x402 payment): it stays spent (plan 5.2).
      await settleSpend(ctx.db, { ...selector, from: ["unknown"] });
      return true;
    }
    let landed = false;
    for (const t of open) {
      const looked = await ctx.stellar.lookup(t.hash);
      landed ||= looked.status === "success";
      await recordChainTx(ctx.db, { userId: ref.userId, operationId: ref.operationId, network: t.network, hash: t.hash, kind: t.kind, status: looked.status === "success" ? "succeeded" : "failed", now });
    }
    if (landed) await settleSpend(ctx.db, { ...selector, from: ["unknown"] });
    else await releaseExpiredUnknown(ctx.db, selector);
    return true;
  }

  // ── approval_status ─────────────────────────────────────────────────────

  function classify(op: Operation, a: CardApproval | null): { final: boolean; result: ToolResult } {
    if (a && (OPEN_APPROVAL_STATUSES as readonly string[]).includes(a.status)) {
      return { final: false, result: { status: "waiting", operation_id: op.id, tool: op.tool, approval_id: a.id, approval_status: a.status, expires_at: a.expiresAt } };
    }
    if (a && (a.status === "rejected" || a.status === "expired")) return { final: true, result: closedResult(op, a.status, a.id) };
    const stored = decidedResult(op.result);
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
      return prepareClaimed(await claim(userId, id));
    },

    async submitSignatures(userId, id, signatures) {
      const a = await requireApproval(userId, id);
      if (a.status !== "awaiting_signature") throw stateError(a.status);
      const s = sessions.get(id);
      const parked = s && !s.closed ? s.parked : null;
      if (!s || !parked) {
        // The session that would submit is gone (a restart): the card goes back to pending.
        await backToPending(a, ["awaiting_signature"]);
        throw new PeraError("stale_card", "This card's signing session is gone (pera restarted). Prepare it again.");
      }
      if (!Array.isArray(signatures) || signatures.length !== 1) {
        throw new PeraError("invalid_signatures", "Send exactly one signature per signing request.", {
          details: { expected: 1, got: Array.isArray(signatures) ? signatures.length : 0 },
        });
      }
      const owner = await loadOwner(ctx, userId);
      let signature: Uint8Array;
      try {
        signature = normaliseSignature(signatures[0] as string);
      } catch {
        throw new PeraError("bad_signature", "A signature must be 64 bytes, as base64 or hex.");
      }
      if (!verifySignature(owner.address, parked.hashHex, signature)) {
        throw new PeraError("bad_signature", "The signature does not verify for the owner's key over the requested hash.");
      }
      // Kept at submitting: reconcile reads what was delivered.
      const moved = await transition(a, ["awaiting_signature"], "submitting", { signatureDeadline: null });
      if (!moved) throw stateError((await getApproval(ctx.db, userId, id))?.status ?? a.status);
      s.parked = null;
      s.delivered += 1;
      parked.resolve(signature);
      const next = await advance(s, await nextEvent(s));
      return { ...(await view(await requireApproval(userId, id))), next };
    },

    async reject(userId, id) {
      const a = await requireApproval(userId, id);
      const moved = await transition(a, ["pending", "awaiting_signature"], "rejected", { signing: null, signatureDeadline: null });
      if (!moved) throw stateError((await getApproval(ctx.db, userId, id))?.status ?? a.status);
      closeSession(id, new PeraError("approval_rejected", "The owner rejected this approval."));
      await releaseReserved(ctx, { id: a.operationId, userId });
      const op = await getOperation(ctx.db, userId, a.operationId);
      if (op) await patchOperation(ctx, op, { status: "rejected", result: closedResult(op, "rejected", id) });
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
        try {
          closeSession(a.id, new PeraError("approval_state", "Reconciled after a restart."));
          if (a.status === "submitting") await reconcileSubmitting(a);
          else await backToPending(a, [a.status]);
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
      const pending = new Map<string, { userId: string; operationId: string }>();
      for (const e of await listExpiredUnknownSpend(ctx.db, nowDate())) {
        if (!handled.has(e.operationId)) pending.set(e.operationId, { userId: e.userId, operationId: e.operationId });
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
