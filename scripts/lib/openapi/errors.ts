/**
 * Every error code the API answers with, and its HTTP status, from apps/api/src/http/errors.ts: the
 * STATUS table (ERROR_STATUS), the codes the error handler itself uses, and the PeraError codes
 * apps/api raises that fall to statusFor's rules. Each listed status is checked against statusFor.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { API_SOURCE_DIR, ERROR_STATUS, statusFor } from "../dev-mock/internals";

/** Codes registerErrorHandler and the routes answer with that statusFor does not list (errors.ts). */
const HANDLER_CODES: Record<string, number> = {
  invalid_request: 400,
  bad_request: 400,
  method_not_allowed: 405,
  internal: 500,
};

/** statusFor's fallbacks, in its words. */
export const ERROR_RULES = [
  "A code not listed is 400 when it starts with invalid_ or ends with _invalid (also bad_request, bad_signature).",
  "tx_* codes are the network's result code for a transaction pera submitted (grants record, owner-tx submit): 409.",
  "Anything else unlisted is 500.",
];

/** PeraError codes written as literals in apps/api/src, tests and the test kit left out. */
function raisedCodes(): string[] {
  const root = fileURLToPath(API_SOURCE_DIR);
  const codes = new Set<string>();
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "testing") visit(path);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && entry.name !== "env.ts") {
        for (const m of readFileSync(path, "utf8").matchAll(/new PeraError\(\s*"([a-z][a-z0-9_]*)"/g)) codes.add(m[1]!);
      }
    }
  };
  visit(root);
  return [...codes];
}

/** code → HTTP status, sorted by code. */
export function errorCodeTable(): Record<string, number> {
  const table: Record<string, number> = { ...ERROR_STATUS };
  if (Object.keys(table).length === 0) throw new Error("openapi: ERROR_STATUS from @pera/api/contract is empty");
  for (const [code, status] of Object.entries(table)) {
    if (statusFor(code) !== status) throw new Error(`openapi: ERROR_STATUS has ${code} → ${status}, but statusFor says ${statusFor(code)}`);
  }
  const all: Record<string, number> = { ...HANDLER_CODES, ...table };
  for (const code of raisedCodes()) if (!(code in all)) all[code] = statusFor(code);
  return Object.fromEntries(Object.entries(all).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The codes of one HTTP status. */
export const codesFor = (table: Record<string, number>, status: number): string[] =>
  Object.entries(table)
    .filter(([, s]) => s === status)
    .map(([code]) => code);
