/**
 * The cannot-do report as markdown (report/report.md): the same tables as the page, one table row per
 * record. Every value goes through mdText, so a pipe, backtick, tag or newline in a record cannot break
 * a row or add markup, and a URL or www. host in it keeps none of the sequences GFM's URL and www.
 * autolinks start from (an e-mail address may still become a mailto: link; see mdText). The report's
 * own links (link()) go only to URLs safeUrl accepts (plain https).
 */
import {
  COLUMNS,
  DASH,
  INTRO,
  STATUS_LABEL,
  TITLE,
  decision,
  evidenceParts,
  explorerUrl,
  firstLine,
  mdText,
  safeUrl,
  shortHash,
  shortSha,
} from "./report-format";
import { SOW_NOTES, type Group, type ReportModel, type Row, type RunMeta, type SectionModel } from "./report-model";

const BR = "<br>";

function link(url: string | null, text: string): string {
  const safe = safeUrl(url);
  return safe === null ? mdText(text) : `[${mdText(text)}](${safe})`;
}
const orDash = (s: string): string => (s.trim() === "" ? DASH : mdText(s));
const label = (status: keyof typeof STATUS_LABEL): string => `**${STATUS_LABEL[status]}**`;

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

function expectedCell(row: Row): string {
  if (row.expected === null) return DASH;
  const parts = [mdText(decision(row.expected.verdict, row.expected.rule))];
  if (row.expected.summary.trim() !== "") parts.push(mdText(row.expected.summary));
  if (row.fromSow) parts.push("(from the SOW table: no record)");
  return parts.join(BR);
}

function actualCell(row: Row): string {
  if (row.actual === null) return DASH;
  const parts = [mdText(decision(row.actual.verdict, row.actual.rule))];
  if (row.actual.summary.trim() !== "") parts.push(mdText(row.actual.summary));
  parts.push(mdText(`status: ${row.actual.status}`));
  return parts.join(BR);
}

function checksCell(row: Row): string {
  const lines = row.checks.map((c) => {
    const detail = c.detail !== undefined && c.detail.trim() !== "" ? `: ${mdText(c.detail)}` : "";
    return `${c.pass ? "✓" : "✗"} ${mdText(c.name)}${detail}`;
  });
  const evidence = row.evidence === null ? [] : evidenceParts(row.evidence);
  if (evidence.length > 0) lines.push(mdText(`evidence: ${evidence.join(" · ")}`));
  return lines.length > 0 ? lines.join(BR) : DASH;
}

function offlineCell(row: Row, run: RunMeta): string {
  const parts = [label(row.offline.status), mdText(row.offline.reason)];
  if (row.test.failure !== null) parts.push(mdText(firstLine(row.test.failure)));
  parts.push(rowRun(run));
  return parts.join(BR);
}

function liveCell(row: Row): string {
  const l = row.live;
  if (l.status === "not-run") return STATUS_LABEL["not-run"];
  const where = [mdText(l.date ?? DASH), l.kind === "manual" ? "manual" : "CI"];
  if (l.runUrl !== null) where.push(link(l.runUrl, "run"));
  else if (l.commit !== null) where.push(`commit ${mdText(shortSha(l.commit))}`);
  const parts = [label(l.status), where.join(" · ")];
  if (l.actual !== null) parts.push(mdText(decision(l.actual.verdict, l.actual.rule)));
  if (l.failed.length > 0) parts.push(`failed: ${mdText(l.failed.join("; "))}`);
  if (l.txHashes.length > 0) parts.push(`tx ${l.txHashes.map((h) => link(explorerUrl(h), shortHash(h))).join(", ")}`);
  return parts.join(BR);
}

function rowCells(row: Row, run: RunMeta): string[] {
  return [
    `**${mdText(row.id)}**${BR}${mdText(row.title)}`,
    mdText(row.mode ?? DASH),
    orDash(row.attempt),
    orDash(row.precondition),
    expectedCell(row),
    actualCell(row),
    checksCell(row),
    offlineCell(row, run),
    liveCell(row),
  ];
}

/** In the SOW table the case number sits on the group's first row only, so 6 and 6a read as one row. */
function groupMd(g: Group, sow: boolean, run: RunMeta): string[] {
  return g.rows.map((row, i) => {
    const cells = rowCells(row, run);
    if (sow) cells.unshift(i === 0 ? `**${mdText(g.label)}**${BR}${label(g.status)}` : "");
    return `| ${cells.join(" | ")} |`;
  });
}

function countsText(s: SectionModel): string {
  const c = s.counts;
  return `${c.pass} of ${c.total} pass offline (${c.fail} fail, ${c.missing} missing, ${c.skipped} skipped).`;
}

function sectionMd(s: SectionModel, run: RunMeta): string[] {
  const out = [`## ${mdText(s.title)}`, "", mdText(s.groups.length > 0 ? `${s.about} ${countsText(s)}` : s.about), ""];
  if (s.groups.length === 0) {
    out.push("No case recorded yet.", "");
  } else {
    const head = [...(s.sow ? ["#"] : []), "Case", "Mode", "Attempt", "Precondition", "Expected", "Actual", "Checks", "Offline", "Live"];
    out.push(`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`);
    for (const g of s.groups) out.push(...groupMd(g, s.sow, run));
    out.push("");
  }
  if (s.sow) out.push(...SOW_NOTES.map((n) => `- ${mdText(n)}`), "");
  return out;
}

function liveSummary(model: ReportModel): string {
  const l = model.latestLive;
  if (l === null) return "not run yet";
  const parts = [`latest ${mdText(l.date)} (${l.kind === "manual" ? "manual" : "CI"})`];
  if (l.runUrl !== null) parts.push(link(l.runUrl, "run"));
  else if (l.commit !== null) parts.push(`commit ${mdText(shortSha(l.commit))}`);
  parts.push(`${model.liveFiles} live file${model.liveFiles === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

export function renderMarkdown(model: ReportModel): string {
  const sow = model.sections.find((s) => s.sow);
  const t = model.totals;
  const out = [`# ${mdText(TITLE)}`, "", mdText(INTRO), ""];
  out.push(`- Offline: ${runLinks(model.run)}${model.vitestFound ? "" : " · no vitest result"}`);
  out.push(`- Live: ${liveSummary(model)}`);
  if (sow) {
    const failing = model.sowFailures.length > 0 ? ` Not passing: ${mdText(model.sowFailures.join(", "))}.` : "";
    out.push(`- SOW: ${sow.counts.pass} of ${sow.counts.total} cases pass offline.${failing}`);
  }
  out.push(`- All sections: ${t.pass} of ${t.total} cases pass offline (${t.fail} fail, ${t.missing} missing, ${t.skipped} skipped).`, "");
  for (const s of model.sections) out.push(...sectionMd(s, model.run));
  if (model.problems.length > 0) out.push("## Run problems", "", ...model.problems.map((p) => `- ${mdText(p)}`), "");
  out.push("## Columns", "", ...COLUMNS.map(([name, text]) => `- **${mdText(name)}**: ${mdText(text)}`));
  return `${out.join("\n")}\n`;
}
