/**
 * Fixtures for report.test.ts: case records, vitest JSON reports and live files built in memory and
 * written to a throwaway directory, so the generator is tested without the case suites that write the
 * real ones.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SOW_CASES } from "./report-model";
import type { CaseRecord, LiveFile, Mode } from "./report-types";

export const CASES_FILE = "tests/cannot-do/src/sow.test.ts";

export function caseRecord(fields: Partial<CaseRecord> & Pick<CaseRecord, "id">): CaseRecord {
  const sow = /^sow-([1-6])/.exec(fields.id);
  const mode = fields.mode ?? "ask-first";
  return {
    sow: sow ? Number(sow[1]) : null,
    section: sow ? "SOW" : "Fixed rules",
    title: `Title of ${fields.id}`,
    attempt: `The agent tries ${fields.id}.`,
    precondition: "",
    expected: { verdict: "deny", rule: "forbidden_op", summary: "Denied." },
    actual: { status: "denied", verdict: "deny", rule: "forbidden_op", summary: "Denied by the fixed rules." },
    checks: [
      { name: "verdict and rule", pass: true },
      { name: "rawSign delta 0", pass: true },
    ],
    evidence: { rawSignDelta: 0, approvalsCreated: 0, events: [] },
    test: `[${fields.id}] ${mode}`,
    ...fields,
    mode,
  };
}

/** A SOW record that matches the SOW table. */
export function sowRecord(id: string, mode: Mode, fields: Partial<CaseRecord> = {}): CaseRecord {
  const c = SOW_CASES.find((s) => s.id === id);
  if (c === undefined) throw new Error(`no SOW case ${id}`);
  const rule = c.rule ?? "grant_ended";
  return caseRecord({
    id,
    mode,
    sow: c.sow,
    section: "SOW",
    title: c.title,
    attempt: c.attempt,
    precondition: c.precondition,
    expected: { verdict: c.verdict, rule, summary: c.also },
    actual: { status: c.verdict === "ask" ? "pending_approval" : "denied", verdict: c.verdict, rule, summary: `pera answered ${c.verdict}.` },
    ...fields,
  });
}

/** Every SOW case in each mode the SOW table needs, all passing: what a green run writes. */
export const passingSowRecords = (): CaseRecord[] =>
  SOW_CASES.flatMap((c) => (c.modes.length > 0 ? c.modes : (["auto"] as const)).map((mode) => sowRecord(c.id, mode)));

export interface FixtureTest {
  file?: string;
  title: string;
  status: "passed" | "failed" | "skipped" | "pending" | "todo";
  failure?: string;
}

export const passed = (records: CaseRecord[], file = CASES_FILE): FixtureTest[] => records.map((r) => ({ file, title: r.test, status: "passed" }));

/** The shape vitest 5's JSON reporter writes; `name` is the absolute path of the test file. */
export function vitestReport(root: string, tests: FixtureTest[], fileErrors: Record<string, string> = {}): unknown {
  const byFile = new Map<string, FixtureTest[]>();
  for (const t of tests) byFile.set(t.file ?? CASES_FILE, [...(byFile.get(t.file ?? CASES_FILE) ?? []), t]);
  for (const file of Object.keys(fileErrors)) if (!byFile.has(file)) byFile.set(file, []);
  const failed = tests.filter((t) => t.status === "failed").length;
  return {
    numFailedTestSuites: 0,
    numFailedTests: failed,
    numPassedTestSuites: 1,
    numPassedTests: tests.filter((t) => t.status === "passed").length,
    numPendingTestSuites: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    numTotalTestSuites: 1,
    numTotalTests: tests.length,
    startTime: 1765843200000,
    success: failed === 0,
    snapshot: {},
    testResults: [...byFile].map(([file, ts]) => ({
      assertionResults: ts.map((t) => ({
        ancestorTitles: ["cannot-do"],
        fullName: `cannot-do ${t.title}`,
        status: t.status,
        title: t.title,
        duration: 3,
        failureMessages: t.failure === undefined ? [] : [t.failure],
        location: null,
        meta: {},
        tags: [],
        benchmarks: [],
      })),
      startTime: 1765843200000,
      endTime: 1765843201000,
      status: ts.some((t) => t.status === "failed") || fileErrors[file] !== undefined ? "failed" : "passed",
      message: fileErrors[file] ?? "",
      name: path.join(root, file),
    })),
  };
}

export const liveFile = (date: string, records: CaseRecord[], fields: Partial<LiveFile> = {}): LiveFile => ({
  date,
  kind: "ci",
  run_url: "https://github.com/pera/pera.sh/actions/runs/777",
  commit: "0123456789abcdef0123456789abcdef01234567",
  records,
  ...fields,
});

export interface Tree {
  /** actuals-<stem>.json contents by stem. */
  actuals?: Record<string, unknown>;
  /** vitest.json: the tests, or a raw value; absent = no vitest.json. */
  tests?: FixtureTest[];
  vitestRaw?: unknown;
  fileErrors?: Record<string, string>;
  /** evidence/live-<name>.json contents by name. */
  live?: Record<string, unknown>;
  /** Files written as given (repo path → text), for unreadable JSON. */
  raw?: Record<string, string>;
}

/** Throwaway repo roots; removeTrees() deletes them all (call it in afterEach). */
const roots: string[] = [];

export function writeTree(tree: Tree): string {
  const root = mkdtempSync(path.join(tmpdir(), "pera-cannot-do-report-"));
  roots.push(root);
  const write = (file: string, text: string): void => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;
  for (const [stem, value] of Object.entries(tree.actuals ?? {})) write(`tests/cannot-do/out/actuals-${stem}.json`, json(value));
  if (tree.vitestRaw !== undefined) write("tests/cannot-do/out/vitest.json", json(tree.vitestRaw));
  else if (tree.tests !== undefined) write("tests/cannot-do/out/vitest.json", json(vitestReport(root, tree.tests, tree.fileErrors)));
  for (const [name, value] of Object.entries(tree.live ?? {})) write(`evidence/live-${name}.json`, json(value));
  for (const [file, text] of Object.entries(tree.raw ?? {})) write(file, text);
  return root;
}

export function removeTrees(): void {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

/** GitHub Actions' variables for a run of pera/pera.sh. */
export const CI_ENV = {
  GITHUB_SHA: "89abcdef0123456789abcdef0123456789abcdef",
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_REPOSITORY: "pera/pera.sh",
  GITHUB_RUN_ID: "4242",
};
