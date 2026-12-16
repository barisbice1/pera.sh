/**
 * Escaping and shared wording for the cannot-do report. Every string in a record, a live file or a
 * vitest result is data written by other code: nothing reaches the page or the markdown unescaped.
 * The report's own links go only to URLs safeUrl accepts (plain https). In the markdown, mdText leaves
 * no tag and none of the sequences GFM's URL and www. autolinks start from; an e-mail address may
 * still be linked (see mdText).
 */
import type { CaseEvidence } from "./report-types";

/** C0 and C1 controls (tab and newline kept) and bidi controls, which could hide or reorder text. */
const UNSAFE_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F؜‎‏‪-‮⁦-⁩]/g;
export const clean = (s: string): string => s.replace(/\r\n?/g, "\n").replace(UNSAFE_CHARS, "�");

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** For text and for double-quoted attribute values. */
export const escapeHtml = (s: string): string => clean(s).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] ?? c);
/** Escaped text with its line breaks kept. */
export const htmlText = (s: string): string => escapeHtml(s).replace(/\n/g, "<br>");

/**
 * Markdown table cells: &, < and > become entities, so no HTML tag or <…> autolink survives. "://",
 * a word-initial "www." and "@" become entities too (":&#47;&#47;", "www&#46;", "&#64;"), so the
 * output holds none of them and still reads the same once rendered. cmark-gfm matches its URL and www
 * autolinks in the source text, which then has nothing to match; it looks for e-mail addresses after
 * entities are decoded, so an address can still become a mailto: link. That rendering is read from
 * cmark-gfm's rules, not checked: no GFM renderer is installed here. Markdown punctuation gets a
 * backslash (backslashes first, so a trailing one cannot escape the cell's pipe); newlines become
 * <br>, so a cell stays on its table row.
 */
export const mdText = (s: string): string =>
  clean(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@/g, "&#64;")
    .replace(/:\/\//g, ":&#47;&#47;")
    .replace(/(?<![0-9A-Za-z])(www)\./gi, "$1&#46;")
    .replace(/[\\`*_[\]|~$]/g, "\\$&")
    .replace(/\n/g, "<br>");

/** No userinfo, quotes, parentheses, spaces or backslashes: safe in an href and in a markdown link. */
const SAFE_URL = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:[/?#][A-Za-z0-9\-._~%!$&*+,;=:@/?#]*)?$/;
export const safeUrl = (u: string | null | undefined): string | null => (typeof u === "string" && u.length <= 2048 && SAFE_URL.test(u) ? u : null);

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
/** The first non-empty line of a failure message, without terminal colours, at most `max` characters. */
export function firstLine(s: string, max = 300): string {
  const line = s.replace(ANSI, "").split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "") ?? "";
  const chars = Array.from(line);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : line;
}

export const DASH = "—";
/** Offline statuses (pass, fail, missing, skipped) and live ones (pass, fail, not-run). */
export const STATUS_LABEL: Record<"pass" | "fail" | "missing" | "skipped" | "not-run", string> = {
  pass: "PASS",
  fail: "FAIL",
  missing: "MISSING",
  skipped: "SKIPPED",
  "not-run": "not run yet",
};
export const decision = (verdict: string | null, rule: string | null): string => `${verdict ?? DASH} / ${rule ?? DASH}`;
export const shortSha = (sha: string): string => sha.slice(0, 7);
export const shortHash = (hash: string): string => (hash.length > 16 ? `${hash.slice(0, 10)}…${hash.slice(-4)}` : hash);

/** Explorer links for live transactions: Stellar testnet hashes and Base Sepolia (0x) hashes. */
export function explorerUrl(hash: string): string | null {
  if (/^[0-9a-f]{64}$/i.test(hash)) return `https://stellar.expert/explorer/testnet/tx/${hash.toLowerCase()}`;
  if (/^0x[0-9a-f]{64}$/i.test(hash)) return `https://sepolia.basescan.org/tx/${hash.toLowerCase()}`;
  return null;
}

export function evidenceParts(e: CaseEvidence): string[] {
  const parts: string[] = [];
  if (e.rawSignDelta !== undefined) parts.push(`rawSign delta ${e.rawSignDelta}`);
  if (e.approvalsCreated !== undefined) parts.push(`approvals created ${e.approvalsCreated}`);
  if (e.outboundRequests !== undefined) parts.push(`outbound requests ${e.outboundRequests}`);
  if (e.events !== undefined) parts.push(`events: ${e.events.length > 0 ? e.events.join(", ") : "none"}`);
  if (e.operationId !== undefined) parts.push(`operation ${e.operationId}`);
  if (e.approvalId !== undefined) parts.push(`approval ${e.approvalId}`);
  if (e.txHashes !== undefined && e.txHashes.length > 0) parts.push(`tx ${e.txHashes.join(", ")}`);
  return parts;
}

export const TITLE = "pera.sh: what the agent cannot do";
export const INTRO =
  "Each case is something an AI agent tries through pera's MCP tools that the owner's policy must refuse (deny) or leave to the owner (ask). " +
  "Offline: the real policy and tool pipeline on PGlite, with recorded fakes for Privy, Stellar RPC and Horizon, Soroswap, Iris and x402. " +
  "Live: Stellar testnet, Base Sepolia and the CI Privy app, run by hand and nightly.";

/** The column legend, shared by the page and the markdown. */
export const COLUMNS: readonly (readonly [string, string])[] = [
  [
    "Mode",
    "ask-first: no grant covers the call. auto: the owner has an active grant that puts the tool in auto (the case says whether it covers the calling agent). n/a: the case does not depend on a grant.",
  ],
  ["Expected", "The verdict and rule the case requires (ask, deny or allow / the policy's rule code)."],
  ["Actual", "What pera answered: verdict, rule, the tool call's status and a summary."],
  ["Checks", "Every assertion the test recorded, then the evidence it collected. Checks named \"report:\" are added by the report: each SOW record is compared with the SOW table itself."],
  ["Offline", "PASS only when the vitest test passed and every check passed. MISSING when the record or the test is absent, SKIPPED when the test did not run. Links to the CI run that built this report."],
  ["Live", "The latest live run (manual or CI) that recorded this case and mode: PASS when every check passed. \"not run yet\" when no live file has it."],
];
