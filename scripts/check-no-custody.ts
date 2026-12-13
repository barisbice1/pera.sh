/**
 * No-custody check (plan 7, SOW D1.3/D1.5): fails if production code could hold, load or derive a
 * Stellar secret, exchange a user JWT for the user's signing key, or read pera's Privy
 * authorization key outside packages/privy. Runs in CI on every push: `pnpm check:custody`.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { StrKey } from "@stellar/stellar-sdk";

const ROOT = path.resolve(import.meta.dirname, "..");

/** Test and spike code may use throwaway keys; production code may not. */
const TEST_PATHS = [/(^|\/)tests\//, /\.test\.ts$/, /\.live\.test\.ts$/, /\.pg\.test\.ts$/, /^scripts\/spike-[^/]+\.ts$/, /^packages\/[^/]+\/testing\//];
const isTestPath = (f: string) => TEST_PATHS.some((re) => re.test(f));

interface Rule {
  id: string;
  why: string;
  pattern: RegExp;
  /** Files where the pattern is allowed (in addition to nothing). */
  allow: (file: string) => boolean;
  /** Restrict the rule to these files (default: every scanned file). */
  only?: (file: string) => boolean;
  /** Optional extra check on the matched text. */
  confirm?: (match: string) => boolean;
}

const CODE_EXT = /\.(ts|tsx|js|mjs|cjs|sql|json|ya?ml|toml)$/;
/** The checker and its tests spell every forbidden pattern out as data. */
const SELF = new Set(["scripts/check-no-custody.ts", "scripts/check-no-custody.test.ts"]);

const RULES: Rule[] = [
  {
    id: "keypair-secret",
    why: "Stellar secret keys are created or loaded only in tests and spikes (pera holds no Stellar key).",
    pattern: /Keypair\s*\.\s*(random|fromSecret|fromRawEd25519Seed)\s*\(/g,
    allow: isTestPath,
  },
  {
    id: "secret-literal",
    why: "No Stellar secret seed literal may appear outside tests.",
    pattern: /\bS[A-Z2-7]{55}\b/g,
    allow: isTestPath,
    confirm: (m) => StrKey.isValidEd25519SecretSeed(m),
  },
  {
    id: "evm-private-key",
    why: "privateKeyToAccount only in apps/relayer (its Base Sepolia gas key, plan 5.7 / G3).",
    pattern: /\bprivateKeyToAccount\b/g,
    allow: (f) => f.startsWith("apps/relayer/") || isTestPath(f),
  },
  {
    id: "user-jwt-exchange",
    why: "Exchanging a user's Privy JWT for their signing key is never done in production code (G6).",
    pattern: /\b(user_auth|user_jwts|authenticateWithJwt|verifyAccessToken)\b/g,
    allow: (f) => isTestPath(f) || f === "packages/core/src/logger.ts",
  },
  {
    id: "authorization-key",
    why: "PRIVY_AUTHORIZATION_KEY is read only inside packages/privy (plan 5.10).",
    pattern: /\bPRIVY_AUTHORIZATION_KEY\b/g,
    allow: (f) => f.startsWith("packages/privy/") || isTestPath(f),
  },
  {
    id: "other-chain-wallets",
    why: "pera opens no wallet on another network (D1.4): Privy createOnLogin stays 'off'.",
    pattern: /createOnLogin\s*:\s*['"](all-users|users-without-wallets)['"]/g,
    allow: () => false,
  },
  {
    id: "secret-env",
    why: "No environment variable may carry a Stellar secret (plan 5.10).",
    pattern: /\b[A-Z0-9_]*(STELLAR|SPONSOR|TREASURY|AGENT|OWNER|FLOAT|MASTER)[A-Z0-9_]*(SECRET|SEED|PRIVATE)[A-Z0-9_]*\b/g,
    allow: () => false,
  },
  {
    id: "hackathon-custody",
    why: "Key-holding code paths from the hackathon must not come back (G4).",
    pattern: /\b(ensureFloat|ensureAppWallet|secret_enc|encryptSecret|decryptSecret|agentSecret|sponsorSecret|treasurySecret|smart-account-kit|webauthn)\b/gi,
    allow: () => false,
  },
  {
    id: "secret-columns",
    why: "The database stores no key material (plan 7: no secret, private, seed or *_enc column).",
    pattern: /\b\w*(secret|private|seed)\w*\b|\b\w+_enc\b/gi,
    only: (f) => /^packages\/db\/migrations\/.*\.sql$/.test(f),
    allow: () => false,
  },
];

function listFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" });
  return out
    .split("\n")
    .filter(Boolean)
    .filter((f) => CODE_EXT.test(f))
    .filter((f) => !f.startsWith("node_modules/") && !f.includes("/node_modules/") && !f.includes("/dist/") && f !== "pnpm-lock.yaml")
    .filter((f) => !SELF.has(f));
}

/** SQL comments are not columns. */
const stripSqlComments = (s: string) => s.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");

interface Finding {
  rule: string;
  file: string;
  line: number;
  text: string;
}

export function scan(files: string[], read: (f: string) => string): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    const raw = read(file);
    for (const rule of RULES) {
      if (rule.only && !rule.only(file)) continue;
      if (rule.allow(file)) continue;
      const content = file.endsWith(".sql") ? stripSqlComments(raw) : raw;
      for (const m of content.matchAll(rule.pattern)) {
        if (rule.confirm && !rule.confirm(m[0])) continue;
        const line = content.slice(0, m.index).split("\n").length;
        findings.push({ rule: rule.id, file, line, text: m[0] });
      }
    }
  }
  return findings;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const files = listFiles();
  const findings = scan(files, (f) => readFileSync(path.join(ROOT, f), "utf8"));
  if (findings.length === 0) {
    console.log(`no-custody: ${files.length} files checked, no findings`);
  } else {
    for (const f of findings) {
      const rule = RULES.find((r) => r.id === f.rule)!;
      console.error(`${f.file}:${f.line}  [${f.rule}] ${f.text}\n    ${rule.why}`);
    }
    console.error(`\nno-custody: ${findings.length} finding(s)`);
    process.exit(1);
  }
}
