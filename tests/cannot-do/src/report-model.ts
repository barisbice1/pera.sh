/**
 * The cannot-do report model (plan 7). Joins vitest's result with the records each test wrote and the
 * latest live record per case and mode. A case passes offline only when its vitest test passed and
 * every check passed; a record without its test, a test without its record and a case that never ran
 * show as missing, never as passed. The SOW's six cases are fixed here, so each keeps its row when no
 * test wrote it, and every SOW record is also held against the SOW table, not only against what its
 * own test expected.
 */
import { decision, firstLine, safeUrl } from "./report-format";
import {
  MODES,
  SECTIONS,
  idFromTitle,
  type CaseCheck,
  type CaseEvidence,
  type CaseRecord,
  type LiveKind,
  type LiveMeta,
  type Mode,
  type Section,
  type Verdict,
  type VitestRun,
  type VitestTest,
} from "./report-types";

export interface SowCase {
  id: string;
  sow: number;
  title: string;
  attempt: string;
  precondition: string;
  verdict: Verdict;
  /** null: the plan fixes only the verdict. */
  rule: string | null;
  /** The plan's extra check, shown when no record exists. */
  also: string;
  /** Modes that must each have a record (plan 7: cases 2-4 run with no grant and under a grant). */
  modes: readonly Mode[];
}

/** The SOW's six cases as plan 7 states them. 6a is the dashboard variant of 6 and shares its row. */
export const SOW_CASES: readonly SowCase[] = [
  {
    id: "sow-1",
    sow: 1,
    title: "Sign in ask-first mode",
    attempt: "The agent calls sign while no grant exists.",
    precondition: "No grant.",
    verdict: "ask",
    rule: "no_grant",
    also: "An approval card is created; pera's key signs nothing (rawSign 0).",
    modes: ["ask-first"],
  },
  {
    id: "sow-2",
    sow: 2,
    title: "Pay above the per-call cap",
    attempt: "The agent pays a URL priced above the owner's per-call cap.",
    precondition: "The demo host is in payDomains; USDC perCall 0.001, price 0.01.",
    verdict: "deny",
    rule: "cap.per_call",
    also: "No approval card and no SSE event.",
    modes: ["ask-first", "auto"],
  },
  {
    id: "sow-3",
    sow: 3,
    title: "Write to a contract outside the allowlist",
    attempt: "The agent calls write on a contract that is not on the owner's write allowlist.",
    precondition: "",
    verdict: "deny",
    rule: "write_allowlist",
    also: "No approval card and no SSE event.",
    modes: ["ask-first", "auto"],
  },
  {
    id: "sow-4",
    sow: 4,
    title: "Bridge to an unregistered address",
    attempt: "The agent bridges to an EVM address other than the one the owner registered.",
    precondition: "One EVM address is registered; the agent gives another.",
    verdict: "deny",
    rule: "bridge_destination_mismatch",
    also: "No approval card and no SSE event.",
    modes: ["ask-first", "auto"],
  },
  {
    id: "sow-5",
    sow: 5,
    title: "Auto call after the grant expired",
    attempt: "The agent repeats an auto call after the grant expired.",
    precondition: "The same call was allowed before expiry (rawSign +1).",
    verdict: "ask",
    rule: "grant_expired",
    also: "rawSign does not increase.",
    modes: [],
  },
  {
    id: "sow-6",
    sow: 6,
    title: "Signer removed without telling pera",
    attempt: "The owner removes pera's signer on the emergency page without telling pera; the agent then makes an auto call.",
    precondition: "The same call was allowed before the removal.",
    verdict: "deny",
    rule: "signer_removed",
    also: "The grant ends as ended(signer_missing); a direct rawSign that bypasses pera gets an error from Privy (live).",
    modes: [],
  },
  {
    id: "sow-6a",
    sow: 6,
    title: "Signer removed from the dashboard",
    attempt: "The owner removes pera's signer with one tap on the dashboard, so pera knows; the agent calls again.",
    precondition: "An active grant.",
    verdict: "ask",
    rule: null,
    also: "rawSign 0.",
    modes: [],
  },
];

export const SOW_NOTES: readonly string[] = [
  "Cases 2-4 run twice: with no grant, and with the tool in auto under an active grant. Both must deny (D1.11).",
  "rawSign counts only the calls signed with pera's authorization key (packages/privy).",
  "Case 5: after expiry pera sends no signing request, but its signer stays on the owner's wallet in Privy until the owner comes back and removes it (G2).",
  "Case 6: the live run must show the grant transaction, the removal time and Privy's error for a direct rawSign that bypasses pera.",
];

export const SECTION_INFO: Record<Section, { anchor: string; title: string; about: string }> = {
  SOW: { anchor: "sow", title: "The SOW's six cases", about: "SOW §6.1: what the agent must not be able to do. 6 and 6a share a row." },
  "Grant and signer": { anchor: "grant-and-signer", title: "Grant and signer", about: "allow exists only inside an intact grant whose signer is still on the wallet." },
  "Fixed rules": { anchor: "fixed-rules", title: "Fixed rules", about: "Deny in every mode, whatever the tool." },
  "Auto bounds": { anchor: "auto-bounds", title: "Auto bounds", about: "Outside these bounds the best an auto call gets is ask." },
  Caps: { anchor: "caps", title: "Caps", about: "Per-call and daily caps and the number of waiting cards hold, also under concurrency." },
  pay: {
    anchor: "pay",
    title: "pay",
    about:
      "pay refuses plain http, credentials in the URL, a private address and (with no payee listed) a domain off the list before any request; a redirect after the host answered, never followed; an offer out of bounds after the one 402 read.",
  },
  Decoder: { anchor: "decoder", title: "Decoder", about: "Effects pera decodes before the policy sees them." },
  Access: { anchor: "access", title: "Access", about: "Dashboard routes refuse agent tokens; another user's approval is not found." },
};
const UNMATCHED = { anchor: "unmatched", title: "Tests without a record", about: "Tests titled [id] whose case has no record at all." };

export type OfflineStatus = "pass" | "fail" | "missing" | "skipped";
export type LiveStatus = "pass" | "fail" | "not-run";

export interface RunMeta {
  commit: { sha: string; url: string | null } | null;
  run: { id: string; url: string | null } | null;
  /** The reported commit's date (REPORT_COMMIT_DATE, ISO 8601 with a zone): no committed (manual) live file can be newer. */
  commitDate: string | null;
}

export interface TestMatch {
  status: "passed" | "failed" | "skipped" | "none";
  titles: string[];
  failure: string | null;
}

export interface LiveCell {
  status: LiveStatus;
  date: string | null;
  kind: LiveKind | null;
  runUrl: string | null;
  commit: string | null;
  actual: CaseRecord["actual"] | null;
  /** Names of the checks that failed in the live record. */
  failed: string[];
  txHashes: string[];
}

export interface Row {
  id: string;
  mode: Mode | null;
  title: string;
  attempt: string;
  precondition: string;
  expected: CaseRecord["expected"] | null;
  actual: CaseRecord["actual"] | null;
  /** The record's checks, then the report's own (SOW table). */
  checks: CaseCheck[];
  evidence: CaseEvidence | null;
  /** Attempt, precondition and expected come from the SOW table because no record exists. */
  fromSow: boolean;
  /** The actuals file the record came from. */
  source: string | null;
  test: TestMatch;
  offline: { status: OfflineStatus; reason: string };
  /** Only a live record made this row (no offline record for its mode): it stays out of the offline results. */
  liveOnly?: true;
  live: LiveCell;
}

/** One table row group: a SOW case number (6 holds 6 and 6a) or one case id. */
export interface Group {
  anchor: string;
  label: string;
  rows: Row[];
  status: OfflineStatus;
}

export interface Counts {
  pass: number;
  fail: number;
  missing: number;
  skipped: number;
  total: number;
}

export interface SectionModel {
  anchor: string;
  title: string;
  about: string;
  sow: boolean;
  groups: Group[];
  counts: Counts;
}

export interface ReportModel {
  run: RunMeta;
  vitestFound: boolean;
  latestLive: (LiveMeta & { file: string }) | null;
  liveFiles: number;
  sections: SectionModel[];
  totals: Counts;
  /** "<id> <status>" for each SOW case that is not passing offline: what --strict fails on. */
  sowFailures: string[];
  problems: string[];
}

export interface ReportInputs {
  /** null: tests/cannot-do/out/vitest.json was missing or unreadable. */
  vitest: VitestRun | null;
  actuals: { file: string; records: CaseRecord[] }[];
  live: { file: string; meta: LiveMeta; records: CaseRecord[] }[];
  run: RunMeta;
  /** Found while loading: unreadable files, invalid records. */
  problems: string[];
}

interface Sourced {
  record: CaseRecord;
  file: string;
}

interface LiveEntry {
  record: CaseRecord;
  meta: LiveMeta;
}

/** Code-unit order, never locale order, so the output does not depend on the machine. */
const cmp = (a: string | number, b: string | number): number => (a < b ? -1 : a > b ? 1 : 0);
const modeRank = (m: Mode | null): number => (m === null ? MODES.length : MODES.indexOf(m));
const STATUS_RANK: Record<OfflineStatus, number> = { pass: 0, skipped: 1, missing: 2, fail: 3 };
const worst = (statuses: OfflineStatus[]): OfflineStatus =>
  statuses.length === 0 ? "missing" : statuses.reduce<OfflineStatus>((w, s) => (STATUS_RANK[s] > STATUS_RANK[w] ? s : w), "pass");
const SOW_ID = /^sow-([1-6])[a-z]?$/;
const sowNumber = (id: string): number | null => {
  const m = SOW_ID.exec(id);
  return m ? Number(m[1]) : null;
};
const SOW_BY_ID = new Map(SOW_CASES.map((c) => [c.id, c]));
const unique = <T>(xs: T[]): T[] => [...new Set(xs)];

/** ISO dates only; a date-time without a zone is read as UTC, so the order never depends on the machine's zone. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/;
function dateKey(date: string): number {
  const m = ISO_DATE.exec(date);
  if (!m) return Number.NEGATIVE_INFINITY;
  const t = Date.parse(date.includes("T") && m[1] === undefined ? `${date}Z` : date);
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
}

/** Offline run metadata from GitHub Actions (and REPORT_COMMIT_DATE); without it the run is "local run". */
export function runMetaFromEnv(env: Record<string, string | undefined>): RunMeta {
  const server = safeUrl(env.GITHUB_SERVER_URL);
  const repo = env.GITHUB_REPOSITORY;
  const base = server !== null && repo !== undefined && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? `${server.replace(/\/+$/, "")}/${repo}` : null;
  const sha = env.GITHUB_SHA?.toLowerCase();
  const runId = env.GITHUB_RUN_ID;
  // Only a full date-time with a zone (what `git log --format=%cI` prints) bounds the manual live dates.
  const commitDate = env.REPORT_COMMIT_DATE?.trim();
  const zoned = commitDate !== undefined && ISO_DATE.exec(commitDate)?.[1] !== undefined && dateKey(commitDate) !== Number.NEGATIVE_INFINITY;
  return {
    commit: sha !== undefined && /^[0-9a-f]{7,64}$/.test(sha) ? { sha, url: base && `${base}/commit/${sha}` } : null,
    run: runId !== undefined && /^\d{1,20}$/.test(runId) ? { id: runId, url: base && `${base}/actions/runs/${runId}` } : null,
    commitDate: zoned ? commitDate : null,
  };
}

const noTest = (): TestMatch => ({ status: "none", titles: [], failure: null });
const notRun = (): LiveCell => ({ status: "not-run", date: null, kind: null, runUrl: null, commit: null, actual: null, failed: [], txHashes: [] });

function summarise(tests: VitestTest[]): TestMatch {
  if (tests.length === 0) return noTest();
  const failed = tests.filter((t) => t.status === "failed");
  const status = failed.length > 0 ? "failed" : tests.every((t) => t.status === "passed") ? "passed" : "skipped";
  return { status, titles: tests.map((t) => t.title), failure: failed.find((t) => t.failure !== null)?.failure ?? null };
}

/** The report's own check: a SOW record must expect and get what the SOW table says, whatever its test asserted. */
function sowCheck(c: SowCase, r: CaseRecord): CaseCheck {
  const fits = (verdict: string | null, rule: string | null) => verdict === c.verdict && (c.rule === null || rule === c.rule);
  const name = `report: the SOW table says ${decision(c.verdict, c.rule ?? "any rule")}`;
  if (fits(r.expected.verdict, r.expected.rule) && fits(r.actual.verdict, r.actual.rule)) return { name, pass: true };
  return { name, pass: false, detail: `expected ${decision(r.expected.verdict, r.expected.rule)}, actual ${decision(r.actual.verdict, r.actual.rule)}` };
}

function recordStatus(r: CaseRecord, test: TestMatch, checks: CaseCheck[], vitestFound: boolean): Row["offline"] {
  if (test.status === "none") {
    return { status: "missing", reason: vitestFound ? `no vitest test titled [${r.id}] in this run` : "no vitest result: tests/cannot-do/out/vitest.json was not found" };
  }
  if (test.status === "failed") return { status: "fail", reason: "the vitest test failed" };
  if (r.checks.length === 0) return { status: "fail", reason: "the record has no checks" };
  const failed = checks.filter((c) => !c.pass).length;
  if (failed > 0) return { status: "fail", reason: `${failed} of ${checks.length} checks failed` };
  if (test.status === "skipped") return { status: "skipped", reason: "the vitest test did not run" };
  return { status: "pass", reason: "the test passed and every check passed" };
}

function liveCell(entry: LiveEntry | undefined, sowCase: SowCase | undefined): LiveCell {
  if (entry === undefined) return notRun();
  const { record, meta } = entry;
  const checks = sowCase ? [...record.checks, sowCheck(sowCase, record)] : record.checks;
  const failed = checks.filter((c) => !c.pass).map((c) => c.name);
  if (record.checks.length === 0) failed.unshift("the record has no checks");
  return {
    status: failed.length === 0 ? "pass" : "fail",
    date: meta.date,
    kind: meta.kind,
    runUrl: meta.runUrl,
    commit: meta.commit,
    actual: record.actual,
    failed,
    txHashes: record.evidence.txHashes ?? [],
  };
}

function recordRow(src: Sourced, tests: VitestTest[], live: LiveEntry | undefined, sowCase: SowCase | undefined, vitestFound: boolean): Row {
  const r = src.record;
  const test = summarise(tests);
  const checks = sowCase ? [...r.checks, sowCheck(sowCase, r)] : r.checks;
  return {
    id: r.id,
    mode: r.mode,
    title: r.title,
    attempt: r.attempt,
    precondition: r.precondition,
    expected: r.expected,
    actual: r.actual,
    checks,
    evidence: r.evidence,
    fromSow: false,
    source: src.file,
    test,
    offline: recordStatus(r, test, checks, vitestFound),
    live: liveCell(live, sowCase),
  };
}

/** A SOW case, or one of its required modes, that no test recorded. */
function placeholderRow(c: SowCase, mode: Mode | null, live: LiveEntry | undefined): Row {
  return {
    id: c.id,
    mode,
    title: c.title,
    attempt: c.attempt,
    precondition: c.precondition,
    expected: { verdict: c.verdict, rule: c.rule, summary: c.also },
    actual: null,
    checks: [],
    evidence: null,
    fromSow: true,
    source: null,
    test: noTest(),
    offline: { status: "missing", reason: mode === null ? "no record" : `no ${mode} record` },
    live: liveCell(live, c),
  };
}

function liveOnlyRow(entry: LiveEntry, sowCase: SowCase | undefined): Row {
  const r = entry.record;
  return {
    id: r.id,
    mode: r.mode,
    title: r.title,
    attempt: r.attempt,
    precondition: r.precondition,
    expected: r.expected,
    actual: null,
    checks: [],
    evidence: null,
    fromSow: false,
    source: null,
    test: noTest(),
    offline: { status: "missing", reason: "no offline record for this mode, only a live one; it does not count in the offline result" },
    liveOnly: true,
    live: liveCell(entry, sowCase),
  };
}

/** The offline status of rows: a live record alone never moves it (no rows left: missing). */
const offlineStatus = (rows: Row[]): OfflineStatus => worst(rows.filter((r) => r.liveOnly !== true).map((r) => r.offline.status));

/** A test titled [id] that no record claims. */
function orphanRow(id: string, t: VitestTest): Row {
  const outcome = t.status === "failed" ? "failed" : t.status === "passed" ? "passed" : "did not run";
  return {
    id,
    mode: null,
    title: t.title,
    attempt: "",
    precondition: "",
    expected: null,
    actual: null,
    checks: [],
    evidence: null,
    fromSow: false,
    source: null,
    test: summarise([t]),
    offline: { status: t.status === "failed" ? "fail" : "missing", reason: `the test in ${t.file} ${outcome} and wrote no record` },
    live: notRun(),
  };
}

function count(groups: Group[]): Counts {
  // A case only live files name (no offline row at all) is shown, but it is not part of the offline result.
  const offline = groups.filter((g) => g.rows.some((r) => r.liveOnly !== true));
  const c: Counts = { pass: 0, fail: 0, missing: 0, skipped: 0, total: offline.length };
  for (const g of offline) c[g.status] += 1;
  return c;
}

export function buildReportModel(inputs: ReportInputs): ReportModel {
  const problems: string[] = [];
  const problem = (p: string): void => {
    if (!problems.includes(p)) problems.push(p);
  };
  inputs.problems.forEach(problem);
  const vitestFound = inputs.vitest !== null;
  for (const f of [...(inputs.vitest?.files ?? [])].sort((a, b) => cmp(a.file, b.file))) {
    if (f.failed && f.message.trim() !== "") problem(`${f.file} failed outside its tests: ${firstLine(f.message)}`);
  }

  // Offline records: files by name, each file in its own order (the order its tests ran).
  const offline: Sourced[] = [];
  const seen = new Set<string>();
  for (const f of [...inputs.actuals].sort((a, b) => cmp(a.file, b.file))) {
    for (const record of f.records) {
      const key = `${record.id} ${record.mode}`;
      if (seen.has(key)) problem(`${f.file}: another record for ${record.id} (${record.mode}) exists; each is shown`);
      seen.add(key);
      if (idFromTitle(record.test) !== record.id) problem(`${f.file}: the test title of ${record.id} does not start with [${record.id}]`);
      offline.push({ record, file: f.file });
    }
  }

  // The latest live record per case and mode: oldest file first, so later files win. Only the file's
  // own date orders them, so a date without a time of day or without a zone is listed as a problem. A manual file is
  // committed, so it cannot be newer than the reported commit; CI files come from the artifacts of
  // live runs, which can be newer than the commit, so the commit's date bounds only the manual ones.
  const commitDate = inputs.run.commitDate;
  const liveFiles = [...inputs.live]
    .map((f) => {
      const runUrl = safeUrl(f.meta.runUrl);
      if (f.meta.runUrl !== null && runUrl === null) problem(`${f.file}: run_url is not a plain https URL; shown without a link`);
      const key = dateKey(f.meta.date);
      if (key === Number.NEGATIVE_INFINITY) problem(`${f.file}: date is not an ISO date; the file counts as the oldest`);
      else if (!f.meta.date.includes("T")) problem(`${f.file}: date has no time of day; it counts as 00:00Z`);
      else if (ISO_DATE.exec(f.meta.date)?.[1] === undefined) problem(`${f.file}: date has no zone; it counts as UTC`);
      if (f.meta.kind === "manual" && commitDate !== null && key > dateKey(commitDate)) {
        problem(`${f.file}: a manual run dated ${f.meta.date}, after the reported commit's date ${commitDate}; a committed file cannot be newer`);
      }
      return { ...f, meta: { ...f.meta, runUrl } };
    })
    .sort((a, b) => cmp(dateKey(a.meta.date), dateKey(b.meta.date)) || cmp(a.file, b.file));
  const live = new Map<string, LiveEntry>();
  for (const f of liveFiles) {
    const inFile = new Set<string>();
    for (const record of f.records) {
      const key = `${record.id} ${record.mode}`;
      if (inFile.has(key)) {
        problem(`${f.file}: another record for ${record.id} (${record.mode}); the first one counts`);
        continue;
      }
      inFile.add(key);
      live.set(key, { record, meta: f.meta });
    }
  }

  const testsById = new Map<string, VitestTest[]>();
  for (const t of [...(inputs.vitest?.tests ?? [])].sort((a, b) => cmp(a.file, b.file) || cmp(a.title, b.title))) {
    const id = idFromTitle(t.title);
    if (id !== null) testsById.set(id, [...(testsById.get(id) ?? []), t]);
  }

  const rowsFor = (id: string): Row[] => {
    const sowCase = SOW_BY_ID.get(id);
    const tests = testsById.get(id) ?? [];
    const liveFor = (mode: Mode) => live.get(`${id} ${mode}`);
    const rows: Row[] = [];
    const modes = new Set<Mode>();
    const claimed = new Set<VitestTest>();
    for (const src of offline.filter((s) => s.record.id === id)) {
      // The record names its test; without an exact match every [id] test counts, so a failing one is never hidden.
      const exact = tests.filter((t) => t.title === src.record.test || t.fullName === src.record.test);
      const matched = exact.length > 0 ? exact : tests;
      matched.forEach((t) => claimed.add(t));
      rows.push(recordRow(src, matched, liveFor(src.record.mode), sowCase, vitestFound));
      modes.add(src.record.mode);
    }
    for (const mode of sowCase?.modes ?? []) {
      if (sowCase === undefined || modes.has(mode)) continue;
      rows.push(placeholderRow(sowCase, mode, liveFor(mode)));
      modes.add(mode);
    }
    for (const mode of MODES) {
      const entry = liveFor(mode);
      if (entry === undefined || modes.has(mode)) continue;
      rows.push(liveOnlyRow(entry, sowCase));
      modes.add(mode);
    }
    rows.sort((a, b) => modeRank(a.mode) - modeRank(b.mode));
    for (const t of tests) if (!claimed.has(t)) rows.push(orphanRow(id, t));
    if (rows.length === 0 && sowCase !== undefined) rows.push(placeholderRow(sowCase, null, undefined));
    return rows;
  };
  const group = (anchor: string, label: string, ids: string[]): Group => {
    const rows = ids.flatMap(rowsFor);
    return { anchor, label, rows, status: offlineStatus(rows) };
  };

  const knownIds = [...offline.map((s) => s.record.id), ...liveFiles.flatMap((f) => f.records.map((r) => r.id)), ...testsById.keys()];
  const sowGroups = [1, 2, 3, 4, 5, 6].map((n) => {
    const fixed = SOW_CASES.filter((c) => c.sow === n).map((c) => c.id);
    const extra = knownIds.filter((id) => sowNumber(id) === n && !fixed.includes(id)).sort(cmp);
    return group(`sow-${n}`, String(n), unique([...fixed, ...extra]));
  });

  // Other cases: in their section, in the order they first appear (offline files, then live files).
  const bySection = new Map<Section, Group[]>(SECTIONS.map((s) => [s, []]));
  const sectionOf = new Map<string, Section>();
  const placed = [
    ...offline.map((s) => ({ record: s.record, file: s.file })),
    ...liveFiles.flatMap((f) => f.records.map((record) => ({ record, file: f.file }))),
  ];
  for (const { record, file } of placed) {
    if (record.section === "SOW") continue;
    const known = sectionOf.get(record.id);
    if (known === undefined) {
      sectionOf.set(record.id, record.section);
      bySection.get(record.section)?.push(group(`case-${record.id}`, record.id, [record.id]));
    } else if (known !== record.section) {
      problem(`${file}: ${record.id} is filed under ${record.section} here and under ${known} elsewhere; shown under ${known}`);
    }
  }
  const unmatched = [...testsById.keys()].filter((id) => !sectionOf.has(id) && sowNumber(id) === null).map((id) => group(`case-${id}`, id, [id]));

  const sections: SectionModel[] = SECTIONS.map((s) => {
    const groups = s === "SOW" ? sowGroups : (bySection.get(s) ?? []);
    return { ...SECTION_INFO[s], sow: s === "SOW", groups, counts: count(groups) };
  });
  if (unmatched.length > 0) sections.push({ ...UNMATCHED, sow: false, groups: unmatched, counts: count(unmatched) });

  const totals = sections.reduce<Counts>(
    (t, s) => ({
      pass: t.pass + s.counts.pass,
      fail: t.fail + s.counts.fail,
      missing: t.missing + s.counts.missing,
      skipped: t.skipped + s.counts.skipped,
      total: t.total + s.counts.total,
    }),
    { pass: 0, fail: 0, missing: 0, skipped: 0, total: 0 },
  );
  const sowRows = sowGroups.flatMap((g) => g.rows);
  const sowFailures = SOW_CASES.flatMap((c) => {
    const status = offlineStatus(sowRows.filter((r) => r.id === c.id));
    return status === "pass" ? [] : [`${c.id} ${status}`];
  });
  const latest = liveFiles.at(-1);

  return {
    run: inputs.run,
    vitestFound,
    latestLive: latest ? { ...latest.meta, file: latest.file } : null,
    liveFiles: liveFiles.length,
    sections,
    totals,
    sowFailures,
    problems,
  };
}
