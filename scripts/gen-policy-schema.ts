/**
 * The generated reference of docs/policy-schema.md (SOW D3.3, plan 8), written from packages/policy so
 * it cannot drift from the code: the rule codes (rules.ts), the default policy (defaults.ts), the fixed
 * bounds (limits.ts, schema.ts) and the policy and grant-rules JSON Schemas (z.toJSONSchema over
 * schema.ts). Only the text between the BEGIN and END marker lines is rewritten; the rest of the page
 * is written by hand.
 *
 *   pnpm docs:policy-schema            rewrite the block
 *   pnpm docs:policy-schema --check    exit 1 when the block is stale; writes nothing
 *   ... --file <path>                  another markdown file with the same markers (tests)
 *
 * Exit codes: 0 up to date or rewritten, 1 stale (--check), 2 usage, file or marker error.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BASE_FEE_STROOPS, LEDGER_SECONDS } from "@pera/core/constants";
import { ContractIdSchema, GAddressSchema } from "@pera/core/types";
import {
  AUTO_CLASSIC_FEE_FACTOR,
  AUTO_MAX_AUTH_LEDGERS,
  AUTO_MAX_SLIPPAGE_BPS,
  AUTO_MAX_TX_SECONDS,
  AUTO_SOROBAN_FEE_FACTOR,
  DomainSchema,
  GRANT_DEFAULT_DAYS,
  GRANT_MAX_DAYS,
  GrantRulesSchema,
  PolicySchema,
  RULES,
  RULE_CODES,
  X402_MAX_TIMEOUT_SECONDS,
  assetLabel,
  defaultPolicy,
  defaultRegistry,
  formatAmount,
} from "@pera/policy";
import { z } from "zod";

const ROOT = path.resolve(import.meta.dirname, "..");
export const DEFAULT_DOC = path.join(ROOT, "docs", "policy-schema.md");

/** Whole lines in the page; the block is everything between them. */
export const BEGIN_MARKER =
  "<!-- BEGIN GENERATED: scripts/gen-policy-schema.ts writes this block from packages/policy. Do not edit it here: change the code, then run pnpm docs:policy-schema. -->";
export const END_MARKER = "<!-- END GENERATED -->";

const USAGE = [
  "usage: tsx scripts/gen-policy-schema.ts [--check] [--file <path>]",
  "  (no flag)      rewrite the generated block of docs/policy-schema.md",
  "  --check        exit 1 if the block is stale; writes nothing",
  "  --file <path>  another markdown file with the same markers",
].join("\n");

// ── rendering ──────────────────────────────────────────────────────────────

/** Evaluation steps as rules.ts numbers them; 0 is the pipeline, not evaluate(). */
const STEP_LABELS = { 0: "pipeline", 1: "1 fixed rules", 2: "2 allowlists", 3: "3 caps", 4: "4 allow conditions" } as const;

/** Table cell text: a pipe would end the cell, and `pera.*` must not start emphasis. */
const cell = (s: string): string => s.replace(/[\\|*]/g, (c) => `\\${c}`);

function ruleCodesSection(): string {
  const counts = { deny: 0, ask: 0, allow: 0 };
  const rows = RULE_CODES.map((code) => {
    const rule = RULES[code];
    counts[rule.verdict] += 1;
    return `| \`${code}\` | ${rule.verdict} | ${STEP_LABELS[rule.stage]} | ${cell(rule.text)} |`;
  });
  return [
    "### Rule codes",
    "",
    `Every code in \`packages/policy/src/rules.ts\`, in its order: ${RULE_CODES.length} codes, ${counts.deny} deny, ${counts.ask} ask, ${counts.allow} allow. ` +
      "A decision's reason starts with the meaning shown here and may add a detail. An ask code names the first allow condition that failed.",
    "",
    "| Code | Verdict | Step | Meaning |",
    "|---|---|---|---|",
    ...rows,
  ].join("\n");
}

function defaultPolicySection(): string {
  const policy = defaultPolicy();
  const registry = defaultRegistry();
  const rows = Object.keys(policy.perCall)
    .sort()
    .map((asset) => {
      const amount = (stroops: string) => `${formatAmount(asset, BigInt(stroops), registry)} (\`${stroops}\` stroops)`;
      return `| ${assetLabel(asset, registry)} | \`${asset}\` | ${amount(policy.perCall[asset]!)} | ${amount(policy.daily[asset]!)} |`;
    });
  return [
    "### Default policy",
    "",
    "`defaultPolicy()` from `packages/policy/src/defaults.ts`, called without a demo contract or demo resource host:",
    "",
    "```json",
    JSON.stringify(policy, null, 2),
    "```",
    "",
    "| Asset | Contract id | perCall | daily |",
    "|---|---|---|---|",
    ...rows,
  ].join("\n");
}

function boundsSection(): string {
  const rows: [bound: string, value: string, source: string][] = [
    ["Grant length when the owner picks none", `${GRANT_DEFAULT_DAYS} days`, "`GRANT_DEFAULT_DAYS`"],
    ["Longest grant (`expiresAt` minus `createdAt`)", `${GRANT_MAX_DAYS} days`, "`GRANT_MAX_DAYS`"],
    ["x402 offer `maxTimeoutSeconds` (fixed rule)", `more than 0, at most ${X402_MAX_TIMEOUT_SECONDS} s`, "`X402_MAX_TIMEOUT_SECONDS`"],
    ["Auto: a transaction's `maxTime`", `at most ${AUTO_MAX_TX_SECONDS} s ahead and not after \`expiresAt\``, "`AUTO_MAX_TX_SECONDS`"],
    [
      "Auto: authorization and allowance expiry",
      `at most ${AUTO_MAX_AUTH_LEDGERS} ledgers ahead (about ${AUTO_MAX_AUTH_LEDGERS * LEDGER_SECONDS} s at ${LEDGER_SECONDS} s a ledger) and within the ledgers left before \`expiresAt\``,
      "`AUTO_MAX_AUTH_LEDGERS`",
    ],
    ["Auto: Soroban transaction fee", `at most ${AUTO_SOROBAN_FEE_FACTOR} × the simulated fee`, "`AUTO_SOROBAN_FEE_FACTOR`"],
    ["Auto: classic transaction fee", `at most operations × ${BASE_FEE_STROOPS} × ${AUTO_CLASSIC_FEE_FACTOR} stroops`, "`BASE_FEE_STROOPS`, `AUTO_CLASSIC_FEE_FACTOR`"],
    ["Auto: swap slippage", `at most ${AUTO_MAX_SLIPPAGE_BPS} bps`, "`AUTO_MAX_SLIPPAGE_BPS`"],
  ];
  return [
    "### Fixed bounds",
    "",
    "Not owner-configurable (`packages/policy/src/limits.ts`, `schema.ts`; ledger time and base fee from `packages/core/src/constants.ts`).",
    "",
    "| Bound | Value | Constant |",
    "|---|---|---|",
    ...rows.map(([bound, value, source]) => `| ${bound} | ${value} | ${source} |`),
  ].join("\n");
}

/**
 * JSON Schema of the input a schema accepts. Refinements have no JSON Schema form, so the StrKey checks
 * would vanish: the override adds their pattern (the checksum stays a server check) and says what the
 * domain transform does. The override runs once per schema object, and every reuse shares its result.
 */
export function jsonSchemaOf(schema: z.ZodType, title: string): Record<string, unknown> {
  const generated = z.toJSONSchema(schema, {
    io: "input",
    target: "draft-2020-12",
    override: (ctx) => {
      const s: unknown = ctx.zodSchema;
      if (s === GAddressSchema) {
        Object.assign(ctx.jsonSchema, { pattern: "^G[A-Z2-7]{55}$", description: "Stellar account id (G…). The server also checks the StrKey checksum." });
      } else if (s === ContractIdSchema) {
        Object.assign(ctx.jsonSchema, { pattern: "^C[A-Z2-7]{55}$", description: "Soroban contract id (C…). The server also checks the StrKey checksum." });
      } else if (s === DomainSchema) {
        Object.assign(ctx.jsonSchema, {
          description: "Host name such as api.example.com or *.example.com. The server stores it lower-case and in punycode and refuses IP literals, ports, paths and single-label names.",
        });
      }
    },
  }) as Record<string, unknown>;
  const { $schema, ...rest } = generated;
  return { $schema, title, ...rest };
}

function schemaSection(heading: string, intro: string, json: Record<string, unknown>): string {
  return [heading, "", intro, "", "```json", JSON.stringify(json, null, 2), "```"].join("\n");
}

/** The text between the marker lines: a blank line, the sections, a blank line. */
export function renderBlock(): string {
  const sections = [
    ruleCodesSection(),
    defaultPolicySection(),
    boundsSection(),
    schemaSection(
      "### Policy JSON Schema",
      "`z.toJSONSchema(PolicySchema, { io: \"input\" })`: what the policy schema accepts. The cross-field checks (perCall and daily name the same assets, daily at least perCall) have no JSON Schema form.",
      jsonSchemaOf(PolicySchema, "pera policy"),
    ),
    schemaSection(
      "### Grant rules JSON Schema",
      "`z.toJSONSchema(GrantRulesSchema, { io: \"input\" })`. Not expressible here: the cap checks above, `expiresAt` after `createdAt` and at most " +
        `${GRANT_MAX_DAYS} days later, and the normalised form a published rule set must already have (sorted unique lists, lower-case \`bridgeDestination\`).`,
      jsonSchemaOf(GrantRulesSchema, "pera grant rules"),
    ),
  ];
  return `\n${sections.join("\n\n")}\n\n`;
}

// ── the marked block ───────────────────────────────────────────────────────

/** Start offsets of `line` where it stands alone on a line of `text`. */
function lineOffsets(text: string, line: string): number[] {
  const out: number[] = [];
  for (let at = text.indexOf(line); at !== -1; at = text.indexOf(line, at + 1)) {
    const startsLine = at === 0 || text[at - 1] === "\n";
    const end = at + line.length;
    const endsLine = end === text.length || text[end] === "\n";
    if (startsLine && endsLine) out.push(at);
  }
  return out;
}

export type LocatedBlock = { before: string; block: string; after: string };

/**
 * Splits `doc` (CRLF read as LF) around the block: `before` ends with the BEGIN line, `after` starts
 * with the END line. Exactly one of each, BEGIN first, or an error that says what is wrong.
 */
export function locateBlock(doc: string): LocatedBlock | { error: string } {
  const text = doc.replace(/\r\n/g, "\n");
  const begins = lineOffsets(text, BEGIN_MARKER);
  const ends = lineOffsets(text, END_MARKER);
  if (begins.length !== 1 || ends.length !== 1) {
    return { error: `expected one BEGIN GENERATED line and one END GENERATED line, found ${begins.length} and ${ends.length}` };
  }
  const blockStart = begins[0]! + BEGIN_MARKER.length + 1;
  const blockEnd = ends[0]!;
  if (blockEnd < blockStart) return { error: "the END GENERATED line comes before the BEGIN GENERATED line" };
  return { before: text.slice(0, blockStart), block: text.slice(blockStart, blockEnd), after: text.slice(blockEnd) };
}

// ── command line ───────────────────────────────────────────────────────────

export interface RunIo {
  log: (line: string) => void;
  error: (line: string) => void;
}

type Args = { help: true } | { help: false; check: boolean; file: string };

function parseArgs(argv: readonly string[]): Args | { error: string } {
  let check = false;
  let file = DEFAULT_DOC;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--check") check = true;
    else if (arg === "--file") {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) return { error: "--file needs a path" };
      file = path.resolve(value);
    } else if (arg.startsWith("--file=") && arg.length > "--file=".length) file = path.resolve(arg.slice("--file=".length));
    else return { error: `unknown argument: ${arg}` };
  }
  return { help: false, check, file };
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The whole command; returns the exit code so tests can call it in-process. */
export function run(argv: readonly string[], io: RunIo = { log: (l) => console.log(l), error: (l) => console.error(l) }): number {
  const args = parseArgs(argv);
  if ("error" in args) {
    io.error(`gen-policy-schema: ${args.error}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    io.log(USAGE);
    return 0;
  }
  const shown = path.relative(process.cwd(), args.file) || args.file;
  let doc: string;
  try {
    doc = readFileSync(args.file, "utf8");
  } catch (e) {
    io.error(`gen-policy-schema: cannot read ${shown}: ${errorText(e)}`);
    return 2;
  }
  const located = locateBlock(doc);
  if ("error" in located) {
    io.error(`gen-policy-schema: ${shown}: ${located.error}`);
    return 2;
  }
  const fresh = renderBlock();
  if (located.block === fresh) {
    io.log(`gen-policy-schema: ${shown} is up to date`);
    return 0;
  }
  if (args.check) {
    io.error(`gen-policy-schema: the generated block of ${shown} is stale: run pnpm docs:policy-schema and commit the result`);
    return 1;
  }
  try {
    writeFileSync(args.file, located.before + fresh + located.after);
  } catch (e) {
    io.error(`gen-policy-schema: cannot write ${shown}: ${errorText(e)}`);
    return 2;
  }
  io.log(`gen-policy-schema: ${shown} updated`);
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = run(process.argv.slice(2));
}
