import { RULES, type RuleCode } from "@pera/policy";
import { USDC, XLM_SAC } from "@pera/core/constants";

import type { Operation, Tool } from "./api";

export { USDC, XLM_SAC };

export const ASSETS = [
  { id: USDC.sac as string, code: "USDC" },
  { id: XLM_SAC as string, code: "XLM" },
];
export const assetCode = (id: string) => ASSETS.find((a) => a.id === id)?.code ?? short(id);

export const short = (s: string, n = 4) => (s.length <= n * 2 + 3 ? s : `${s.slice(0, n)}…${s.slice(-n)}`);

/** Stroops to a decimal string with thousands separators, at most `max` decimals. */
export function amount(stroops: string | null | undefined, max = 7): string {
  if (stroops == null) return "0";
  const neg = stroops.startsWith("-");
  const s = stroops.replace("-", "").padStart(8, "0");
  const whole = s.slice(0, -7).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = s.slice(-7).slice(0, max).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

export const num = (stroops: string | null | undefined) => Number(stroops ?? 0) / 1e7;

/** "1.5" to stroops, or null when it is not an amount. */
export function stroops(s: string): string | null {
  const m = /^(\d{1,12})(?:\.(\d{0,7}))?$/.exec(s.trim().replace(/,/g, ""));
  if (!m) return null;
  return BigInt(m[1]! + (m[2] ?? "").padEnd(7, "0")).toString();
}

/** What a card asks for, without the route a swap takes: that is a detail, and the findings name it. */
export const titleOf = (c: { title: string }) => c.title.replace(/ \((?:classic|soroswap)\)$/i, "");

export const TOOL_NAME: Record<Tool, string> = { pay: "Pay", swap: "Swap", bridge: "Bridge", sign: "Sign", write: "Contract call" };
export const TOOL_TEXT: Record<Tool, string> = {
  pay: "Pay for a link in USDC",
  swap: "Trade XLM and USDC, back to this wallet",
  bridge: "Send USDC to your address on Base",
  sign: "Sign a transaction or message",
  write: "Call a contract on your list",
};

export function ago(iso: string, now = Date.now()): string {
  const s = Math.round((now - Date.parse(iso)) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

export function until(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((Date.parse(iso) - now) / 1000));
  if (s >= 86400 * 2) return `${Math.round(s / 86400)} days`;
  if (s >= 3600 * 2) return `${Math.round(s / 3600)} hours`;
  if (s >= 60) return `${Math.floor(s / 60)} min`;
  return `${s} s`;
}

export const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long" });
export const clock = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** What became of a request, in plain words. */
export function outcome(o: Operation): string {
  if (o.verdict === "deny") return "Turned back by your rules";
  switch (o.status) {
    case "pending_approval":
    case "pending":
      return "Waiting for you";
    case "succeeded":
      return o.mode === "auto" ? "Passed on its own" : "You approved it";
    case "submitted":
      return "Sent, not confirmed yet";
    case "rejected":
      return "You rejected it";
    case "expired":
      return "Ran out of time";
    case "failed":
      return "Did not go through";
    case "unknown":
      return "Outcome not known yet";
    default:
      return "In progress";
  }
}

// pera's rule texts speak about "the owner". On this side of the screen that is you.
const TO_YOU: Partial<Record<RuleCode, string>> = {
  no_grant: "Auto mode is off, so every request asks you.",
  grant_expired: "Auto mode has run out, so every request asks you again.",
  grant_ended: "Auto mode has ended, so every request asks you again.",
  grant_record_mismatch: "The auto mode record on your account does not match the rules you signed.",
  agent_not_in_grant: "Auto mode does not cover this assistant.",
  tool_not_auto: "You did not let this tool run without asking.",
  grant_rules_violation: "It is outside the rules you signed for auto mode.",
  asset_without_cap: "Something would leave your wallet that has no cap.",
  call_not_allowed: "It would authorize a contract call that is not on your lists.",
  creditor_not_allowed: "Money would reach an address that is not on your lists.",
  op_not_auto: "It contains a step that always needs you.",
  slippage_too_high: "The price may slip more than 5%, which always needs you.",
  write_allowlist: "This contract is not on your list.",
  pay_allowlist: "Neither this site nor whoever gets the money is on your lists.",
  "cap.per_call": "It is more than you allow in one call.",
  "cap.daily": "It would go over what you allow in 24 hours.",
  too_many_pending: "Too many requests are already waiting for you.",
  bridge_destination_missing: "You have not signed for a bridge address yet.",
  bridge_destination_mismatch: "The bridge may only lead to the address you signed for.",
  swap_recipient_not_owner: "A swap may only pay out to your own wallet.",
  signer_removed: "You took pera's key off, so auto mode has ended.",
};

/** The rule in words for the owner, with pera's detail (which host, which contract) kept. */
export function ruleWords(rule: RuleCode, text?: string): string {
  const base = RULES[rule]?.text ?? "";
  const mine = TO_YOU[rule];
  if (!mine) return text ?? base;
  const detail = text?.startsWith(base) ? text.slice(base.length).trim() : "";
  return detail && RULES[rule].verdict === "deny" ? `${mine} ${detail}` : mine;
}
