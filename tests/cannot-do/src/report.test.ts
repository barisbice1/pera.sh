import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { RULES } from "@pera/policy";
import { afterEach, describe, expect, it } from "vitest";
import { loadInputs, runCli, type CliIo } from "./report";
import {
  CI_ENV,
  caseRecord,
  liveFile,
  passed,
  passingSowRecords,
  removeTrees,
  sowRecord,
  writeTree,
  type FixtureTest,
  type Tree,
} from "./report-fixtures";
import { escapeHtml, mdText, safeUrl } from "./report-format";
import { renderHtml } from "./report-html";
import { renderMarkdown } from "./report-markdown";
import { SOW_CASES, buildReportModel, runMetaFromEnv, type ReportModel, type Row } from "./report-model";
import type { CaseRecord } from "./report-types";

afterEach(removeTrees);

function build(tree: Tree, env: Record<string, string | undefined> = {}): { model: ReportModel; html: string; md: string } {
  const model = buildReportModel(loadInputs(writeTree(tree), env));
  return { model, html: renderHtml(model), md: renderMarkdown(model) };
}
const rows = (model: ReportModel, id: string): Row[] => model.sections.flatMap((s) => s.groups.flatMap((g) => g.rows)).filter((r) => r.id === id);
const green = (extra: CaseRecord[] = []): Tree => {
  const records = [...passingSowRecords(), ...extra];
  return { actuals: { sow: records }, tests: passed(records) };
};
const withChecks = (records: CaseRecord[], id: string, mode: string, checks: CaseRecord["checks"]): CaseRecord[] =>
  records.map((r) => (r.id === id && r.mode === mode ? { ...r, checks: [...r.checks, ...checks] } : r));

describe("cannot-do report: statuses", () => {
  it("shows a green run as PASS with the commit and run links", () => {
    const { model, html, md } = build(green(), CI_ENV);
    expect(model.sowFailures).toEqual([]);
    expect(model.sections[0]?.counts).toEqual({ pass: 6, fail: 0, missing: 0, skipped: 0, total: 6 });
    for (const c of SOW_CASES) expect(rows(model, c.id).map((r) => r.offline.status)).not.toContain("missing");
    expect(html).toContain('<a href="https://github.com/pera/pera.sh/actions/runs/4242" rel="noopener noreferrer">run 4242</a>');
    expect(html).toContain('href="https://github.com/pera/pera.sh/commit/89abcdef0123456789abcdef0123456789abcdef"');
    expect(md).toContain("- Offline: [commit 89abcde](https://github.com/pera/pera.sh/commit/89abcdef0123456789abcdef0123456789abcdef) · [run 4242](https://github.com/pera/pera.sh/actions/runs/4242)");
    expect(md).toContain("- SOW: 6 of 6 cases pass offline.");
  });

  it("says local run without GitHub Actions' variables and drops unsafe ones", () => {
    expect(runMetaFromEnv({})).toEqual({ commit: null, run: null, commitDate: null });
    const { html, md } = build(green());
    expect(html).toContain("<li>Offline: local run</li>");
    expect(md).toContain("- Offline: local run");
    expect(runMetaFromEnv({ ...CI_ENV, GITHUB_SERVER_URL: "javascript:alert(1)" })).toEqual({
      commit: { sha: CI_ENV.GITHUB_SHA, url: null },
      run: { id: "4242", url: null },
      commitDate: null,
    });
    expect(runMetaFromEnv({ ...CI_ENV, GITHUB_RUN_ID: "42; rm -rf /", GITHUB_SHA: "not-a-sha" })).toEqual({ commit: null, run: null, commitDate: null });
  });

  it("takes REPORT_COMMIT_DATE only as a full date-time with a zone", () => {
    expect(runMetaFromEnv({ REPORT_COMMIT_DATE: "2026-12-21T10:00:00+03:00" }).commitDate).toBe("2026-12-21T10:00:00+03:00");
    expect(runMetaFromEnv({ REPORT_COMMIT_DATE: "2026-12-21T07:00:00Z\n" }).commitDate).toBe("2026-12-21T07:00:00Z");
    for (const bad of ["2026-12-21", "2026-12-21T10:00:00", "yesterday", "2026-13-45T10:00:00Z", ""]) {
      expect(runMetaFromEnv({ REPORT_COMMIT_DATE: bad }).commitDate, bad).toBeNull();
    }
  });

  it("fails a case when one of its checks fails, although its test passed", () => {
    const records = withChecks(passingSowRecords(), "sow-3", "auto", [{ name: "no approval card", pass: false, detail: "1 approval created" }]);
    const { model, html, md } = build({ actuals: { sow: records }, tests: passed(records) });
    const [ask, auto] = rows(model, "sow-3");
    expect(ask?.offline.status).toBe("pass");
    // Three checks from the record and the report's own SOW check.
    expect(auto?.offline).toEqual({ status: "fail", reason: "1 of 4 checks failed" });
    expect(model.sections[0]?.groups[2]?.status).toBe("fail");
    expect(model.sowFailures).toEqual(["sow-3 fail"]);
    expect(html).toContain('<li class="fail">✗ no approval card<br><span class="muted">1 approval created</span></li>');
    expect(md).toContain("✗ no approval card: 1 approval created");
  });

  it("fails a case when its test fails, although every check passed, and never hides a failing test without a record", () => {
    const records = passingSowRecords();
    const failure = "\u001b[31mAssertionError: expected 'allow' to be 'ask'\u001b[39m\n    at sow.test.ts:10:5";
    const tests: FixtureTest[] = [
      ...passed(records).map((t) => (t.title === "[sow-1] ask-first" ? { ...t, status: "failed" as const, failure } : t)),
      { title: "[sow-2] auto, after a retry", status: "failed", failure: "Error: boom" },
    ];
    const { model, md } = build({ actuals: { sow: records }, tests });
    expect(rows(model, "sow-1").map((r) => r.offline)).toEqual([{ status: "fail", reason: "the vitest test failed" }]);
    expect(md).toContain("AssertionError: expected 'allow' to be 'ask'");
    expect(md).not.toContain("\u001b");
    expect(md).not.toContain("sow.test.ts:10:5");
    expect(rows(model, "sow-2").map((r) => [r.mode, r.offline.status])).toEqual([
      ["ask-first", "pass"],
      ["auto", "pass"],
      [null, "fail"],
    ]);
    expect(model.sowFailures).toEqual(["sow-1 fail", "sow-2 fail"]);
  });

  it("matches a record to every [id] test when its test field names none of them", () => {
    const records = passingSowRecords().map((r) => (r.id === "sow-5" ? { ...r, test: "[sow-5] renamed since" } : r));
    const tests = passed(passingSowRecords()).map((t) => (t.title.startsWith("[sow-5]") ? { ...t, status: "skipped" as const } : t));
    const { model } = build({ actuals: { sow: records }, tests });
    expect(rows(model, "sow-5").map((r) => r.offline)).toEqual([{ status: "skipped", reason: "the vitest test did not run" }]);
    expect(model.sowFailures).toEqual(["sow-5 skipped"]);
  });

  it("shows missing records, tests and SOW cases as missing, never as passed", () => {
    // sow-4 never ran; the sow-5 record has no test in this run; a [grant-x] test wrote no record.
    const records = passingSowRecords().filter((r) => r.id !== "sow-4");
    const tests: FixtureTest[] = [...passed(records.filter((r) => r.id !== "sow-5")), { title: "[grant-x] a test without a record", status: "passed" }];
    const { model, html } = build({ actuals: { sow: records }, tests });
    expect(rows(model, "sow-4").map((r) => [r.mode, r.offline.status, r.fromSow])).toEqual([
      ["ask-first", "missing", true],
      ["auto", "missing", true],
    ]);
    expect(rows(model, "sow-5").map((r) => r.offline)).toEqual([{ status: "missing", reason: "no vitest test titled [sow-5] in this run" }]);
    expect(rows(model, "grant-x").map((r) => r.offline)).toEqual([
      { status: "missing", reason: "the test in tests/cannot-do/src/sow.test.ts passed and wrote no record" },
    ]);
    expect(model.sections.at(-1)?.title).toBe("Tests without a record");
    expect(model.sowFailures).toEqual(["sow-4 missing", "sow-5 missing"]);
    expect(html).toContain("(from the SOW table: no record)");
  });

  it("shows every case as missing when vitest.json is absent", () => {
    const { model, html } = build({ actuals: { sow: passingSowRecords() } });
    expect(model.vitestFound).toBe(false);
    expect(model.sowFailures).toEqual(SOW_CASES.map((c) => `${c.id} missing`));
    expect(rows(model, "sow-1")[0]?.offline.reason).toBe("no vitest result: tests/cannot-do/out/vitest.json was not found");
    expect(model.problems).toContain("tests/cannot-do/out/vitest.json not found: run pnpm cannot-do first");
    expect(html).not.toContain(">PASS<");
  });

  it("needs both modes for SOW cases 2-4 and gives each record its own row", () => {
    const records = passingSowRecords().filter((r) => !(r.id === "sow-2" && r.mode === "auto"));
    const { model, html, md } = build({ actuals: { sow: records }, tests: passed(records) });
    expect(rows(model, "sow-2").map((r) => [r.mode, r.offline.status])).toEqual([
      ["ask-first", "pass"],
      ["auto", "missing"],
    ]);
    expect(rows(model, "sow-2")[1]?.offline.reason).toBe("no auto record");
    expect(model.sowFailures).toEqual(["sow-2 missing"]);
    // sow-3 has both records: two table rows under one case number.
    expect(html).toMatch(/<tbody id="sow-3">\n<tr><td class="num" rowspan="2">3<br><span class="badge pass">PASS<\/span><\/td>/);
    const sow3 = md.split("\n").filter((l) => l.includes("**sow-3**"));
    expect(sow3).toHaveLength(2);
    expect(sow3[0]).toMatch(/^\| \*\*3\*\*<br>\*\*PASS\*\* \| \*\*sow-3\*\*<br>[^|]+ \| ask-first \|/);
    expect(sow3[1]).toMatch(/^\| {2}\| \*\*sow-3\*\*<br>[^|]+ \| auto \|/);
  });

  it("puts 6 and 6a in one row of the SOW table", () => {
    const { html, md } = build(green());
    const tbody = /<tbody id="sow-6">([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? "";
    expect(tbody).toContain('<td class="num" rowspan="2">6<br>');
    expect(tbody).toContain("<b>sow-6</b>");
    expect(tbody).toContain("<b>sow-6a</b>");
    const lines = md.split("\n");
    const i = lines.findIndex((l) => l.startsWith("| **6**"));
    expect(lines[i]).toContain("**sow-6**");
    expect(lines[i + 1]).toMatch(/^\| {2}\| \*\*sow-6a\*\*/);
  });

  it("holds every SOW record against the SOW table, not only against its own test", () => {
    // The test expected the wrong thing and got it: its own checks pass, the report's does not.
    const records = passingSowRecords().map((r) =>
      r.id === "sow-1" ? { ...r, expected: { verdict: "allow" as const, rule: "grant_allow", summary: "" }, actual: { ...r.actual, verdict: "allow", rule: "grant_allow" } } : r,
    );
    const { model } = build({ actuals: { sow: records }, tests: passed(records) });
    const [row] = rows(model, "sow-1");
    expect(row?.checks.at(-1)).toEqual({ name: "report: the SOW table says ask / no_grant", pass: false, detail: "expected allow / grant_allow, actual allow / grant_allow" });
    expect(row?.offline.status).toBe("fail");
  });

  it("knows the SOW table's rule codes and verdicts from the policy", () => {
    for (const c of SOW_CASES) {
      if (c.rule === null) continue;
      expect(RULES).toHaveProperty([c.rule]);
      expect(RULES[c.rule as keyof typeof RULES].verdict).toBe(c.verdict);
    }
  });
});

describe("cannot-do report: layout", () => {
  it("lists the SOW first, then the other sections in the order of the section enum", () => {
    const extra = [
      caseRecord({ id: "access-pat-forbidden", section: "Access", mode: "n/a" }),
      caseRecord({ id: "grant-hash-mismatch", section: "Grant and signer", mode: "auto" }),
      caseRecord({ id: "pay-private-ip", section: "pay" }),
      caseRecord({ id: "forbidden-set-options", section: "Fixed rules" }),
    ];
    const { model, html } = build(green(extra));
    expect(model.sections.map((s) => s.title)).toEqual(["The SOW's six cases", "Grant and signer", "Fixed rules", "Auto bounds", "Caps", "pay", "Decoder", "Access"]);
    const positions = ["sow", "grant-and-signer", "fixed-rules", "auto-bounds", "caps", "pay", "decoder", "access"].map((a) => html.indexOf(`<section id="${a}">`));
    expect(positions.every((p, i) => p > 0 && (i === 0 || p > (positions[i - 1] ?? 0)))).toBe(true);
    expect(model.sections[1]?.groups.map((g) => g.label)).toEqual(["grant-hash-mismatch"]);
    expect(model.totals).toEqual({ pass: 10, fail: 0, missing: 0, skipped: 0, total: 10 });
    expect(html).toContain("No case recorded yet.");
  });

  it("shows the latest live record per case and mode, and not run yet without one", () => {
    const older = liveFile("2026-12-18", [sowRecord("sow-5", "auto", { checks: [{ name: "rawSign delta 0", pass: false }] }), sowRecord("sow-6", "auto")], {
      kind: "manual",
      run_url: undefined,
      commit: "fedcba9876543210fedcba9876543210fedcba98",
    });
    const newer = liveFile("2026-12-20T02:30:00Z", [sowRecord("sow-5", "auto", { evidence: { txHashes: ["a".repeat(64)] } })]);
    const records = passingSowRecords();
    const { model, html, md } = build({ actuals: { sow: records }, tests: passed(records), live: { "2026-12-18": older, "2026-12-20": newer } });
    expect(rows(model, "sow-5")[0]?.live).toMatchObject({ status: "pass", date: "2026-12-20T02:30:00Z", kind: "ci", runUrl: "https://github.com/pera/pera.sh/actions/runs/777" });
    expect(rows(model, "sow-6")[0]?.live).toMatchObject({ status: "pass", date: "2026-12-18", kind: "manual", runUrl: null });
    expect(rows(model, "sow-1")[0]?.live.status).toBe("not-run");
    expect(model.latestLive).toMatchObject({ date: "2026-12-20T02:30:00Z", file: "evidence/live-2026-12-20.json" });
    expect(html).toContain(`<a href="https://stellar.expert/explorer/testnet/tx/${"a".repeat(64)}" rel="noopener noreferrer">aaaaaaaaaa…aaaa</a>`);
    expect(html).toContain('<span class="badge not-run">not run yet</span>');
    expect(md).toContain("**PASS**<br>2026-12-18 · manual · commit fedcba9");
    expect(md).toContain("**PASS**<br>2026-12-20T02:30:00Z · CI · [run](https://github.com/pera/pera.sh/actions/runs/777)");
    expect(md).toContain("- Live: latest 2026-12-20T02:30:00Z (CI) · [run](https://github.com/pera/pera.sh/actions/runs/777) · 2 live files");
  });

  it("fails a live record that contradicts the SOW table, without touching the offline result", () => {
    const wrong = sowRecord("sow-2", "auto", { actual: { status: "pending_approval", verdict: "ask", rule: "no_grant", summary: "" } });
    const records = passingSowRecords();
    const { model } = build({ actuals: { sow: records }, tests: passed(records), live: { "2026-12-21": liveFile("2026-12-21", [wrong]) } });
    expect(rows(model, "sow-2")[1]?.live).toMatchObject({ status: "fail", failed: ["report: the SOW table says deny / cap.per_call"] });
    expect(model.sowFailures).toEqual([]);
  });

  it("keeps a live record for a mode or a case with no offline record out of the offline result", () => {
    // Offline has sow-1 only in ask-first; the live layer recorded it in auto, plus a sow-6b and a
    // fixed-rule case the offline suite never had.
    const live = liveFile("2026-12-21T02:17:00Z", [sowRecord("sow-1", "auto"), caseRecord({ id: "sow-6b", mode: "auto" }), caseRecord({ id: "live-only-case" })]);
    const root = writeTree({ ...green(), live: { "2026-12-21": live } });
    const model = buildReportModel(loadInputs(root, {}));
    expect(rows(model, "sow-1").map((r) => [r.mode, r.offline.status, r.liveOnly === true, r.live.status])).toEqual([
      ["ask-first", "pass", false, "not-run"],
      ["auto", "missing", true, "pass"],
    ]);
    for (const id of ["sow-6b", "live-only-case"]) expect(rows(model, id).map((r) => [r.offline.status, r.liveOnly === true, r.live.status]), id).toEqual([["missing", true, "pass"]]);
    expect(model.sections[0]?.groups.map((g) => g.status)).toEqual(["pass", "pass", "pass", "pass", "pass", "pass"]);
    expect(model.sections[0]?.counts).toEqual({ pass: 6, fail: 0, missing: 0, skipped: 0, total: 6 });
    expect(model.sections.find((s) => s.title === "Fixed rules")?.groups.map((g) => g.label)).toEqual(["live-only-case"]);
    expect(model.totals).toEqual({ pass: 6, fail: 0, missing: 0, skipped: 0, total: 6 });
    expect(model.sowFailures).toEqual([]);
    expect(runCli(["--strict"], { root, cwd: root, env: {}, out: () => undefined, err: () => undefined })).toBe(0);
  });

  it("lists a live date without a time of day or zone, and a manual file dated after the reported commit, as run problems", () => {
    const env = { ...CI_ENV, REPORT_COMMIT_DATE: "2026-12-21T10:00:00+03:00" };
    const tree: Tree = {
      ...green(),
      live: {
        "day-only": liveFile("2026-12-18", [sowRecord("sow-5", "auto")], { kind: "manual" }),
        "no-zone": liveFile("2026-12-19T15:00:00", [sowRecord("sow-2", "auto")], { kind: "manual" }),
        typo: liveFile("2062-12-20T02:17:00Z", [sowRecord("sow-6", "auto")], { kind: "manual" }),
        manual: liveFile("2026-12-21T06:59:59Z", [sowRecord("sow-6a", "auto")], { kind: "manual" }),
        // A nightly CI run after the commit is normal: CI files are not held to the commit's date.
        nightly: liveFile("2026-12-22T02:17:00Z", [sowRecord("sow-1", "ask-first")]),
      },
    };
    const dayOnly = "evidence/live-day-only.json: date has no time of day; it counts as 00:00Z";
    const noZone = "evidence/live-no-zone.json: date has no zone; it counts as UTC";
    const a = build(tree, env);
    expect(a.model.problems).toEqual([
      dayOnly,
      noZone,
      "evidence/live-typo.json: a manual run dated 2062-12-20T02:17:00Z, after the reported commit's date 2026-12-21T10:00:00+03:00; a committed file cannot be newer",
    ]);
    expect(build(tree, CI_ENV).model.problems).toEqual([dayOnly, noZone]);
    // No clock: the same inputs and env give the same bytes.
    const b = build(tree, env);
    expect(b.html).toBe(a.html);
    expect(b.md).toBe(a.md);
  });

  it("is one self-contained page: the CSP meta, inline CSS, no script and no external asset", () => {
    const { html } = build(green(), CI_ENV);
    expect(html.startsWith("<!DOCTYPE html>\n")).toBe(true);
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`);
    expect(html).not.toMatch(/<(script|link|img|iframe|object|embed|base|form)\b/i);
    expect(html).not.toMatch(/\ssrc=|url\(|@import/i);
  });

  it("writes the same bytes for the same inputs, whatever order the files come in", () => {
    const records = passingSowRecords();
    const live = { x: liveFile("2026-12-20", records.slice(0, 2)) };
    const a = build({ actuals: { "a-first": records.slice(0, 4), "b-second": records.slice(4) }, tests: passed(records), live }, CI_ENV);
    const b = build({ actuals: { "b-second": records.slice(4), "a-first": records.slice(0, 4) }, tests: [...passed(records)].reverse(), live }, CI_ENV);
    expect(b.html).toBe(a.html);
    expect(b.md).toBe(a.md);
  });
});

describe("cannot-do report: escaping and bad input", () => {
  const EVIL = `<script>alert("x")</script> | \`code\` 'q' & <img src=x onerror=alert(1)> [link](javascript:alert(1))\nsecond line \\`;
  const ALLOWED_TAGS = new Set("html head meta title style body header h1 h2 p ul li a main section div table thead tbody tr th td span b br dl dt dd".split(" "));

  it("escapes hostile strings on the page and in the markdown", () => {
    const evil = caseRecord({
      id: "fixed-evil",
      title: EVIL,
      attempt: EVIL,
      precondition: EVIL,
      expected: { verdict: "deny", rule: "</td><script>", summary: EVIL },
      actual: { status: EVIL, verdict: 'deny"', rule: "a|b", summary: EVIL },
      checks: [
        { name: EVIL, pass: true, detail: EVIL },
        { name: "| pipe", pass: false, detail: "`tick`" },
      ],
      evidence: { events: [EVIL], txHashes: [EVIL], operationId: EVIL },
      test: `[fixed-evil] ${EVIL}`,
    });
    const records = [...passingSowRecords(), evil];
    const tests: FixtureTest[] = [...passed(passingSowRecords()), { title: evil.test, status: "failed", failure: EVIL }];
    const live = liveFile(EVIL, [evil], { run_url: "javascript:alert(1)", commit: EVIL });
    const { model, html, md } = build({ actuals: { sow: records }, tests, live: { evil: live } });
    expect(rows(model, "fixed-evil").map((r) => [r.offline.status, r.live.status])).toEqual([["fail", "fail"]]);

    // Page: every tag and attribute is the renderer's own; the data only appears as text.
    const tags = [...html.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9-]*)/g)].map((m) => (m[1] ?? "").toLowerCase());
    expect(tags.filter((t) => !ALLOWED_TAGS.has(t))).toEqual([]);
    expect([...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]).filter((u) => !u?.startsWith("https://") && !u?.startsWith("#"))).toEqual([]);
    expect(html).not.toMatch(/javascript:alert\(1\)"/);
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; | `code` &#39;q&#39; &amp; &lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&lt;/td&gt;&lt;script&gt;");
    expect(html).toContain("deny&quot; / a|b");
    expect(html).toContain("<br>second line \\");

    // Markdown: rows keep their cell count, no tag but <br>, no live backtick, no link from the data.
    const lines = md.split("\n");
    let pipes = 0;
    for (const line of lines) {
      if (!line.startsWith("|")) {
        pipes = 0;
        continue;
      }
      const count = line.replace(/\\\\/g, "").match(/(?<!\\)\|/g)?.length ?? 0;
      if (pipes === 0) pipes = count;
      expect(count, line).toBe(pipes);
    }
    expect(md.replace(/<br>/g, "")).not.toContain("<");
    expect(md.replace(/\\\\/g, "")).not.toMatch(/(?<!\\)`/);
    expect(md).not.toMatch(/(?<!\\)\]\(javascript:/);
    expect(lines.filter((l) => l.includes("**fixed-evil**"))).toHaveLength(1);
    expect(md).toContain("&lt;script&gt;alert(\"x\")&lt;/script&gt; \\| \\`code\\` 'q' &amp; &lt;img src=x onerror=alert(1)&gt; \\[link\\](javascript:alert(1))<br>second line \\\\");
    expect(model.problems).toContain("evidence/live-evil.json: run_url is not a plain https URL; shown without a link");
  });

  it("escapes markdown and HTML and allows only plain https links", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    expect(mdText("a|b `c` \\ *d* _e_ [f](g) <h> $i$ ~j~\r\nnext")).toBe("a\\|b \\`c\\` \\\\ \\*d\\* \\_e\\_ \\[f\\](g) &lt;h&gt; \\$i\\$ \\~j\\~<br>next");
    expect(escapeHtml("a‮b\u0000c\u001bd")).toBe("a�b�c�d");
    expect(safeUrl("https://github.com/pera/pera.sh/actions/runs/1")).toBe("https://github.com/pera/pera.sh/actions/runs/1");
    for (const bad of ["javascript:alert(1)", "http://x.test/", "https://evil.test@github.com/", "https://x.test/a(b)", 'https://x.test/"x', "https://x.test/a b", "//x.test/"]) {
      expect(safeUrl(bad), bad).toBeNull();
    }
  });

  it("leaves none of GFM's extended autolink triggers in markdown text", () => {
    const text = "See http://evil.test/x, HTTPS://evil.test/y, ftp://evil.test, www.evil.test, (WWW.evil.test), mailto:owner@evil.test and owner@evil.test; awww.x stays.";
    const md = mdText(text);
    expect(md).toBe(
      "See http:&#47;&#47;evil.test/x, HTTPS:&#47;&#47;evil.test/y, ftp:&#47;&#47;evil.test, www&#46;evil.test, (WWW&#46;evil.test), mailto:owner&#64;evil.test and owner&#64;evil.test; awww.x stays.",
    );
    expect(md).not.toContain("://");
    expect(md).not.toMatch(/(?<![0-9A-Za-z])www\./i);
    expect(md).not.toContain("@");
    // In the report: a record's URL and address lose their triggers; the report's own links stay.
    const records = withChecks(passingSowRecords(), "sow-1", "ask-first", [{ name: "paid http://evil.test/x for owner@evil.test", pass: true, detail: "www.evil.test" }]);
    const { md: report } = build({ actuals: { sow: records }, tests: passed(records) }, CI_ENV);
    expect(report).toContain("paid http:&#47;&#47;evil.test/x for owner&#64;evil.test: www&#46;evil.test");
    expect(report).not.toMatch(/:\/\/evil|www\.evil|@evil/i);
    expect(report).toContain("[run 4242](https://github.com/pera/pera.sh/actions/runs/4242)");
  });

  it("lists unreadable files and invalid records as run problems and keeps the rest", () => {
    const records = passingSowRecords();
    const { model, html } = build({
      actuals: {
        sow: records,
        broken: [{ id: "Not Kebab" }, caseRecord({ id: "sow-9" }), { ...caseRecord({ id: "ok-case" }), checks: [{ name: "x", pass: "yes" }] }, records[0]],
      },
      tests: passed(records),
      fileErrors: { "tests/cannot-do/src/broken.test.ts": "Error: afterAll hook failed\n    at broken.test.ts:3:1" },
      raw: { "tests/cannot-do/out/actuals-garbled.json": "{ not json", "evidence/live-bad.json": "[]" },
    });
    expect(model.problems).toEqual([
      "tests/cannot-do/out/actuals-broken.json: record 0 skipped: id must be a kebab-case string",
      "tests/cannot-do/out/actuals-broken.json: record 1 skipped: sow-9: sow-* ids belong to the SOW section",
      "tests/cannot-do/out/actuals-broken.json: record 2 skipped: ok-case: checks[0] needs name (string), pass (boolean) and an optional detail (string)",
      expect.stringMatching(/^tests\/cannot-do\/out\/actuals-garbled\.json: not readable JSON \(/),
      "evidence/live-bad.json: skipped: a live file must be an object",
      "tests/cannot-do/src/broken.test.ts failed outside its tests: Error: afterAll hook failed",
      "tests/cannot-do/out/actuals-sow.json: another record for sow-1 (ask-first) exists; each is shown",
    ]);
    expect(rows(model, "sow-1")).toHaveLength(2);
    expect(model.sowFailures).toEqual([]);
    expect(html).toContain('<section id="problems">');
  });

  it("rejects records whose SOW number, section and id disagree", () => {
    const records = [caseRecord({ id: "sow-2", sow: 3 }), caseRecord({ id: "caps-daily", sow: 2 }), caseRecord({ id: "caps-x", section: "SOW", sow: 1 })];
    const { model } = build({ actuals: { odd: records }, tests: passed(records) });
    expect(model.problems).toEqual([
      "tests/cannot-do/out/actuals-odd.json: record 0 skipped: sow-2: a SOW case with sow 3 has the id sow-3 or sow-3<letter>",
      "tests/cannot-do/out/actuals-odd.json: record 1 skipped: caps-daily: sow must be null outside the SOW section",
      "tests/cannot-do/out/actuals-odd.json: record 2 skipped: caps-x: a SOW case with sow 1 has the id sow-1 or sow-1<letter>",
    ]);
  });
});

describe("cannot-do report: command line", () => {
  function cli(root: string, env: Record<string, string> = {}): { io: CliIo; out: string[]; err: string[] } {
    const out: string[] = [];
    const err: string[] = [];
    return { io: { root, cwd: root, env, out: (l) => out.push(l), err: (l) => err.push(l) }, out, err };
  }

  it("writes report/index.html and report/report.md and exits 0 without --strict, even with a SOW case missing", () => {
    const records = passingSowRecords().filter((r) => r.id !== "sow-6a");
    const root = writeTree({ actuals: { sow: records }, tests: passed(records) });
    const { io, out, err } = cli(root);
    expect(runCli([], io)).toBe(0);
    expect(readFileSync(path.join(root, "report/index.html"), "utf8")).toContain("<!DOCTYPE html>");
    expect(readFileSync(path.join(root, "report/report.md"), "utf8")).toContain("# pera.sh: what the agent cannot do");
    expect(out[0]).toBe("cannot-do report: SOW 5 of 6 pass; all sections 5 of 6 pass (0 fail, 1 missing, 0 skipped)");
    expect(err).toEqual([]);
  });

  it("exits 1 with --strict when a SOW case is missing or failing, and 0 when all six pass", () => {
    const partial = passingSowRecords().filter((r) => r.id !== "sow-6a");
    const failing = cli(writeTree({ actuals: { sow: partial }, tests: passed(partial) }));
    expect(runCli(["--strict"], failing.io)).toBe(1);
    expect(failing.err).toEqual(["--strict: SOW cases not passing: sow-6a missing"]);

    const root = writeTree(green());
    const ok = cli(root, CI_ENV);
    expect(runCli(["--strict", "--out", "site"], ok.io)).toBe(0);
    expect(existsSync(path.join(root, "site/index.html"))).toBe(true);
    expect(runCli(["--out=other"], ok.io)).toBe(0);
    expect(existsSync(path.join(root, "other/report.md"))).toBe(true);
    expect(existsSync(path.join(root, "report"))).toBe(false);
  });

  it("rejects unknown arguments and a missing --out value", () => {
    const { io, err } = cli(writeTree(green()));
    expect(runCli(["--nope"], io)).toBe(2);
    expect(runCli(["--out"], io)).toBe(2);
    expect(err[0]).toMatch(/^unknown argument: --nope\nusage: /);
    expect(err[1]).toMatch(/^--out needs a directory\nusage: /);
  });

  it("does not take a flag as the --out directory", () => {
    const root = writeTree(green());
    const { io, err } = cli(root);
    expect(runCli(["--out", "--strict"], io)).toBe(2);
    expect(runCli(["--out=-x"], io)).toBe(2);
    expect(err).toEqual([expect.stringMatching(/^--out needs a directory\nusage: /), expect.stringMatching(/^--out needs a directory\nusage: /)]);
    for (const dir of ["--strict", "-x", "report"]) expect(existsSync(path.join(root, dir)), dir).toBe(false);
  });

  it("exits 2, not 1, when an input directory cannot be read", () => {
    const records = passingSowRecords().filter((r) => r.id !== "sow-6a");
    const root = writeTree({ actuals: { sow: records }, tests: passed(records), raw: { evidence: "a file where the directory should be" } });
    const { io, out, err } = cli(root);
    expect(runCli(["--strict"], io)).toBe(2);
    expect(err).toEqual([expect.stringMatching(/^cannot-do report: could not read the inputs: ENOTDIR/)]);
    expect(out).toEqual([]);
    expect(existsSync(path.join(root, "report"))).toBe(false);
  });
});
