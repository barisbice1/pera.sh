/**
 * The tool pipeline (plan 5.3): parse → operations row (idempotent per token and client_request_id)
 * → request-phase policy → resolve → request-phase policy again → build step 0 → effects-phase
 * policy → deny | ask (approval card + SSE) | allow (reserve under the user's spend lock, then every
 * step signed by pera's signer and submitted). A denied call never reaches the owner: no approval
 * row and no event (D1.11). Policy and chain outcomes come back as a ToolResult; only malformed input
 * (invalid_request) and a missing wallet (wallet_missing) throw.
 */
import { PeraError, errorMessage, isPeraError, withAccountLock, type Tool } from "@pera/core";
import { OPEN_APPROVAL_STATUSES, createApproval, createOperation, getApprovalByOperation, getOperation, type Operation } from "@pera/db";
import { RULES, evaluate, type ChainState, type Decision, type JsonValue, type RequestFacts } from "@pera/policy";
import type { AppContext } from "../context";
import type { AgentCaller, ApprovalCard, BuiltStep, OwnerWallet, StepOutcome, StepSigner, ToolContext, ToolInputBase, ToolRegistry, ToolResult } from "../tools/types";
import { buildCard } from "./card";
import { loadGrant, loadOwner, loadPolicy, loadUsage, readChainState, type LoadedGrant } from "./loaders";
import {
  STILL_RUNNING_MESSAGE,
  decidedResult,
  deniedResult,
  emitSafe,
  evaluateAndReserve,
  failedResult,
  finishOperation,
  patchOperation,
  pendingResult,
  publicError,
  releaseReserved,
  runStep,
  saveState,
  stepEffects,
  unknownMessage,
  unknownResult,
  type ToolDef,
} from "./pipeline";
import { pipelineDeny } from "./pipeline-deny";
import type { ApprovalsService, EventsService, GrantsService, OperationState, OperationsService, SigningService } from "./types";

/**
 * tx_bad_seq at submit (or an identical envelope another call already holds): the step is rebuilt on
 * the fresh sequence and tried again at most this often (plan 5.3).
 */
export const MAX_BAD_SEQUENCE_RETRIES = 2;

/** zod issues as one line, the format /mcp uses for invalid_request. */
function issuesMessage(issues: ReadonlyArray<{ path: readonly PropertyKey[]; message: string }>): string {
  const text = issues.map((i) => (i.path.length ? `${i.path.map(String).join(".")}: ${i.message}` : i.message)).join("; ");
  return text || "The input does not match the tool's schema.";
}

type Verdicted = { verdict: "deny" | "ask" | "allow"; rule: string; reason: string };

/** Step `index`'s label as the tool names it, for a step that could not be built; null if unknown. */
function stepLabel(def: ToolDef, intent: JsonValue, index: number): string | null {
  try {
    return def.steps(intent)[index] ?? null;
  } catch {
    return null;
  }
}

/** One tool call in flight: what every stage after the operations row needs. */
interface Call {
  caller: AgentCaller;
  owner: OwnerWallet;
  def: ToolDef;
  op: Operation;
  tctx: ToolContext;
  /** Saved as operations.effects; recordStepOutcome updates it in place. */
  state: OperationState;
}

export function createOperationsService(
  ctx: AppContext,
  deps: { events: EventsService; grants: GrantsService; signing: SigningService; approvals: ApprovalsService; tools: ToolRegistry },
): OperationsService {
  const now = (): number => ctx.clock.now();

  /** The stored answer for a repeated client_request_id (plan 5.8). */
  async function replay(op: Operation): Promise<ToolResult> {
    const stored = decidedResult(op.result);
    if (stored) return stored;
    const approval = await getApprovalByOperation<ApprovalCard>(ctx.db, op.userId, op.id);
    if (approval && (OPEN_APPROVAL_STATUSES as readonly string[]).includes(approval.status)) {
      return pendingResult(ctx, op, approval, { rule: approval.card.rule ?? op.rule ?? "", reason: approval.card.ruleText ?? "" });
    }
    return unknownResult(op, [], approval?.id ?? null, STILL_RUNNING_MESSAGE);
  }

  /** Deny is recorded on the operation only: no approval, no event, nothing reserved (D1.11). */
  async function deny(call: Call, d: Verdicted): Promise<ToolResult> {
    const result = deniedResult(call.op, d);
    await releaseReserved(ctx, call.op);
    await patchOperation(ctx, call.op, { status: "denied", verdict: "deny", rule: d.rule, result });
    return result;
  }

  /**
   * An unexpected error after steps reached the network (or may have: an unknown outcome whose record
   * failed) says so, with their hashes in the result: the call must not be retried as a whole.
   */
  function cutOffError(e: unknown, outcomes: readonly StepOutcome[]): { code: string; message: string } {
    const error = publicError(e);
    const reached = isPeraError(e) ? 0 : outcomes.filter((o) => o.status !== "failed").length;
    if (reached === 0) return error;
    const steps = reached === 1 ? "1 step" : `${reached} steps`;
    return { ...error, message: `${error.message} ${steps} had already reached the network, or may have (see tx_hashes): do not retry this call.` };
  }

  /** Any error after the operations row exists: a failed result (PeraError code and message), never a throw. */
  async function fail(op: Operation, state: OperationState, e: unknown): Promise<ToolResult> {
    if (!isPeraError(e)) ctx.log.error({ operationId: op.id, tool: op.tool, err: errorMessage(e) }, "tool call failed");
    const result = failedResult(op, cutOffError(e, state.outcomes), state.outcomes);
    try {
      await releaseReserved(ctx, op);
      const updated = await patchOperation(ctx, op, { status: "failed", result }, ["received", "running"]);
      if (!updated) {
        // Decided meanwhile (no path does that today, but a decision is never overwritten).
        const current = await getOperation(ctx.db, op.userId, op.id);
        return decidedResult(current?.result) ?? result;
      }
    } catch (dbError) {
      ctx.log.error({ operationId: op.id, err: errorMessage(dbError) }, "could not record a failed tool call");
    }
    return result;
  }

  /** Phase "request": deny or continue; facts only, nothing built (plan 5.3 steps 3 and 4). */
  async function requestCheck(call: Call, facts: RequestFacts): Promise<Verdicted | null> {
    const d = evaluate({
      phase: "request",
      tool: call.op.tool,
      facts,
      owner: call.owner.address,
      policy: call.tctx.policy,
      grant: (await loadGrant(ctx, call.owner.userId))?.state ?? null,
      chain: null,
      caller: call.caller.tokenHash,
      usage: await loadUsage(ctx, call.owner.userId),
      now: now(),
      registry: ctx.registry,
    });
    return d.verdict === "deny" ? d : null;
  }

  /**
   * pera.grant read uncached when the grant is active (plan 5.3 step 5). A live grant whose record is
   * gone or holds another hash ends as record_removed, and the policy then asks. A failure to end it
   * is logged: the policy recomputes the hash itself and still refuses to allow.
   */
  async function chainFor(owner: OwnerWallet, grant: LoadedGrant | null): Promise<{ chain: ChainState | null; grant: LoadedGrant | null }> {
    if (!grant || grant.state.status !== "active") return { chain: null, grant };
    const chain = await readChainState(ctx, owner);
    const live = Date.parse(grant.state.rules.expiresAt) > now();
    if (!live || (chain.grantHash ?? "").toLowerCase() === grant.rulesHash.toLowerCase()) return { chain, grant };
    try {
      await deps.grants.end(owner.userId, grant.id, "record_removed");
      return { chain, grant: await loadGrant(ctx, owner.userId) };
    } catch (e) {
      ctx.log.error({ userId: owner.userId, grantId: grant.id, err: errorMessage(e) }, "could not end a grant whose record changed");
      return { chain, grant };
    }
  }

  /** Plan 5.3 step 7: the card, the approval (at most 10 open) and approval.requested. */
  async function ask(call: Call, intent: JsonValue, facts: RequestFacts, built: BuiltStep, d: Verdicted): Promise<ToolResult> {
    const card = buildCard({
      def: call.def,
      intent,
      facts,
      steps: [{ effects: built.effects, minOut: built.minOut ?? null, summary: built.summary, warnings: built.warnings }],
      decision: d,
      reason: call.op.reason,
      now: now(),
      owner: call.owner.address,
      registry: ctx.registry,
    });
    let approval;
    try {
      approval = await createApproval<ApprovalCard>(ctx.db, { userId: call.owner.userId, operationId: call.op.id, card, now: new Date(now()) });
    } catch (e) {
      if (isPeraError(e) && e.code === "too_many_pending") return deny(call, { verdict: "deny", rule: "too_many_pending", reason: RULES.too_many_pending.text });
      throw e;
    }
    await patchOperation(ctx, call.op, { status: "pending_approval", verdict: "ask", rule: d.rule, mode: "ask" });
    await emitSafe(ctx, deps.events, call.owner.userId, "approval.requested", { approvalId: approval.id, operationId: call.op.id, tool: call.op.tool, title: card.title });
    return pendingResult(ctx, call.op, approval, d);
  }

  /** The effects of `built` as step `index` after the steps already run, checked for allow and reserved (plan 5.3 step 8). */
  async function allowStep(call: Call, facts: RequestFacts, index: number, built: BuiltStep): Promise<Decision> {
    const { chain } = await chainFor(call.owner, await loadGrant(ctx, call.owner.userId));
    return evaluateAndReserve(ctx, {
      userId: call.owner.userId,
      operationId: call.op.id,
      owner: call.owner.address,
      tool: call.op.tool,
      facts,
      steps: [...call.state.steps.slice(0, index).map((e) => stepEffects(e)), stepEffects(built.effects, built.minOut)],
      caller: call.caller.tokenHash,
      grant: "load",
      chain,
      reserveOn: ["allow"],
    });
  }

  /**
   * A later step (or a rebuilt one) that is no longer allowed, or whose build was refused: the call
   * fails; what already landed stays (bridge: approved_only).
   */
  async function stepRefused(call: Call, index: number, label: string | null, d: Decision): Promise<ToolResult> {
    const result = failedResult(
      call.op,
      { code: "step_not_allowed", message: `Step ${index + 1}${label === null ? "" : ` (${label})`} is no longer allowed without the owner: ${d.reason}` },
      call.state.outcomes,
    );
    await releaseReserved(ctx, call.op);
    await patchOperation(ctx, call.op, { status: "failed", rule: d.rule, result });
    return result;
  }

  /**
   * pera's signer is gone (the signing service already ended the grant as signer_missing): deny with
   * signer_removed and free the reservation. When an earlier step is already on chain the result is
   * failed instead, so the assistant still gets the hashes of what landed.
   */
  async function signerRemoved(call: Call, e: PeraError): Promise<ToolResult> {
    await releaseReserved(ctx, call.op);
    const reason = RULES.signer_removed.text;
    if (call.state.outcomes.length === 0) {
      const result = deniedResult(call.op, { rule: "signer_removed", reason });
      await patchOperation(ctx, call.op, { status: "denied", verdict: "deny", rule: "signer_removed", result });
      return result;
    }
    const result = failedResult(call.op, { code: "signer_removed", message: `${reason} ${e.message}` }, call.state.outcomes);
    await patchOperation(ctx, call.op, { status: "failed", verdict: "deny", rule: "signer_removed", result });
    return result;
  }

  /** Runs one step under the owner's account lock: (re)build when asked, check, sign, submit, record. */
  async function attempt(
    call: Call,
    facts: RequestFacts,
    intent: JsonValue,
    index: number,
    current: BuiltStep | null,
    signer: StepSigner,
  ): Promise<{ outcome: StepOutcome; built: BuiltStep } | { refused: Decision; built: BuiltStep }> {
    return withAccountLock(call.owner.address, async () => {
      let built = current;
      if (!built) {
        built = await call.def.build(intent, index, call.state.outcomes.slice(0, index), call.tctx);
        const d = await allowStep(call, facts, index, built);
        if (d.verdict !== "allow") return { refused: d, built };
      }
      const outcome = await runStep({ ctx, events: deps.events, op: call.op, index, built, signer, state: call.state });
      return { outcome, built };
    });
  }

  /** Plan 5.3 step 8 after the reservation: every step with pera's signer, then finish. */
  async function runAuto(call: Call, intent: JsonValue, facts: RequestFacts, first: BuiltStep, d: Decision): Promise<ToolResult> {
    await patchOperation(ctx, call.op, { status: "running", verdict: "allow", rule: d.rule, mode: "auto" });
    const signer = deps.signing.autoSigner(call.owner, call.op.id);
    const count = Math.max(1, call.def.steps(intent).length);
    for (let index = 0; index < count; index++) {
      // Step 0 was built and checked before the reservation; later steps are built once the previous one landed.
      let current: BuiltStep | null = index === 0 ? first : null;
      let outcome: StepOutcome | null = null;
      for (let retries = 0; outcome === null; retries++) {
        let run;
        try {
          run = await attempt(call, facts, intent, index, current, signer);
        } catch (e) {
          if (isPeraError(e) && e.code === "signer_removed") return signerRemoved(call, e);
          // Refused before this step signed anything (plan 5.4, 5.5): the pay guard refused the payment's
          // own 402 read, or a route built what pera refuses to sign. With nothing of the call run yet,
          // the same deny as at the start; else the call fails with the rule, like a step the policy refused.
          const refused = pipelineDeny(e);
          if (refused) return call.state.outcomes.length === 0 ? deny(call, refused) : stepRefused(call, index, stepLabel(call.def, intent, index), refused);
          throw e;
        }
        if ("refused" in run) return stepRefused(call, index, run.built.label, run.refused);
        const badSequence = run.outcome.status === "failed" && run.outcome.badSequence === true;
        if (badSequence && retries < MAX_BAD_SEQUENCE_RETRIES) {
          ctx.log.info({ operationId: call.op.id, step: index, code: run.outcome.error?.code ?? null }, "stale build: rebuilding the step");
          current = null;
          continue;
        }
        outcome = run.outcome;
      }
      if (outcome.status === "unknown") {
        const result = unknownResult(call.op, call.state.outcomes, null, unknownMessage(call.state.outcomes));
        await patchOperation(ctx, call.op, { status: "unknown", result });
        return result;
      }
      if (outcome.status === "failed") {
        const error = outcome.error ?? { code: "step_failed", message: `Step ${index + 1} failed.` };
        const result = failedResult(call.op, error, call.state.outcomes);
        // tx_bad_seq after the last retry keeps its reservation until here.
        await releaseReserved(ctx, call.op);
        await patchOperation(ctx, call.op, { status: "failed", result });
        return result;
      }
    }
    return finishOperation({ ctx, events: deps.events, op: call.op, def: call.def, state: call.state, tctx: call.tctx, mode: "auto" });
  }

  /** Plan 5.3 steps 3-8 for a new operation. */
  async function decide(call: Call, input: ToolInputBase): Promise<ToolResult> {
    // 3. The input alone, before any outbound request.
    const early = await requestCheck(call, call.def.requestFacts(input, call.tctx));
    if (early) return deny(call, early);

    // 4. Read-only lookups, then the same check on what they found.
    let lookup: { intent: JsonValue; facts: RequestFacts };
    try {
      lookup = await call.def.resolve(input, call.tctx);
    } catch (e) {
      // The stage-0 deny of plan 5.4, in both modes, never a failure. The pay guard refused the URL:
      // plain http, credentials or a private address before anything was sent; a redirect after the
      // host answered, never followed. Or a swap route built a transaction pera refuses to sign.
      const refused = pipelineDeny(e);
      if (refused) return deny(call, refused);
      throw e;
    }
    const { intent, facts } = lookup;
    call.state.intent = intent;
    await saveState(ctx, call.op, call.state);
    const resolved = await requestCheck(call, facts);
    if (resolved) return deny(call, resolved);

    // 5. Step 0 against fresh chain state; pera.grant when a grant is active.
    let built: BuiltStep;
    try {
      built = await call.def.build(intent, 0, [], call.tctx);
    } catch (e) {
      // A swap may be quoted and built again here (stale XDR) and its trustline checked: the same deny.
      const refused = pipelineDeny(e);
      if (refused) return deny(call, refused);
      throw e;
    }
    const { chain, grant } = await chainFor(call.owner, await loadGrant(ctx, call.owner.userId));

    // 6. The effects decide.
    const steps = [stepEffects(built.effects, built.minOut)];
    call.state.steps = [built.effects];
    await saveState(ctx, call.op, call.state);
    const decision = evaluate({
      phase: "effects",
      tool: call.op.tool,
      facts,
      steps,
      owner: call.owner.address,
      policy: call.tctx.policy,
      grant: grant?.state ?? null,
      chain,
      caller: call.caller.tokenHash,
      usage: await loadUsage(ctx, call.owner.userId),
      now: now(),
      registry: ctx.registry,
    });
    if (decision.verdict === "deny") return deny(call, decision);
    if (decision.verdict === "ask") return ask(call, intent, facts, built, decision);

    // 8. Allow: once more under the spend lock with current usage, reserving every known outflow.
    const locked = await evaluateAndReserve(ctx, {
      userId: call.owner.userId,
      operationId: call.op.id,
      owner: call.owner.address,
      tool: call.op.tool,
      facts,
      steps,
      caller: call.caller.tokenHash,
      grant: "load",
      chain,
      reserveOn: ["allow"],
    });
    if (locked.verdict === "deny") return deny(call, locked);
    if (locked.verdict === "ask") return ask(call, intent, facts, built, locked);
    return runAuto(call, intent, facts, built, locked);
  }

  return {
    async runTool(caller: AgentCaller, tool: Tool, input: unknown): Promise<ToolResult> {
      // 1. The wallet, the tool and its input; nothing is recorded for malformed input.
      const owner = await loadOwner(ctx, caller.userId);
      const def = typeof tool === "string" && Object.hasOwn(deps.tools, tool) ? deps.tools[tool] : undefined;
      if (!def) throw new PeraError("invalid_request", `Unknown tool: ${String(tool)}.`);
      const parsed = def.input.safeParse(input);
      if (!parsed.success) throw new PeraError("invalid_request", issuesMessage(parsed.error.issues), { details: { issues: parsed.error.issues } });
      const { client_request_id: clientRequestId, ...request } = parsed.data as ToolInputBase & Record<string, unknown>;

      // 2. One row per call (deny included); a repeated client_request_id returns the first call's answer.
      const { operation: op, created } = await createOperation(ctx.db, {
        userId: caller.userId,
        tokenId: caller.tokenId,
        clientRequestId: clientRequestId ?? null,
        tool,
        request,
        reason: parsed.data.reason,
        now: new Date(now()),
      });
      if (!created) return replay(op);

      const state: OperationState = { intent: null, steps: [], outcomes: [] };
      try {
        const policy = await loadPolicy(ctx, caller.userId);
        const tctx: ToolContext = { app: ctx, owner, operationId: op.id, policy, signal: new AbortController().signal };
        return await decide({ caller, owner, def, op, tctx, state }, parsed.data);
      } catch (e) {
        return fail(op, state, e);
      }
    },
  };
}
