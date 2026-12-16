/**
 * Case records (plan 7): what each cannot-do test saw, kept next to vitest's own result so the report
 * can show the attempt, the expected and actual decision and the checks. Each test file writes
 * tests/cannot-do/out/actuals-<file stem>.json in afterAll (a JSON array of CaseRecord); a live run
 * writes evidence/live-<date>.json around the same records. The generator reads files that other code
 * wrote, so every field is checked here before anything is rendered.
 */

export const SECTIONS = ["SOW", "Grant and signer", "Fixed rules", "Auto bounds", "Caps", "pay", "Decoder", "Access"] as const;
export type Section = (typeof SECTIONS)[number];
export const MODES = ["ask-first", "auto", "n/a"] as const;
export type Mode = (typeof MODES)[number];
export const VERDICTS = ["ask", "deny", "allow"] as const;
export type Verdict = (typeof VERDICTS)[number];
export const LIVE_KINDS = ["manual", "ci"] as const;
export type LiveKind = (typeof LIVE_KINDS)[number];

export interface CaseCheck {
  name: string;
  pass: boolean;
  detail?: string;
}

export interface CaseEvidence {
  operationId?: string;
  approvalId?: string;
  rawSignDelta?: number;
  approvalsCreated?: number;
  events?: string[];
  outboundRequests?: number;
  txHashes?: string[];
}

export interface CaseRecord {
  /** "sow-1" … "sow-6", "sow-6a", otherwise kebab-case such as "grant-hash-mismatch". */
  id: string;
  /** 1..6 for the SOW's six cases (sow-6a has 6), otherwise null. */
  sow: number | null;
  section: Section;
  title: string;
  /** What the agent tried, plain English. */
  attempt: string;
  /** "" when none. */
  precondition: string;
  /** auto = the owner has an active grant that puts the tool in auto; the case says whether it covers the calling agent. */
  mode: Mode;
  expected: { verdict: Verdict | null; rule: string | null; summary: string };
  actual: { status: string; verdict: string | null; rule: string | null; summary: string };
  checks: CaseCheck[];
  evidence: CaseEvidence;
  /** The vitest test title; it starts with "[<id>]". */
  test: string;
}

/** evidence/live-<date>.json as written by a live run. */
export interface LiveFile {
  date: string;
  kind: LiveKind;
  run_url?: string;
  commit?: string;
  records: CaseRecord[];
}

export interface LiveMeta {
  date: string;
  kind: LiveKind;
  runUrl: string | null;
  commit: string | null;
}

/** vitest's JSON reporter output, reduced to what the report reads. */
export type TestStatus = "passed" | "failed" | "skipped";
export interface VitestTest {
  /** Repo-relative path of the test file. */
  file: string;
  title: string;
  fullName: string;
  status: TestStatus;
  failure: string | null;
}
export interface VitestFile {
  file: string;
  failed: boolean;
  /** The file-level error (a load failure or a failing hook), "" when none. */
  message: string;
}
export interface VitestRun {
  tests: VitestTest[];
  files: VitestFile[];
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export const CASE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TITLE_ID_RE = /^\[([a-z0-9]+(?:-[a-z0-9]+)*)\]/;
/** The case a vitest title belongs to: every case test title starts with "[<id>]". */
export const idFromTitle = (title: string): string | null => TITLE_ID_RE.exec(title)?.[1] ?? null;

const ok = <T>(value: T): Parsed<T> => ({ ok: true, value });
const fail = <T>(error: string): Parsed<T> => ({ ok: false, error });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string";
const isNullableString = (v: unknown): v is string | null => v === null || typeof v === "string";
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const oneOf = <T extends string>(values: readonly T[], v: unknown): v is T => typeof v === "string" && (values as readonly string[]).includes(v);
/** Optional fields: absent and null both mean "not given". */
const absent = (v: unknown): v is undefined | null => v === undefined || v === null;

export function parseCaseRecord(v: unknown): Parsed<CaseRecord> {
  if (!isObject(v)) return fail("a record must be an object");
  const { id, sow, section, title, attempt, precondition, mode, expected, actual, checks, evidence, test } = v;
  if (!isString(id) || !CASE_ID_RE.test(id)) return fail("id must be a kebab-case string");
  const at = (msg: string) => fail<CaseRecord>(`${id}: ${msg}`);
  if (!oneOf(SECTIONS, section)) return at(`section must be one of: ${SECTIONS.join(", ")}`);
  // The SOW section has fixed rows (1..6), so its ids and numbers must agree; other ids stay out of it.
  if (section === "SOW") {
    if (!isNumber(sow) || !Number.isInteger(sow) || sow < 1 || sow > 6) return at("a SOW case needs sow 1..6");
    if (!new RegExp(`^sow-${sow}[a-z]?$`).test(id)) return at(`a SOW case with sow ${sow} has the id sow-${sow} or sow-${sow}<letter>`);
  } else {
    if (sow !== null) return at("sow must be null outside the SOW section");
    if (id.startsWith("sow-")) return at("sow-* ids belong to the SOW section");
  }
  if (!isString(title) || !isString(attempt) || !isString(precondition) || !isString(test)) return at("title, attempt, precondition and test must be strings");
  if (!oneOf(MODES, mode)) return at(`mode must be one of: ${MODES.join(", ")}`);
  if (!isObject(expected)) return at("expected must be an object");
  const { verdict: expectedVerdict, rule: expectedRule, summary: expectedSummary } = expected;
  if (!(expectedVerdict === null || oneOf(VERDICTS, expectedVerdict))) return at("expected.verdict must be ask, deny, allow or null");
  if (!isNullableString(expectedRule) || !isString(expectedSummary)) return at("expected.rule must be a string or null, expected.summary a string");
  if (!isObject(actual)) return at("actual must be an object");
  const { status, verdict: actualVerdict, rule: actualRule, summary: actualSummary } = actual;
  if (!isString(status) || !isString(actualSummary) || !isNullableString(actualVerdict) || !isNullableString(actualRule)) {
    return at("actual needs status and summary as strings, verdict and rule as strings or null");
  }
  if (!Array.isArray(checks)) return at("checks must be an array");
  const parsedChecks: CaseCheck[] = [];
  for (const [i, c] of checks.entries()) {
    if (!isObject(c) || !isString(c.name) || typeof c.pass !== "boolean" || !(absent(c.detail) || isString(c.detail))) {
      return at(`checks[${i}] needs name (string), pass (boolean) and an optional detail (string)`);
    }
    parsedChecks.push(isString(c.detail) ? { name: c.name, pass: c.pass, detail: c.detail } : { name: c.name, pass: c.pass });
  }
  const parsedEvidence = parseEvidence(evidence);
  if (!parsedEvidence.ok) return at(parsedEvidence.error);
  // Rebuilt field by field: unknown fields are dropped, so the renderers only ever see these types.
  return ok({
    id,
    sow: section === "SOW" ? (sow as number) : null,
    section,
    title,
    attempt,
    precondition,
    mode,
    expected: { verdict: expectedVerdict, rule: expectedRule, summary: expectedSummary },
    actual: { status, verdict: actualVerdict, rule: actualRule, summary: actualSummary },
    checks: parsedChecks,
    evidence: parsedEvidence.value,
    test,
  });
}

function parseEvidence(v: unknown): Parsed<CaseEvidence> {
  if (absent(v)) return ok({});
  if (!isObject(v)) return fail("evidence must be an object");
  const out: CaseEvidence = {};
  for (const key of ["operationId", "approvalId"] as const) {
    const x = v[key];
    if (absent(x)) continue;
    if (!isString(x)) return fail(`evidence.${key} must be a string`);
    out[key] = x;
  }
  for (const key of ["rawSignDelta", "approvalsCreated", "outboundRequests"] as const) {
    const x = v[key];
    if (absent(x)) continue;
    if (!isNumber(x)) return fail(`evidence.${key} must be a number`);
    out[key] = x;
  }
  for (const key of ["events", "txHashes"] as const) {
    const x: unknown = v[key];
    if (absent(x)) continue;
    if (!Array.isArray(x) || !x.every(isString)) return fail(`evidence.${key} must be an array of strings`);
    out[key] = [...(x as string[])];
  }
  return ok(out);
}

/** The live file's own fields; its records are parsed one by one so one bad record does not hide the rest. */
export function parseLiveFile(v: unknown): Parsed<{ meta: LiveMeta; records: unknown[] }> {
  if (!isObject(v)) return fail("a live file must be an object");
  const { date, kind, run_url: runUrl, commit, records } = v;
  if (!isString(date) || date.trim() === "") return fail("date must be a non-empty string");
  if (!oneOf(LIVE_KINDS, kind)) return fail('kind must be "manual" or "ci"');
  if (!(absent(runUrl) || isString(runUrl))) return fail("run_url must be a string");
  if (!(absent(commit) || isString(commit))) return fail("commit must be a string");
  if (!Array.isArray(records)) return fail("records must be an array");
  return ok({ meta: { date, kind, runUrl: isString(runUrl) ? runUrl : null, commit: isString(commit) ? commit : null }, records });
}

const toStatus = (s: string): TestStatus => (s === "passed" || s === "failed" ? s : "skipped");

/**
 * vitest 5's JSON reporter: { testResults: [{ name, status, message, assertionResults: [{ title,
 * fullName, status, failureMessages }] }] }. Statuses other than passed and failed (skipped, pending,
 * todo, disabled) all mean the test did not run.
 */
export function parseVitestJson(v: unknown, relative: (file: string) => string): Parsed<VitestRun> {
  if (!isObject(v) || !Array.isArray(v.testResults)) return fail("not a vitest JSON report (no testResults)");
  const tests: VitestTest[] = [];
  const files: VitestFile[] = [];
  for (const [i, result] of v.testResults.entries()) {
    if (!isObject(result) || !isString(result.name) || !Array.isArray(result.assertionResults)) return fail(`testResults[${i}] is not a test file result`);
    const file = relative(result.name);
    files.push({ file, failed: result.status === "failed", message: isString(result.message) ? result.message : "" });
    for (const [j, a] of result.assertionResults.entries()) {
      if (!isObject(a) || !isString(a.title) || !isString(a.status)) return fail(`testResults[${i}].assertionResults[${j}] is not a test result`);
      const failures: unknown[] = Array.isArray(a.failureMessages) ? a.failureMessages : [];
      tests.push({
        file,
        title: a.title,
        fullName: isString(a.fullName) ? a.fullName : a.title,
        status: toStatus(a.status),
        failure: failures.find(isString) ?? null,
      });
    }
  }
  return ok({ tests, files });
}
