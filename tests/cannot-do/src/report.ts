/**
 * The cannot-do report generator (plan 7, SOW §6.1 and D3.4):
 *
 *   tsx tests/cannot-do/src/report.ts [--out <dir>] [--strict]
 *
 * Reads tests/cannot-do/out/vitest.json (vitest's JSON reporter), every tests/cannot-do/out/actuals-*.json
 * and evidence/live-*.json, and writes report/index.html and report/report.md. Same inputs, same bytes:
 * no clock is read, and the only run data is GitHub Actions' commit and run id and the commit's date
 * (REPORT_COMMIT_DATE). Without --strict it exits 0 once the report is written; with --strict it exits
 * 1 when any SOW case does not pass offline (missing, failing or skipped). Bad arguments, inputs that
 * cannot be read and a report that cannot be written exit 2.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderHtml } from "./report-html";
import { renderMarkdown } from "./report-markdown";
import { buildReportModel, runMetaFromEnv, type ReportInputs, type ReportModel } from "./report-model";
import { parseCaseRecord, parseLiveFile, parseVitestJson, type CaseRecord, type Parsed } from "./report-types";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const OUT_DIR = "tests/cannot-do/out";
export const EVIDENCE_DIR = "evidence";
const USAGE = "usage: tsx tests/cannot-do/src/report.ts [--out <dir>] [--strict]";

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Sorted by code unit: directory order differs between machines, the report must not. */
function listJson(dir: string, prefix: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.startsWith(prefix) && d.name.endsWith(".json"))
    .map((d) => d.name)
    .sort();
}

function readJson(file: string): Parsed<unknown> {
  try {
    return { ok: true, value: JSON.parse(readFileSync(file, "utf8")) as unknown };
  } catch (e) {
    return { ok: false, error: `not readable JSON (${errorText(e)})` };
  }
}

function parseRecords(values: unknown[], file: string, problems: string[]): CaseRecord[] {
  const records: CaseRecord[] = [];
  values.forEach((v, i) => {
    const parsed = parseCaseRecord(v);
    if (parsed.ok) records.push(parsed.value);
    else problems.push(`${file}: record ${i} skipped: ${parsed.error}`);
  });
  return records;
}

/**
 * Reads every input under `root`. An unreadable file or an invalid record becomes a problem line; an
 * input directory that cannot be listed (not a directory, no permission) throws, and runCli exits 2.
 */
export function loadInputs(root: string, env: Record<string, string | undefined>): ReportInputs {
  const problems: string[] = [];
  const repoPath = (file: string): string => {
    const r = path.relative(root, file);
    return r !== "" && !r.startsWith("..") && !path.isAbsolute(r) ? r.split(path.sep).join("/") : path.basename(file);
  };

  let vitest: ReportInputs["vitest"] = null;
  const vitestFile = `${OUT_DIR}/vitest.json`;
  if (!existsSync(path.join(root, vitestFile))) {
    problems.push(`${vitestFile} not found: run pnpm cannot-do first`);
  } else {
    const json = readJson(path.join(root, vitestFile));
    const parsed = json.ok ? parseVitestJson(json.value, repoPath) : json;
    if (parsed.ok) vitest = parsed.value;
    else problems.push(`${vitestFile}: ${parsed.error}`);
  }

  const actuals: ReportInputs["actuals"] = [];
  for (const name of listJson(path.join(root, OUT_DIR), "actuals-")) {
    const file = `${OUT_DIR}/${name}`;
    const json = readJson(path.join(root, file));
    if (!json.ok) problems.push(`${file}: ${json.error}`);
    else if (!Array.isArray(json.value)) problems.push(`${file}: must hold a JSON array of case records`);
    else actuals.push({ file, records: parseRecords(json.value, file, problems) });
  }

  const live: ReportInputs["live"] = [];
  for (const name of listJson(path.join(root, EVIDENCE_DIR), "live-")) {
    const file = `${EVIDENCE_DIR}/${name}`;
    const json = readJson(path.join(root, file));
    const parsed = json.ok ? parseLiveFile(json.value) : json;
    if (!parsed.ok) problems.push(`${file}: skipped: ${parsed.error}`);
    else live.push({ file, meta: parsed.value.meta, records: parseRecords(parsed.value.records, file, problems) });
  }

  return { vitest, actuals, live, run: runMetaFromEnv(env), problems };
}

export function writeReport(model: ReportModel, outDir: string): { html: string; md: string } {
  mkdirSync(outDir, { recursive: true });
  const html = path.join(outDir, "index.html");
  const md = path.join(outDir, "report.md");
  writeFileSync(html, renderHtml(model));
  writeFileSync(md, renderMarkdown(model));
  return { html, md };
}

export interface CliIo {
  root: string;
  cwd: string;
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  err: (line: string) => void;
}

/**
 * Exit codes: 0 report written, 1 --strict and a SOW case does not pass, 2 bad arguments, the inputs
 * could not be read or the report could not be written. Exit 1 therefore always means a SOW case.
 * Only counts, ids and paths are printed: record text never reaches the console, where a CI runner
 * would read a line starting with "::" as a workflow command.
 */
export function runCli(argv: string[], io: CliIo): number {
  let outDir = path.join(io.root, "report");
  let strict = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--strict") {
      strict = true;
    } else if (arg === "--out" || arg.startsWith("--out=")) {
      const value = arg === "--out" ? argv[(i += 1)] : arg.slice("--out=".length);
      // A flag is never a directory: `--out --strict` must not write ./--strict and drop --strict.
      if (value === undefined || value === "" || value.startsWith("-")) {
        io.err(`--out needs a directory\n${USAGE}`);
        return 2;
      }
      outDir = path.resolve(io.cwd, value);
    } else if (arg === "--help" || arg === "-h") {
      io.out(USAGE);
      return 0;
    } else {
      io.err(`unknown argument: ${arg}\n${USAGE}`);
      return 2;
    }
  }

  let model: ReportModel;
  try {
    model = buildReportModel(loadInputs(io.root, io.env));
  } catch (e) {
    // An uncaught throw would exit 1, which a CI script reads as a failing SOW case.
    io.err(`cannot-do report: could not read the inputs: ${errorText(e)}`);
    return 2;
  }
  let written: { html: string; md: string };
  try {
    written = writeReport(model, outDir);
  } catch (e) {
    io.err(`cannot-do report: could not write ${outDir}: ${errorText(e)}`);
    return 2;
  }
  const sow = model.sections.find((s) => s.sow)?.counts;
  const t = model.totals;
  io.out(
    `cannot-do report: SOW ${sow?.pass ?? 0} of ${sow?.total ?? 0} pass; all sections ${t.pass} of ${t.total} pass (${t.fail} fail, ${t.missing} missing, ${t.skipped} skipped)`,
  );
  io.out(`wrote ${written.html} and ${written.md}`);
  if (model.problems.length > 0) io.out(`${model.problems.length} run problem(s), listed in the report`);
  if (strict && model.sowFailures.length > 0) {
    io.err(`--strict: SOW cases not passing: ${model.sowFailures.join(", ")}`);
    return 1;
  }
  return 0;
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exitCode = runCli(process.argv.slice(2), {
    root: ROOT,
    cwd: process.cwd(),
    env: process.env,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
}
