import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  GrantRulesSchema,
  PolicySchema,
  RULE_CODES,
  buildGrantRules,
  canonicalize,
  defaultPolicy,
  grantRulesHash,
  sha256Hex,
  verifyGrantRules,
} from "@pera/policy";
import { StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { BEGIN_MARKER, DEFAULT_DOC, END_MARKER, jsonSchemaOf, locateBlock, renderBlock, run, type RunIo } from "./gen-policy-schema";

const ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPT = path.join(ROOT, "scripts", "gen-policy-schema.ts");
const TSX = path.join(ROOT, "node_modules", ".bin", "tsx");
/** Starting tsx and loading the policy package can take many seconds on a busy machine. */
const CLI_TIMEOUT_MS = 120_000;

const doc = readFileSync(DEFAULT_DOC, "utf8");

/** The script exactly as `pnpm docs:policy-schema` runs it. */
function cli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(TSX, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8", timeout: CLI_TIMEOUT_MS });
  if (r.error) throw r.error;
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const quietIo = (): RunIo => ({ log: () => {}, error: () => {} });

function located(text: string) {
  const l = locateBlock(text);
  if ("error" in l) throw new Error(l.error);
  return l;
}

/** The page without its generated block: the hand-written part. */
const handWritten = (): string => {
  const l = located(doc);
  return l.before + l.after;
};

/** The fenced block right after `<!-- worked-example: <label> -->`. */
function example(label: string): string {
  const marker = `<!-- worked-example: ${label} -->`;
  const at = doc.indexOf(marker);
  if (at === -1) throw new Error(`docs/policy-schema.md has no ${marker}`);
  const m = /^\s*```[a-z]*\n([\s\S]*?)\n```/.exec(doc.slice(at + marker.length));
  if (!m) throw new Error(`no fenced block right after ${marker}`);
  return m[1]!;
}

/** Walks plain JSON objects; undefined once a key is missing. */
const at = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((v, k) => (typeof v === "object" && v !== null ? (v as Record<string, unknown>)[k] : undefined), value);

describe("gen-policy-schema", () => {
  it("finds docs/policy-schema.md up to date: --check exits 0", () => {
    const r = cli(["--check"]);
    expect(r.status, r.stderr).toBe(0);
  }, CLI_TIMEOUT_MS);

  it("exits 1 on a stale block with --check and writes nothing; without --check it rewrites the block", () => {
    const page = located(doc);
    const stale = `${page.before}\nstale\n\n${page.after}`;
    const dir = mkdtempSync(path.join(tmpdir(), "pera-policy-schema-"));
    try {
      const file = path.join(dir, "policy-schema.md");
      writeFileSync(file, stale);
      const checked = cli(["--check", "--file", file]);
      expect(checked.status, checked.stderr).toBe(1);
      expect(checked.stderr).toContain("stale");
      expect(readFileSync(file, "utf8")).toBe(stale);

      const written = cli(["--file", file]);
      expect(written.status, written.stderr).toBe(0);
      expect(readFileSync(file, "utf8")).toBe(page.before + renderBlock() + page.after);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 2 * CLI_TIMEOUT_MS);

  it("exits 2 on unknown arguments and unreadable files", () => {
    expect(run(["--frobnicate"], quietIo())).toBe(2);
    expect(run(["--file"], quietIo())).toBe(2);
    expect(run(["--file", path.join(tmpdir(), `pera-no-such-policy-schema-${process.pid}-${Date.now()}.md`)], quietIo())).toBe(2);
    expect(run(["--help"], quietIo())).toBe(0);
  });

  it("needs exactly one BEGIN line before one END line, each standing alone", () => {
    expect(locateBlock("no markers")).toEqual({ error: expect.stringContaining("found 0 and 0") });
    expect(locateBlock(`${BEGIN_MARKER}\n${BEGIN_MARKER}\n${END_MARKER}\n`)).toEqual({ error: expect.stringContaining("found 2 and 1") });
    expect(locateBlock(`see ${BEGIN_MARKER}\n${END_MARKER}\n`)).toEqual({ error: expect.stringContaining("found 0 and 1") });
    expect(locateBlock(`${END_MARKER}\n${BEGIN_MARKER}\n`)).toEqual({ error: expect.stringContaining("comes before") });
    expect(located(`a\n${BEGIN_MARKER}\nold\n${END_MARKER}\nb\n`)).toEqual({ before: `a\n${BEGIN_MARKER}\n`, block: "old\n", after: `${END_MARKER}\nb\n` });
  });

  it("reads a CRLF checkout as up to date", () => {
    expect(located(doc.replace(/\n/g, "\r\n")).block).toBe(renderBlock());
  });

  it("adds the StrKey patterns wherever zod drops the refinement", () => {
    const grant = jsonSchemaOf(GrantRulesSchema, "grant rules");
    for (const keys of [["wallet"], ["payPayees", "items"]]) expect(at(grant, "properties", ...keys, "pattern"), keys.join(".")).toBe("^G[A-Z2-7]{55}$");
    for (const keys of [["writeContracts", "items"], ["perCall", "propertyNames"], ["daily", "propertyNames"]]) {
      expect(at(grant, "properties", ...keys, "pattern"), keys.join(".")).toBe("^C[A-Z2-7]{55}$");
    }
    expect(at(grant, "additionalProperties")).toBe(false);
    expect(at(grant, "title")).toBe("grant rules");
  });
});

describe("docs/policy-schema.md, hand-written part", () => {
  it("explains every grant-rules field (and so every policy field) in the field table", () => {
    const fields = Object.keys(at(jsonSchemaOf(GrantRulesSchema, "grant rules"), "properties") as Record<string, unknown>);
    expect(fields.length).toBeGreaterThan(0);
    const text = handWritten();
    for (const field of fields) expect(text, field).toContain(`| \`${field}\` |`);
  });

  it("names every rule code outside the generated table", () => {
    const text = handWritten();
    for (const code of RULE_CODES) expect(text, code).toContain(`\`${code}\``);
  });
});

describe("docs/policy-schema.md, worked example", () => {
  const rulesText = example("rules");
  const rules: unknown = JSON.parse(rulesText);
  const jcs = example("jcs");
  const hash = example("hash");

  it("is what buildGrantRules makes from the default caps, pay in autoTools and one pay domain", () => {
    const policy = PolicySchema.parse({ ...defaultPolicy({ demoResourceHost: "x402.example.com" }), autoTools: ["pay"] });
    const built = buildGrantRules({
      policy,
      wallet: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1)),
      signerId: "example-key-quorum-id",
      agentTokenHashes: [sha256Hex("pat_example")],
      createdAt: new Date("2026-12-16T10:00:00.000Z"),
      expiresAt: new Date("2026-12-23T10:00:00.000Z"),
    });
    expect(rules).toEqual(built);
    expect(JSON.stringify(built, null, 2)).toBe(rulesText);
  });

  it("has the stated JCS form, rulesHash and Horizon value", () => {
    expect(canonicalize(rules)).toBe(jcs);
    expect(sha256Hex(jcs)).toBe(hash);
    expect(createHash("sha256").update(jcs, "utf8").digest("hex")).toBe(hash);
    expect(grantRulesHash(GrantRulesSchema.parse(rules))).toBe(hash);
    expect(Buffer.from(hash, "hex").toString("base64")).toBe(example("horizon"));
  });

  it("passes verifyGrantRules, pretty-printed or in JCS form", () => {
    expect(verifyGrantRules(rulesText, hash)).toMatchObject({ ok: true, hash });
    expect(verifyGrantRules(jcs, hash)).toMatchObject({ ok: true, hash });
  });
});
