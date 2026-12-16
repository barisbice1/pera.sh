/**
 * Check results. Every check has a stable name (listed in evidence/README.md) and a short,
 * deterministic detail: no timings, no URLs with credentials, no raw upstream error text.
 */
import type { LinkEntry, RetiredDomain, TxEntry } from "./schema";

export const CHECK_NAMES = [
  "explorer",
  "exists",
  "successful",
  "date",
  "owner",
  "operation",
  "contract",
  "recipient",
  "route",
  "trustline",
  "grant_value",
  "grant_record",
  "grant_window",
  "burn",
  "iris",
  "registration",
  "message",
  "link",
  "retired",
] as const;
export type CheckName = (typeof CHECK_NAMES)[number];

/** skipped: the check needs the network and the run is --offline. */
export type CheckStatus = "pass" | "fail" | "skipped";

export interface CheckResult {
  name: CheckName;
  status: CheckStatus;
  detail: string;
}

export const pass = (name: CheckName, detail: string): CheckResult => ({ name, status: "pass", detail });
export const fail = (name: CheckName, detail: string): CheckResult => ({ name, status: "fail", detail });
export const skipped = (name: CheckName, detail: string): CheckResult => ({ name, status: "skipped", detail });
export const check = (name: CheckName, ok: boolean, okDetail: string, failDetail: string): CheckResult =>
  ok ? pass(name, okDetail) : fail(name, failDetail);

/**
 * Where a transaction's data came from: live from the chain, archived (Horizon no longer has it, its
 * latest ledger is below the stored one and its history starts after the transaction: a testnet
 * reset), stored (an --offline run), or missing.
 */
export type TxSource = "live" | "archived" | "stored" | "missing";

export interface TxResult {
  kind: "tx";
  entry: TxEntry;
  source: TxSource;
  checks: CheckResult[];
  /** True when evidence/tx/<hash>.json exists after the run. */
  stored: boolean;
}

export interface LinkResult {
  kind: "link";
  entry: LinkEntry;
  checks: CheckResult[];
}

export interface DomainResult {
  domain: RetiredDomain;
  checks: CheckResult[];
}

export interface EvidenceReport {
  offline: boolean;
  results: (TxResult | LinkResult)[];
  domains: DomainResult[];
}

export const failedChecks = (checks: readonly CheckResult[]): CheckResult[] => checks.filter((c) => c.status === "fail");

export function reportCounts(report: EvidenceReport): { checks: number; failed: number; skipped: number } {
  const all = [...report.results.flatMap((r) => r.checks), ...report.domains.flatMap((d) => d.checks)];
  return { checks: all.length, failed: all.filter((c) => c.status === "fail").length, skipped: all.filter((c) => c.status === "skipped").length };
}

export const reportOk = (report: EvidenceReport): boolean => reportCounts(report).failed === 0;

/** Short form of a hash for tables and details. */
export const shortHash = (hash: string): string => (hash.startsWith("0x") ? `${hash.slice(0, 10)}…` : `${hash.slice(0, 8)}…`);
