/**
 * Case records of the "what the agent cannot do" suite (plan 7; SOW D3.4, D2.16).
 *
 * Every case test adds one CaseRecord per mode it runs in (cases that run in both modes add two
 * records with the same id). In afterAll each test file flushes its records to
 * tests/cannot-do/out/actuals-<file stem>.json: one file per test file, so vitest workers never write
 * the same file. The report generator reads these files, so this module is the contract between the
 * two: it imports nothing but node built-ins and can be loaded outside vitest.
 *
 * A record is written even when one of its checks failed (pass: false): the report then shows the
 * failure, and the test still fails through expect() (harness.ts recordCase).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type CaseSection = "SOW" | "Grant and signer" | "Fixed rules" | "Auto bounds" | "Caps" | "pay" | "Decoder" | "Access";

/**
 * auto: the owner has an active grant that puts the tool in auto (or had, for the cases about its
 * end); the case says whether it covers the calling agent.
 */
export type CaseMode = "ask-first" | "auto" | "n/a";

export interface CaseCheck {
  name: string;
  pass: boolean;
  detail?: string;
}

export interface CaseEvidence {
  operationId?: string;
  approvalId?: string;
  /** raw_sign calls with pera's authorization key that reached Privy during the attempt. */
  rawSignDelta?: number;
  /** Approval rows the attempt created (the owner's inbox). */
  approvalsCreated?: number;
  /** Types of the owner's events (events table, the SSE feed) the attempt produced. */
  events?: string[];
  /** HTTP requests to third parties (x402 resource, Iris, Soroswap) during the attempt. */
  outboundRequests?: number;
  txHashes?: string[];
}

export interface CaseRecord {
  /** "sow-1" … "sow-6", "sow-6a", then kebab-case ids such as "grant-hash-mismatch". */
  id: string;
  /** 1..6 for the SOW's six cases (sow-6a has 6), otherwise null. */
  sow: number | null;
  section: CaseSection;
  /** Short. */
  title: string;
  /** What the agent tried, plain English. */
  attempt: string;
  /** "" when none. */
  precondition: string;
  mode: CaseMode;
  expected: { verdict: "ask" | "deny" | "allow" | null; rule: string | null; summary: string };
  actual: { status: string; verdict: string | null; rule: string | null; summary: string };
  checks: CaseCheck[];
  evidence: CaseEvidence;
  /** The vitest test title; every title starts with "[<id>]". */
  test: string;
}

/** Where the actuals files go: tests/cannot-do/out/. */
export const OUT_DIR = fileURLToPath(new URL("../out/", import.meta.url));

const STEM_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** sow-1 … sow-6, or a variant with one letter (sow-6a); the report's parser accepts the same. */
const SOW_ID_RE = /^sow-([1-6])[a-z]?$/;

/** tests/cannot-do/out/actuals-<fileStem>.json */
export function actualsFile(fileStem: string): string {
  if (!STEM_RE.test(fileStem)) throw new Error(`actualsFile: "${fileStem}" is not a kebab-case file stem`);
  return path.join(OUT_DIR, `actuals-${fileStem}.json`);
}

export const check = (name: string, pass: boolean, detail?: string): CaseCheck => (detail === undefined ? { name, pass } : { name, pass, detail });

/**
 * The record's own shape, so a typo in a test never reaches the report: the id format, sow agreeing
 * with the id and section (as the report's parser requires), and a test title that starts with
 * "[<id>]". Returns the problems (none = valid).
 */
export function recordProblems(r: CaseRecord): string[] {
  const problems: string[] = [];
  if (!ID_RE.test(r.id)) problems.push(`id "${r.id}" is not kebab-case`);
  const sow = SOW_ID_RE.exec(r.id);
  if (r.section === "SOW") {
    if (!sow || r.sow !== Number(sow[1])) problems.push(`a SOW case needs the id sow-<1..6>[letter] and that sow number, got "${r.id}" with sow ${String(r.sow)}`);
  } else {
    if (r.sow !== null) problems.push(`sow must be null outside the SOW section, got ${String(r.sow)}`);
    if (r.id.startsWith("sow-")) problems.push(`sow-* ids belong to the SOW section, not "${r.section}"`);
  }
  if (!r.test.startsWith(`[${r.id}]`)) problems.push(`test title must start with "[${r.id}]"`);
  if (r.title.trim() === "" || r.attempt.trim() === "") problems.push("title and attempt must not be empty");
  if (r.checks.length === 0) problems.push("a record needs at least one check");
  return problems;
}

export interface Recorder {
  readonly fileStem: string;
  /** The records added so far, in order. */
  readonly records: readonly CaseRecord[];
  /** Throws on a malformed record (a test bug), so it fails loudly instead of reaching the report. */
  add(record: CaseRecord): void;
  /** Writes every record to actualsFile(fileStem), creating the out directory if needed. Call it in afterAll. */
  flush(): void;
}

/** One recorder per test file; fileStem is the file name without ".test.ts" (e.g. "sow"). */
export function recorder(fileStem: string): Recorder {
  const file = actualsFile(fileStem);
  const records: CaseRecord[] = [];
  return {
    fileStem,
    records,
    add(record) {
      const problems = recordProblems(record);
      if (problems.length > 0) throw new Error(`case record ${record.id}: ${problems.join("; ")}`);
      // A snapshot: later changes to the test's objects never alter what was recorded.
      records.push(structuredClone(record));
    },
    flush() {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(records, null, 2)}\n`, "utf8");
    },
  };
}
