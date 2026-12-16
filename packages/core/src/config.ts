// Adapted from pera-wallet@09cf7f73:packages/core/src/config.ts
// The app-wide env schema with secrets moved to each app; this module only loads and validates.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";
import { PeraError } from "./errors";

let cachedRoot: string | undefined;

/** Repo root: the nearest ancestor of cwd that contains pnpm-workspace.yaml (falls back to cwd). */
export function repoRoot(): string {
  if (cachedRoot) return cachedRoot;
  let dir = process.cwd();
  for (;;) {
    if (existsSync(path.join(dir, "pnpm-workspace.yaml"))) break;
    const parent = path.dirname(dir);
    if (parent === dir) {
      dir = process.cwd();
      break;
    }
    dir = parent;
  }
  cachedRoot = dir;
  return dir;
}

/**
 * Loads KEY=VALUE pairs from `<repo>/.env` (or `file`) into process.env. Variables already present
 * in the environment win, so deploy-time configuration (Dokploy) overrides the file. Keys `skip`
 * accepts are left out: one shared .env also holds other processes' secrets (the relayer's gas key).
 */
export function loadDotEnv(file: string = path.join(repoRoot(), ".env"), opts: { skip?: (key: string) => boolean } = {}): void {
  if (!existsSync(file)) return;
  const parsed = parseEnv(readFileSync(file, "utf8")) as Record<string, string>;
  for (const [key, value] of Object.entries(parsed)) {
    if (opts.skip?.(key)) continue;
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

/** Optional variable: a dotenv-style `KEY=` (empty string) counts as unset. */
export const optionalEnv = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

/** Comma-separated list → trimmed, non-empty entries. */
export const csv = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * Validates `env` against `schema`. Throws PeraError("invalid_env") listing every problem by variable
 * name; values are never echoed, so secrets cannot leak into logs.
 */
export function parseEnvWith<T extends z.ZodType>(schema: T, env: Record<string, string | undefined> = process.env): z.output<T> {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new PeraError("invalid_env", `Invalid environment:\n  - ${issues.join("\n  - ")}`, { details: { issues } });
  }
  return parsed.data;
}
