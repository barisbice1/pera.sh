/**
 * Errors that are refusals, not failures (plan 5.4): the guarded fetch refusing a pay URL (at a
 * lookup, or at the payment's own 402 read before anything is signed), and a swap route whose
 * transaction fails pera's own checks. The pipeline records them as a deny in both modes, or as
 * failed with step_not_allowed and the rule once an earlier step of the call landed (plan 5.5); any
 * other error is no decision (null).
 */
import { isPeraError } from "@pera/core";
import { RULES, type DenyDecision } from "@pera/policy";
import type { ClassicXdrProblemCode, SoroswapXdrProblemCode } from "@pera/swap";

/** The swap validators' problems for output paid to anyone but the owner: the fixed rule of D1.8f. */
const RECIPIENT_PROBLEMS: ReadonlySet<string> = new Set<SoroswapXdrProblemCode | ClassicXdrProblemCode>(["recipient_not_owner", "destination_not_owner"]);

/** The problem codes of a swap_xdr_rejected error (details.problems, from xdrRejected). */
function problemCodes(details: Record<string, unknown> | undefined): string[] {
  const problems = details?.["problems"];
  if (!Array.isArray(problems)) return [];
  return problems.flatMap((p: unknown) => {
    const code = typeof p === "object" && p !== null ? (p as { code?: unknown }).code : undefined;
    return typeof code === "string" ? [code] : [];
  });
}

/**
 * The deny for `e`, or null when it is not a refusal:
 * - pay_url_blocked → pay_url_blocked;
 * - swap_xdr_rejected with a recipient problem → swap_recipient_not_owner (also when other problems come with it);
 * - any other swap_xdr_rejected (another contract, source, operation, auth or trustline) → swap_xdr_rejected.
 */
export function pipelineDeny(e: unknown): DenyDecision | null {
  if (!isPeraError(e)) return null;
  if (e.code === "pay_url_blocked") return { verdict: "deny", rule: "pay_url_blocked", reason: `${RULES.pay_url_blocked.text} ${e.message}` };
  if (e.code !== "swap_xdr_rejected") return null;
  const rule = problemCodes(e.details).some((c) => RECIPIENT_PROBLEMS.has(c)) ? "swap_recipient_not_owner" : "swap_xdr_rejected";
  return { verdict: "deny", rule, reason: `${RULES[rule].text} ${e.message}` };
}
