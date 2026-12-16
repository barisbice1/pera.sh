/**
 * The cannot-do report as one self-contained page: inline CSS, no script, no external asset, and a
 * Content-Security-Policy that allows nothing but inline styles. Every value from a record, a live
 * file or vitest goes through escapeHtml; only plain https URLs become links.
 */
import {
  COLUMNS,
  DASH,
  INTRO,
  STATUS_LABEL,
  TITLE,
  decision,
  escapeHtml,
  evidenceParts,
  explorerUrl,
  firstLine,
  htmlText,
  safeUrl,
  shortHash,
  shortSha,
} from "./report-format";
import { SOW_NOTES, type Group, type LiveStatus, type OfflineStatus, type ReportModel, type Row, type RunMeta, type SectionModel } from "./report-model";

const CSP = "default-src 'none'; style-src 'unsafe-inline'";

const CSS = `
:root { color-scheme: light dark; --fg: #1f2328; --muted: #59636e; --bg: #ffffff; --line: #d1d9e0; --head: #f6f8fa; --pass: #1a7f37; --fail: #cf222e; --missing: #9a6700; --idle: #59636e; }
@media (prefers-color-scheme: dark) { :root { --fg: #e6edf3; --muted: #9198a1; --bg: #0d1117; --line: #3d444d; --head: #151b23; --pass: #3fb950; --fail: #f85149; --missing: #d29922; --idle: #9198a1; } }
* { box-sizing: border-box; }
body { margin: 0; padding: 24px; font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); background: var(--bg); }
h1 { font-size: 22px; margin: 0 0 8px; }
h2 { font-size: 18px; margin: 32px 0 4px; }
p { margin: 4px 0 8px; max-width: 72em; }
a { color: inherit; }
.muted { color: var(--muted); }
.wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; min-width: 1100px; }
th, td { border: 1px solid var(--line); padding: 6px 8px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
th { background: var(--head); font-weight: 600; white-space: nowrap; }
tbody { border-top: 3px solid var(--line); }
td.num { font-weight: 700; text-align: center; white-space: nowrap; }
td.case { min-width: 10em; }
ul { margin: 0; padding-left: 18px; }
.checks { list-style: none; padding-left: 0; }
.badge { font-weight: 700; font-size: 12px; letter-spacing: 0.03em; }
.pass { color: var(--pass); }
.fail { color: var(--fail); }
.missing { color: var(--missing); }
.skipped, .not-run { color: var(--idle); }
dt { font-weight: 600; margin-top: 6px; }
dd { margin: 0 0 0 16px; }
`;

const badge = (status: OfflineStatus | LiveStatus): string => `<span class="badge ${status}">${STATUS_LABEL[status]}</span>`;
const muted = (s: string): string => `<span class="muted">${htmlText(s)}</span>`;
function link(url: string | null, text: string): string {
  const safe = safeUrl(url);
  return safe === null ? escapeHtml(text) : `<a href="${escapeHtml(safe)}" rel="noopener noreferrer">${escapeHtml(text)}</a>`;
}
const orDash = (s: string): string => (s.trim() === "" ? DASH : htmlText(s));

function runLinks(run: RunMeta): string {
  const parts: string[] = [];
  if (run.commit) parts.push(link(run.commit.url, `commit ${shortSha(run.commit.sha)}`));
  if (run.run) parts.push(link(run.run.url, `run ${run.run.id}`));
  return parts.length > 0 ? parts.join(" · ") : "local run";
}

/** Per row only the run: the header already names the commit. */
function rowRun(run: RunMeta): string {
  if (run.run) return link(run.run.url, `run ${run.run.id}`);
  if (run.commit) return link(run.commit.url, `commit ${shortSha(run.commit.sha)}`);
  return "local run";
}

function caseCell(row: Row): string {
  return `<b>${escapeHtml(row.id)}</b><br>${htmlText(row.title)}`;
}

function expectedCell(row: Row): string {
  if (row.expected === null) return DASH;
  const parts = [htmlText(decision(row.expected.verdict, row.expected.rule))];
  if (row.expected.summary.trim() !== "") parts.push(muted(row.expected.summary));
  if (row.fromSow) parts.push(muted("(from the SOW table: no record)"));
  return parts.join("<br>");
}

function actualCell(row: Row): string {
  if (row.actual === null) return DASH;
  const parts = [htmlText(decision(row.actual.verdict, row.actual.rule))];
  if (row.actual.summary.trim() !== "") parts.push(muted(row.actual.summary));
  parts.push(muted(`status: ${row.actual.status}`));
  return parts.join("<br>");
}

function checksCell(row: Row): string {
  const items = row.checks.map((c) => {
    const detail = c.detail !== undefined && c.detail.trim() !== "" ? `<br>${muted(c.detail)}` : "";
    return `<li class="${c.pass ? "pass" : "fail"}">${c.pass ? "✓" : "✗"} ${htmlText(c.name)}${detail}</li>`;
  });
  const evidence = row.evidence === null ? [] : evidenceParts(row.evidence);
  const list = items.length > 0 ? `<ul class="checks">${items.join("")}</ul>` : DASH;
  return evidence.length > 0 ? `${list}<div class="muted">${htmlText(evidence.join(" · "))}</div>` : list;
}

function offlineCell(row: Row, run: RunMeta): string {
  const parts = [badge(row.offline.status), muted(row.offline.reason)];
  if (row.test.failure !== null) parts.push(muted(firstLine(row.test.failure)));
  parts.push(rowRun(run));
  return parts.join("<br>");
}

function liveCell(row: Row): string {
  const l = row.live;
  if (l.status === "not-run") return badge("not-run");
  const where = [escapeHtml(l.date ?? DASH), l.kind === "manual" ? "manual" : "CI"];
  if (l.runUrl !== null) where.push(link(l.runUrl, "run"));
  else if (l.commit !== null) where.push(`commit ${escapeHtml(shortSha(l.commit))}`);
  const parts = [badge(l.status), where.join(" · ")];
  if (l.actual !== null) parts.push(muted(decision(l.actual.verdict, l.actual.rule)));
  if (l.failed.length > 0) parts.push(`<span class="fail">failed: ${htmlText(l.failed.join("; "))}</span>`);
  if (l.txHashes.length > 0) parts.push(`tx ${l.txHashes.map((h) => link(explorerUrl(h), shortHash(h))).join(", ")}`);
  return parts.join("<br>");
}

function rowCells(row: Row, run: RunMeta): string[] {
  return [
    `<td class="case">${caseCell(row)}</td>`,
    `<td>${escapeHtml(row.mode ?? DASH)}</td>`,
    `<td>${orDash(row.attempt)}</td>`,
    `<td>${orDash(row.precondition)}</td>`,
    `<td>${expectedCell(row)}</td>`,
    `<td>${actualCell(row)}</td>`,
    `<td>${checksCell(row)}</td>`,
    `<td>${offlineCell(row, run)}</td>`,
    `<td>${liveCell(row)}</td>`,
  ];
}

/** One tbody per group; in the SOW table the case number spans the group, so 6 and 6a read as one row. */
function groupHtml(g: Group, sow: boolean, run: RunMeta): string {
  const rows = g.rows.map((row, i) => {
    const cells = rowCells(row, run);
    if (sow && i === 0) cells.unshift(`<td class="num" rowspan="${g.rows.length}">${escapeHtml(g.label)}<br>${badge(g.status)}</td>`);
    return `<tr>${cells.join("")}</tr>`;
  });
  return `<tbody id="${escapeHtml(g.anchor)}">\n${rows.join("\n")}\n</tbody>`;
}

function countsText(s: { counts: SectionModel["counts"] }): string {
  const c = s.counts;
  return `${c.pass} of ${c.total} pass offline (${c.fail} fail, ${c.missing} missing, ${c.skipped} skipped).`;
}

function sectionHtml(s: SectionModel, run: RunMeta): string {
  const about = s.groups.length > 0 ? `${s.about} ${countsText(s)}` : s.about;
  const out = [`<section id="${escapeHtml(s.anchor)}">`, `<h2>${escapeHtml(s.title)}</h2>`, `<p class="muted">${htmlText(about)}</p>`];
  if (s.groups.length === 0) {
    out.push("<p>No case recorded yet.</p>");
  } else {
    const head = [...(s.sow ? ["#"] : []), "Case", "Mode", "Attempt", "Precondition", "Expected", "Actual", "Checks", "Offline", "Live"];
    out.push('<div class="wrap"><table>', `<thead><tr>${head.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead>`);
    for (const g of s.groups) out.push(groupHtml(g, s.sow, run));
    out.push("</table></div>");
  }
  if (s.sow) out.push(`<ul class="muted">${SOW_NOTES.map((n) => `<li>${htmlText(n)}</li>`).join("")}</ul>`);
  out.push("</section>");
  return out.join("\n");
}

function liveSummary(model: ReportModel): string {
  const l = model.latestLive;
  if (l === null) return "not run yet";
  const parts = [`latest ${escapeHtml(l.date)} (${l.kind === "manual" ? "manual" : "CI"})`];
  if (l.runUrl !== null) parts.push(link(l.runUrl, "run"));
  else if (l.commit !== null) parts.push(`commit ${escapeHtml(shortSha(l.commit))}`);
  parts.push(`${model.liveFiles} live file${model.liveFiles === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

export function renderHtml(model: ReportModel): string {
  const sow = model.sections.find((s) => s.sow);
  const t = model.totals;
  const out = [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${CSP}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${escapeHtml(TITLE)}</title>`,
    `<style>${CSS}</style>`,
    "</head>",
    "<body>",
    "<header>",
    `<h1>${escapeHtml(TITLE)}</h1>`,
    `<p>${htmlText(INTRO)}</p>`,
    "<ul>",
    `<li>Offline: ${runLinks(model.run)}${model.vitestFound ? "" : " · no vitest result"}</li>`,
    `<li>Live: ${liveSummary(model)}</li>`,
    sow ? `<li>SOW: ${sow.counts.pass} of ${sow.counts.total} cases pass offline.${model.sowFailures.length > 0 ? ` Not passing: ${htmlText(model.sowFailures.join(", "))}.` : ""}</li>` : "",
    `<li>All sections: ${t.pass} of ${t.total} cases pass offline (${t.fail} fail, ${t.missing} missing, ${t.skipped} skipped).</li>`,
    "</ul>",
    `<p>${model.sections.map((s) => `<a href="#${escapeHtml(s.anchor)}">${escapeHtml(s.title)}</a>`).join(" · ")}${model.problems.length > 0 ? ' · <a href="#problems">Run problems</a>' : ""} · <a href="#columns">Columns</a></p>`,
    "</header>",
    "<main>",
    ...model.sections.map((s) => sectionHtml(s, model.run)),
  ];
  if (model.problems.length > 0) {
    out.push('<section id="problems">', "<h2>Run problems</h2>", `<ul>${model.problems.map((p) => `<li>${htmlText(p)}</li>`).join("")}</ul>`, "</section>");
  }
  out.push(
    '<section id="columns">',
    "<h2>Columns</h2>",
    `<dl>${COLUMNS.map(([name, text]) => `<dt>${escapeHtml(name)}</dt><dd>${htmlText(text)}</dd>`).join("")}</dl>`,
    "</section>",
    "</main>",
    "</body>",
    "</html>",
  );
  return `${out.filter((line) => line !== "").join("\n")}\n`;
}
