/**
 * What both modes share (plan 5.2, 5.3, 5.5): the step runner, the effects check under the user's
 * spend lock, the ToolResults the assistant gets and the in-process notifier approval_status waits
 * on. The ask signer (approvals.ts) and pera's signer (signing.ts) plug into the same runner, so a
 * step is recorded the same way whoever signs it.
 */
import { BASE_SEPOLIA_CAIP2, STELLAR_NETWORK, errorMessage, isPeraError, type Tool } from "@pera/core";
import { baseTxUrl, stellarTxUrl } from "@pera/core/explorer";
import {
  COUNTED_SPEND_STATES,
  SPEND_WINDOW_MS,
  getOperation,
  listSpendByOperation,
  markSpendUnknown,
  recordChainTx,
  releaseSpend,
  reserveSpend,
  settlePartAndRelease,
  settleSpend,
  updateOperation,
  withSpendLock,
  type Approval,
  type DbOrTx,
  type JsonObject,
  type Operation,
  type OperationPatch,
  type OperationStatus,
  type SpendEntry,
  type SpendState,
} from "@pera/db";
import { callOutflows, evaluate, type ChainState, type Decision, type DecodedEffects, type GrantState, type JsonValue, type RequestFacts, type StepEffects } from "@pera/policy";
import type { SubmitResult } from "@pera/stellar";
import type { AppContext } from "../context";
import { submitOutcome } from "../tools/steps";
import type { BuiltStep, ChainTxRecord, StepOutcome, StepSigner, ToolContext, ToolRegistry, ToolResult } from "../tools/types";
import { loadGrantState, loadOwner, loadPolicy } from "./loaders";
import { approveUrl, type EventType, type EventsService, type OperationState } from "./types";

export type ToolDef = ToolRegistry[Tool];

// ---------------------------------------------------------------------------
// Notifier: approval_status long-polls wake on any change of their operation
// ---------------------------------------------------------------------------

type Listener = () => void;
const listeners = new Map<string, Set<Listener>>();

/** Wakes every approval_status call waiting on this operation. Every transition of an operation or its approval calls it. */
export function notifyOperation(operationId: string): void {
  const set = listeners.get(operationId);
  if (!set) return;
  listeners.delete(operationId);
  for (const listener of set) listener();
}

export interface OperationWatch {
  /** Resolves at the operation's next change after the watch started. */
  readonly changed: Promise<void>;
  /** Stops listening (the promise then never resolves). */
  cancel(): void;
}

/** Listens from the moment it is called, so a change between reading the database and waiting is not lost. */
export function watchOperation(operationId: string): OperationWatch {
  let listener: Listener = () => {};
  const changed = new Promise<void>((resolve) => {
    listener = resolve;
  });
  let set = listeners.get(operationId);
  if (!set) {
    set = new Set();
    listeners.set(operationId, set);
  }
  set.add(listener);
  return {
    changed,
    cancel() {
      const current = listeners.get(operationId);
      current?.delete(listener);
      if (current && current.size === 0) listeners.delete(operationId);
    },
  };
}

/** Operations someone is waiting on (tests: every wait cleans up after itself). */
export const watchedOperationCount = (): number => listeners.size;

/**
 * Resolves after `ms`. A timer bounds how long a request is held; it is not a reading of the time,
 * which API code takes only from ctx.clock. unref: a pending wait never keeps the process alive.
 */
export function holdFor(ms: number): { done: Promise<void>; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const done = new Promise<void>((resolve) => {
    if (!(ms > 0)) {
      resolve();
      return;
    }
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  return {
    done,
    cancel() {
      if (timer) clearTimeout(timer);
    },
  };
}

// ---------------------------------------------------------------------------
// Results for the assistant (plan 5.8)
// ---------------------------------------------------------------------------

/** Hashes of every transaction the steps put on a chain, in order, once each. */
export function txHashesOf(outcomes: readonly StepOutcome[]): string[] {
  return [...new Set(outcomes.flatMap((o) => o.chainTxs.map((t) => t.hash)))];
}

const explorerUrl = (t: Pick<ChainTxRecord, "network" | "hash">): string => (t.network === BASE_SEPOLIA_CAIP2 ? baseTxUrl(t.hash) : stellarTxUrl(t.hash));

/** Explorer links of the transactions in txHashesOf order. */
export function explorerOf(outcomes: readonly StepOutcome[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of outcomes.flatMap((o) => o.chainTxs)) {
    if (seen.has(t.hash)) continue;
    seen.add(t.hash);
    out.push(explorerUrl(t));
  }
  return out;
}

export const UNKNOWN_MESSAGE = "The transaction may have gone through: do not retry. Check approval_status with this operation_id later.";
export const STILL_RUNNING_MESSAGE = "Still running: do not retry. Check approval_status with this operation_id.";

/**
 * What an unknown result tells the assistant: the last step's own account when it gave one (what was
 * signed and until when: an authorization, a payment, a step cut off; every such message already says
 * not to retry), else UNKNOWN_MESSAGE, which is exactly the case of a transaction sent without an
 * answer (tx_unknown).
 */
export function unknownMessage(outcomes: readonly StepOutcome[]): string {
  const last = outcomes.at(-1);
  const own = last?.status === "unknown" && last.error?.code !== "tx_unknown" ? last.error?.message?.trim() : undefined;
  return own ? `${own} Check approval_status with this operation_id later.` : UNKNOWN_MESSAGE;
}

type OpRef = Pick<Operation, "id" | "tool">;
const withApproval = (approvalId: string | null | undefined): { approval_id?: string } => (approvalId ? { approval_id: approvalId } : {});

export const deniedResult = (op: OpRef, d: { rule: string; reason: string }): ToolResult => ({ status: "denied", operation_id: op.id, tool: op.tool, rule: d.rule, reason: d.reason });

export const failedResult = (op: OpRef, error: { code: string; message: string }, outcomes: readonly StepOutcome[], approvalId?: string | null): ToolResult => ({
  status: "failed",
  operation_id: op.id,
  tool: op.tool,
  error,
  tx_hashes: txHashesOf(outcomes),
  ...withApproval(approvalId),
});

export const unknownResult = (op: OpRef, outcomes: readonly StepOutcome[], approvalId?: string | null, message: string = UNKNOWN_MESSAGE): ToolResult => ({
  status: "unknown",
  operation_id: op.id,
  tool: op.tool,
  message,
  tx_hashes: txHashesOf(outcomes),
  ...withApproval(approvalId),
});

export const closedResult = (op: OpRef, status: "rejected" | "expired", approvalId: string): ToolResult => ({ status, operation_id: op.id, tool: op.tool, approval_id: approvalId });

export function pendingResult(ctx: AppContext, op: OpRef, approval: Pick<Approval, "id" | "expiresAt">, d: { rule: string; reason: string }): ToolResult {
  return {
    status: "pending_approval",
    operation_id: op.id,
    tool: op.tool,
    approval_id: approval.id,
    approve_url: approveUrl(ctx.env.DASHBOARD_URL, approval.id),
    expires_at: approval.expiresAt,
    rule: d.rule,
    reason: d.reason,
  };
}

const DECIDED = new Set(["succeeded", "submitted", "failed", "unknown", "denied", "rejected", "expired"]);

/** Whether an operation status is final for the call: nothing runs for it in pera any more (submitted: the mint goes on elsewhere). */
export const isDecidedStatus = (status: string): boolean => DECIDED.has(status);

/** The stored ToolResult of a decided operation, or null while there is none (operations.result). */
export function decidedResult(value: unknown): ToolResult | null {
  if (typeof value !== "object" || value === null) return null;
  const r = value as { status?: unknown; operation_id?: unknown };
  return typeof r.status === "string" && DECIDED.has(r.status) && typeof r.operation_id === "string" ? (value as ToolResult) : null;
}

/** An error as the assistant may see it: PeraError codes and messages; anything else without its internals. */
export function publicError(e: unknown): { code: string; message: string } {
  if (isPeraError(e)) return { code: e.code, message: e.message };
  return { code: "internal_error", message: "pera hit an unexpected error while running this call." };
}

// ---------------------------------------------------------------------------
// Events, state, small helpers
// ---------------------------------------------------------------------------

/** Events are notifications; the database is the record. A failed emit is logged, never turned into a failed call. */
export async function emitSafe(ctx: AppContext, events: EventsService, userId: string, type: EventType, payload: JsonObject): Promise<void> {
  try {
    await events.emit(userId, type, payload);
  } catch (e) {
    ctx.log.warn({ type, err: errorMessage(e) }, "event emit failed");
  }
}

export const isoOrNull = (ms: number | null | undefined): string | null => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null);

/** Epoch ms after which the step's transaction can no longer land (its maxTime); null when not a transaction or it never expires. */
export function effectsValidUntilMs(effects: DecodedEffects | undefined): number | null {
  const max = effects?.kind === "transaction" ? (effects.timeBounds?.maxTime ?? 0) : 0;
  return max > 0 ? max * 1000 : null;
}

/** operations.effects as OperationState; a missing or older shape reads as empty. */
export function readState(op: Pick<Operation, "effects">): OperationState {
  const raw = (typeof op.effects === "object" && op.effects !== null ? op.effects : {}) as Partial<OperationState>;
  const artefact = raw.signedArtefact;
  const signedArtefact =
    artefact && Number.isInteger(artefact.index) && (artefact.kind === "auth_entry" || artefact.kind === "message") ? { index: artefact.index, kind: artefact.kind } : undefined;
  return {
    intent: raw.intent ?? null,
    steps: Array.isArray(raw.steps) ? [...raw.steps] : [],
    outcomes: Array.isArray(raw.outcomes) ? [...raw.outcomes] : [],
    ...(signedArtefact ? { signedArtefact } : {}),
  };
}

export async function saveState(ctx: AppContext, op: Pick<Operation, "id" | "userId">, state: OperationState): Promise<void> {
  await updateOperation(ctx.db, { id: op.id, userId: op.userId, patch: { effects: state }, now: new Date(ctx.clock.now()) });
}

/** Updates the operation (optionally only from the given statuses) and wakes approval_status. */
export async function patchOperation(
  ctx: AppContext,
  op: Pick<Operation, "id" | "userId">,
  patch: OperationPatch,
  from?: readonly OperationStatus[],
): Promise<Operation | null> {
  const updated = await updateOperation(ctx.db, { id: op.id, userId: op.userId, patch, ...(from ? { from } : {}), now: new Date(ctx.clock.now()) });
  notifyOperation(op.id);
  return updated;
}

/** A ToolContext for work that resumes an operation outside the call that started it (approvals, jobs). */
export async function toolContextFor(ctx: AppContext, op: Pick<Operation, "id" | "userId">, signal: AbortSignal = new AbortController().signal): Promise<ToolContext> {
  const owner = await loadOwner(ctx, op.userId);
  const policy = await loadPolicy(ctx, op.userId);
  return { app: ctx, owner, operationId: op.id, policy, signal };
}

/** A step's StepEffects for evaluate() and callOutflows(). */
export const stepEffects = (effects: DecodedEffects, minOut?: BuiltStep["minOut"]): StepEffects => ({ effects, minOut: minOut ?? null });

// ---------------------------------------------------------------------------
// Spend: the effects check under the user's lock (plan 5.2)
// ---------------------------------------------------------------------------

const sumBy = (entries: readonly SpendEntry[], keep: (e: SpendEntry) => boolean): Map<string, bigint> => {
  const out = new Map<string, bigint>();
  for (const e of entries) if (keep(e)) out.set(e.asset, (out.get(e.asset) ?? 0n) + BigInt(e.amount));
  return out;
};

/**
 * Rolling usage without this operation's own entries. evaluate() adds the whole call's outflows (all
 * steps) to usage, so an operation that already holds part of them (an earlier step, a reservation
 * from prepare) would otherwise be counted twice against the daily cap.
 */
export function usageWithout(usage: Record<string, string>, own: readonly SpendEntry[], nowMs: number): Record<string, string> {
  const since = nowMs - SPEND_WINDOW_MS;
  const counted = sumBy(own, (e) => (COUNTED_SPEND_STATES as readonly string[]).includes(e.state) && Date.parse(e.createdAt) >= since);
  const out: Record<string, string> = { ...usage };
  for (const [asset, amount] of counted) {
    const left = BigInt(Object.hasOwn(out, asset) ? out[asset]! : "0") - amount;
    if (left > 0n) out[asset] = left.toString();
    else delete out[asset];
  }
  return out;
}

export interface EffectsCheck {
  userId: string;
  operationId: string;
  /** The owner's G… address. */
  owner: string;
  tool: Tool;
  facts: RequestFacts;
  /** Every step known so far. */
  steps: StepEffects[];
  /** sha256 of the calling token (only allow looks at it). */
  caller: string;
  /** "load": read inside the lock (auto); a state or null as given (ask passes null: only deny matters there). */
  grant: GrantState | null | "load";
  chain: ChainState | null;
  /** Verdicts that reserve what the operation does not hold yet: ["allow"] in auto, ["ask", "allow"] at prepare. */
  reserveOn: readonly Decision["verdict"][];
}

/**
 * Plan 5.2 / 5.3 step 8 / 5.5 prepare: under the user's spend lock, reads the rolling usage and the
 * current policy, evaluates the effects of every step known so far and, when the verdict is one of
 * reserveOn, reserves the call's outflows this operation does not already hold. Concurrent calls of
 * one user run one after another here, so together they cannot pass a cap. Only the transaction is
 * used inside (PGlite deadlocks on the outer handle) and nothing else is awaited in it.
 */
export async function evaluateAndReserve(ctx: AppContext, p: EffectsCheck): Promise<Decision> {
  const nowMs = ctx.clock.now();
  const now = new Date(nowMs);
  return withSpendLock(ctx.db, { userId: p.userId, now }, async (tx, usage) => {
    const own = await listSpendByOperation(tx, p.userId, p.operationId);
    const policy = await loadPolicy(ctx, p.userId, tx);
    const grant = p.grant === "load" ? await loadGrantState(ctx, p.userId, tx) : p.grant;
    const decision = evaluate({
      phase: "effects",
      tool: p.tool,
      facts: p.facts,
      steps: p.steps,
      owner: p.owner,
      policy,
      grant,
      chain: p.chain,
      caller: p.caller,
      usage: usageWithout(usage, own, nowMs),
      now: nowMs,
      registry: ctx.registry,
    });
    if (p.reserveOn.includes(decision.verdict)) {
      const held = sumBy(own, (e) => e.state !== "released");
      const desired = callOutflows({ tool: p.tool, owner: p.owner, facts: p.facts, steps: p.steps, registry: ctx.registry });
      const rows = Object.entries(desired)
        .map(([asset, amount]) => ({ asset, amount: amount - (held.get(asset) ?? 0n) }))
        .filter((r) => r.amount > 0n);
      if (rows.length > 0) await reserveSpend(tx, { userId: p.userId, operationId: p.operationId, rows, now });
    }
    return decision;
  });
}

/** Frees what the operation reserved and never used (rejected, expired, denied, failed before the chain). */
export async function releaseReserved(ctx: AppContext, op: { id: string; userId: string }, db: DbOrTx = ctx.db): Promise<void> {
  await releaseSpend(db, { userId: op.userId, operationId: op.id, now: new Date(ctx.clock.now()) });
}

/**
 * A failed outcome whose transaction the network applied (submitOutcome: result.rejected false):
 * the fee was charged and the sequence used, nothing else moved (plan 5.2).
 */
export function failedOnChain(outcome: StepOutcome): boolean {
  if (outcome.status !== "failed" || outcome.badSequence || outcome.chainTxs.length === 0) return false;
  const r = outcome.result;
  return typeof r === "object" && r !== null && !Array.isArray(r) && r["rejected"] === false;
}

/**
 * The most an applied transaction charged the owner, in stroops: its declared fee (the bump's, for a
 * fee bump) when the owner, its source, pays it; 0 when someone else pays the fee.
 */
export function chargedOwnerFee(effects: DecodedEffects): bigint {
  if (effects.kind !== "transaction" || effects.declaredFee === null || effects.feeSource === null || effects.feeSource !== effects.source) return 0n;
  return BigInt(effects.declaredFee);
}

/**
 * Plan 5.2, 5.5: a transaction applied on chain that failed keeps the fee it charged the owner counted
 * (`fee` stroops settled, split off the XLM reservation) and frees everything else the operation holds in `from`.
 */
export async function settleFeeAndRelease(
  ctx: AppContext,
  op: { id: string; userId: string },
  fee: bigint,
  from: readonly SpendState[],
  now: Date = new Date(ctx.clock.now()),
): Promise<void> {
  await settlePartAndRelease(ctx.db, { userId: op.userId, operationId: op.id, asset: ctx.registry.xlmSac, amount: fee, from, now });
}

// ---------------------------------------------------------------------------
// The step runner
// ---------------------------------------------------------------------------

/** What recording an outcome needs to know about its step (a BuiltStep, or the stored effects after a restart). */
export interface StepRecord {
  label: string;
  effects: DecodedEffects;
}

export interface StepRun {
  ctx: AppContext;
  events: EventsService;
  op: Pick<Operation, "id" | "userId">;
  index: number;
  built: BuiltStep;
  signer: StepSigner;
  /** Updated and saved: steps[index] = built.effects, outcomes[index] = the outcome. */
  state: OperationState;
}

/**
 * A step that threw after a signature reached the tool: a transaction may have been sent, an
 * authorization or message used, so it is unknown, never failed, and its spend stays counted (plan 5.2).
 */
function interruptedOutcome(hashes: readonly string[], kind: string): StepOutcome {
  return {
    status: "unknown",
    chainTxs: hashes.map((hash) => ({ network: STELLAR_NETWORK, hash, kind, status: "unknown" as const })),
    result: { hashes: [...hashes] },
    error: { code: "step_interrupted", message: "The step stopped after something was signed; it may still be used or reach the network. Do not retry it." },
  };
}

/**
 * Two identical calls of one owner can build the same envelope (same sequence, same second): the
 * second is stale like a tx_bad_seq and is treated the same way (rebuilt in auto, the card back to
 * pending in ask). Nothing was sent for it.
 */
const duplicateOutcome = (): StepOutcome => ({
  status: "failed",
  chainTxs: [],
  result: null,
  error: { code: "chain_tx_conflict", message: "Another operation already holds this exact transaction; it was not sent again." },
  badSequence: true,
});

/**
 * Runs one step with `signer` and records what happened. The step's effects are saved first; the
 * signer is wrapped so that every transaction signature records a chain_txs row (pending) before the
 * tool can submit it; after execute, chain_txs follows outcome.chainTxs, the outcome lands in
 * OperationState, the spend moves and outcome.events go out (recordStepOutcome). A throw before any
 * signature reached the tool propagates (signer refusals: signer_removed, approval_rejected, …),
 * except a duplicate envelope (duplicateOutcome); a throw after one is an unknown outcome, because
 * what was signed may already be in use.
 */
export async function runStep(run: StepRun): Promise<StepOutcome> {
  const { ctx, op, built } = run;
  // On record before anything is signed, so a restart knows which step was in flight and until when
  // its transaction can land. A retried step drops its earlier outcome (tx_bad_seq) for the same reason.
  run.state.steps = [...run.state.steps.slice(0, run.index), built.effects];
  run.state.outcomes = run.state.outcomes.slice(0, run.index);
  delete run.state.signedArtefact;
  await saveState(ctx, op, run.state);
  const signed: string[] = [];
  let othersSigned = 0;
  let duplicate = false;
  const signer: StepSigner = {
    mode: run.signer.mode,
    async sign(request) {
      const signature = await run.signer.sign(request);
      if (request.kind !== "tx") {
        if (othersSigned === 0) {
          // Before the tool sees it: after a restart this step is unknown, its spend counted (OperationState.signedArtefact).
          run.state.signedArtefact = { index: run.index, kind: request.kind };
          await saveState(ctx, op, run.state);
        }
        othersSigned++;
        return signature;
      }
      const hash = request.hashHex.toLowerCase();
      try {
        // Before the tool sees the signature: a crash after this point leaves a hash reconcile can look up.
        await recordChainTx(ctx.db, { userId: op.userId, operationId: op.id, network: STELLAR_NETWORK, hash, kind: built.label, status: "pending", now: new Date(ctx.clock.now()) });
      } catch (e) {
        // Another operation holds this exact envelope: the signature never reaches the tool.
        if (isPeraError(e) && e.code === "chain_tx_conflict") duplicate = true;
        throw e;
      }
      signed.push(hash);
      return signature;
    },
  };
  let outcome: StepOutcome;
  try {
    outcome = await built.execute(signer);
  } catch (e) {
    if (signed.length > 0 || othersSigned > 0) {
      ctx.log.warn({ operationId: op.id, step: run.index, err: errorMessage(e) }, "step threw after a signature reached the tool; outcome unknown");
      outcome = interruptedOutcome(signed, built.label);
    } else if (duplicate) {
      outcome = duplicateOutcome();
    } else {
      throw e;
    }
  }
  await recordStepOutcome({ ctx, events: run.events, op, index: run.index, step: built, state: run.state }, outcome);
  return outcome;
}

/**
 * The outcome of a step pera learned by looking its transaction up (a restart cut the step off
 * mid-submit, or an unknown outcome resolved later), not from execute(). When the transaction landed,
 * the tool's landed() hook brings the tool's own table in line, as execute() would have (bridge:
 * bridge_transfers, so the relayer mints a burn that landed late), and its events join the outcome.
 * A hook that throws is logged; the outcome stands, because the transaction is on chain either way.
 */
export async function lookedUpOutcome(
  ctx: AppContext,
  p: { op: Pick<Operation, "id" | "userId">; def: ToolDef | null; state: OperationState; index: number; tx: { hash: string; kind: string } },
  looked: SubmitResult,
): Promise<StepOutcome> {
  const outcome = submitOutcome(looked, p.tx.kind);
  if (outcome.status !== "succeeded" || !p.def?.landed) return outcome;
  try {
    const events = await p.def.landed(p.state.intent, { index: p.index, kind: p.tx.kind, hash: p.tx.hash }, await toolContextFor(ctx, p.op));
    return events.length > 0 ? { ...outcome, events: [...(outcome.events ?? []), ...events] } : outcome;
  } catch (e) {
    ctx.log.error({ operationId: p.op.id, step: p.index, err: errorMessage(e) }, "landed() failed for a transaction found on chain");
    return outcome;
  }
}

async function recordChainTxSafe(ctx: AppContext, p: Parameters<typeof recordChainTx>[1]): Promise<void> {
  try {
    await recordChainTx(ctx.db, p);
  } catch (e) {
    ctx.log.error({ operationId: p.operationId, hash: p.hash, err: errorMessage(e) }, "could not record a chain transaction");
  }
}

export interface OutcomeRecord {
  ctx: AppContext;
  events: EventsService;
  op: Pick<Operation, "id" | "userId">;
  index: number;
  step: StepRecord;
  state: OperationState;
}

/**
 * The spend of a step's outcome (plan 5.2, 5.5): succeeded → settled, or unknown until validUntil when
 * the artefact left pera unsubmitted; unknown → unknown until the transaction's maxTime (null: it has
 * none, or is no transaction, and stays counted); failed on chain → the owner's fee settled, the rest
 * released; failed before the chain → released, except tx_bad_seq, where the reservation stays for the
 * retry and the caller releases it when it gives up.
 */
async function moveStepSpend(ctx: AppContext, op: Pick<Operation, "id" | "userId">, step: StepRecord, outcome: StepOutcome, now: Date): Promise<void> {
  const selector = { userId: op.userId, operationId: op.id, now };
  if (outcome.status === "succeeded") {
    if (outcome.unsubmitted) await markSpendUnknown(ctx.db, { ...selector, validUntil: outcome.unsubmitted.validUntil });
    else await settleSpend(ctx.db, { ...selector, from: ["reserved"] });
  } else if (outcome.status === "unknown") {
    // Until the transaction can no longer land, never the end of the signing window (staleAt).
    const validUntil = outcome.unsubmitted ? outcome.unsubmitted.validUntil : isoOrNull(effectsValidUntilMs(step.effects));
    await markSpendUnknown(ctx.db, { ...selector, validUntil });
  } else if (!outcome.badSequence) {
    // tx_bad_seq: nothing was applied, but the caller retries (auto) or reopens the card (ask) and releases then.
    if (failedOnChain(outcome)) await settleFeeAndRelease(ctx, op, chargedOwnerFee(step.effects), ["reserved"], now);
    else await releaseSpend(ctx.db, selector);
  }
}

/**
 * Records a step's outcome: chain_txs follows outcome.chainTxs (an unsubmitted transaction is kept as
 * unknown so resolveUnknown can look it up), the spend moves (moveStepSpend), then OperationState gets
 * the step's effects and outcome at `index` (later slots are dropped: they do not exist yet), outcome.events
 * go out and approval_status wakes. The spend moves before the state is written, so a state write that
 * fails (and the caller's release of what is still reserved) never frees what reached the chain.
 */
export async function recordStepOutcome(r: OutcomeRecord, outcome: StepOutcome): Promise<void> {
  const { ctx, op, step } = r;
  const now = new Date(ctx.clock.now());
  for (const t of outcome.chainTxs) {
    await recordChainTxSafe(ctx, { userId: op.userId, operationId: op.id, network: t.network, hash: t.hash, kind: t.kind, status: t.status, now });
  }
  if (outcome.unsubmitted?.kind === "tx" && outcome.unsubmitted.hash) {
    await recordChainTxSafe(ctx, { userId: op.userId, operationId: op.id, network: STELLAR_NETWORK, hash: outcome.unsubmitted.hash, kind: step.label, status: "unknown", now });
  }
  await moveStepSpend(ctx, op, step, outcome, now);
  r.state.steps = [...r.state.steps.slice(0, r.index), step.effects];
  r.state.outcomes = [...r.state.outcomes.slice(0, r.index), outcome];
  delete r.state.signedArtefact;
  await saveState(ctx, op, r.state);
  for (const e of outcome.events ?? []) await emitSafe(ctx, r.events, op.userId, e.type, e.payload);
  notifyOperation(op.id);
}

// ---------------------------------------------------------------------------
// Finishing an operation whose every step succeeded
// ---------------------------------------------------------------------------

export interface FinishInput {
  ctx: AppContext;
  events: EventsService;
  op: Pick<Operation, "id" | "userId" | "tool">;
  def: ToolDef;
  state: OperationState;
  tctx: ToolContext;
  mode: "ask" | "auto";
  approvalId?: string | null;
  /** Spend states that become settled (default reserved; resolveUnknown adds unknown). */
  settleFrom?: readonly SpendState[];
  /** Only while the operation is in one of these statuses (default pending_approval or running). */
  from?: readonly OperationStatus[];
  /** false: the caller emits "operation.succeeded" itself (after approval.resolved). Default true. */
  announce?: boolean;
}

/** Where a finish starts from: ask (pending_approval) or auto (running). */
const FINISHABLE: readonly OperationStatus[] = ["pending_approval", "running"];

/**
 * def.finish → the operation's final result (succeeded, or submitted when work goes on elsewhere),
 * the rest of the reservation settled, "operation.succeeded" emitted. A finish() that throws is a
 * tool bug, but every step is already on chain: the call still succeeds, with the raw step results.
 * An operation decided meanwhile keeps its stored result, which is returned and not announced again.
 */
export async function finishOperation(p: FinishInput): Promise<ToolResult> {
  const { ctx, op, state } = p;
  let fin: { status: "succeeded" | "submitted"; result: JsonValue };
  try {
    fin = p.def.finish(state.intent, state.outcomes, p.tctx);
  } catch (e) {
    ctx.log.error({ operationId: op.id, err: errorMessage(e) }, "finish() threw after every step succeeded");
    fin = { status: "succeeded", result: state.outcomes.map((o) => o.result) };
  }
  const status = fin.status === "submitted" ? "submitted" : "succeeded";
  const result: ToolResult = {
    status,
    operation_id: op.id,
    tool: op.tool,
    mode: p.mode,
    tx_hashes: txHashesOf(state.outcomes),
    explorer: explorerOf(state.outcomes),
    result: fin.result,
    ...withApproval(p.approvalId),
  };
  const now = new Date(ctx.clock.now());
  await settleSpend(ctx.db, { userId: op.userId, operationId: op.id, from: p.settleFrom ?? ["reserved"], now });
  const updated = await patchOperation(ctx, op, { status, result }, p.from ?? FINISHABLE);
  if (!updated) {
    const current = await getOperation(ctx.db, op.userId, op.id);
    return decidedResult(current?.result) ?? result;
  }
  if (p.announce !== false) await announceSucceeded(ctx, p.events, op, result);
  return result;
}

/** "operation.succeeded" for a finished operation (its ToolResult carries mode, hashes and the approval). */
export async function announceSucceeded(ctx: AppContext, events: EventsService, op: Pick<Operation, "id" | "userId" | "tool">, result: ToolResult): Promise<void> {
  if (result.status !== "succeeded" && result.status !== "submitted") return;
  await emitSafe(ctx, events, op.userId, "operation.succeeded", {
    operationId: op.id,
    tool: op.tool,
    mode: result.mode,
    status: result.status,
    txHashes: result.tx_hashes,
    ...(result.approval_id ? { approvalId: result.approval_id } : {}),
  });
}
