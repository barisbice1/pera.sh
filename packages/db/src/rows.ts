import { PeraError } from "@pera/core";
import type { Queryable, Row } from "./client";

/** A JSON object as stored in a jsonb column. */
export type JsonObject = { [key: string]: unknown };

const bigintToString = (_key: string, v: unknown): unknown => (typeof v === "bigint" ? v.toString() : v);

/**
 * JSON text for a `$n::jsonb` parameter (bigint becomes a base-10 string; undefined and null become
 * SQL NULL). Sending text keeps both drivers identical; see JSON_TYPE in client.ts.
 */
export function jsonParam(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value, bigintToString) ?? null;
}

/** ISO-8601 UTC string for a timestamptz parameter. */
export function timeParam(value: Date | string | number): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw new PeraError("invalid_timestamp", `invalid timestamp: ${String(value)}`);
  return d.toISOString();
}

export const timeParamOrNull = (value: Date | string | number | null | undefined): string | null =>
  value === null || value === undefined ? null : timeParam(value);

const AMOUNT_RE = /^(0|[1-9][0-9]{0,38})$/;

/** Base-10 string for a numeric(39, 0) amount parameter; rejects negatives, decimals and junk. */
export function amountParam(value: bigint | string): string {
  const s = typeof value === "bigint" ? value.toString() : value;
  if (!AMOUNT_RE.test(s)) throw new PeraError("invalid_amount", `expected a non-negative integer amount, got "${s}"`);
  return s;
}

// Row readers. Both drivers return Date for timestamptz and parsed values for jsonb; numeric arrives as a
// string and int8 as a string (postgres.js) or number (PGlite), so numbers are normalised here.
export const iso = (v: unknown): string => (v instanceof Date ? v : new Date(String(v))).toISOString();
export const isoOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : iso(v));
export const str = (v: unknown): string => String(v);
export const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
export const num = (v: unknown): number => Number(v);
export const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** First row mapped, or null. */
export async function first<T>(db: Queryable, sql: string, params: readonly unknown[], map: (r: Row) => T): Promise<T | null> {
  const rows = await db.query<Row>(sql, params);
  return rows[0] ? map(rows[0]) : null;
}

export async function all<T>(db: Queryable, sql: string, params: readonly unknown[], map: (r: Row) => T): Promise<T[]> {
  return (await db.query<Row>(sql, params)).map(map);
}

/**
 * SQLSTATE of a driver error: postgres.js PostgresError and PGlite DatabaseError both expose `code`.
 * Only five-character SQLSTATEs count, so a PeraError's code is never mistaken for one.
 */
export function sqlState(e: unknown): string | undefined {
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

export const isUniqueViolation = (e: unknown): boolean => sqlState(e) === "23505";

/** Violated constraint: `constraint_name` on postgres.js errors, `constraint` on PGlite errors. */
export function constraintName(e: unknown): string | undefined {
  if (typeof e !== "object" || e === null) return undefined;
  const r = e as { constraint_name?: unknown; constraint?: unknown };
  const name = r.constraint_name ?? r.constraint;
  return typeof name === "string" ? name : undefined;
}

/** Rejects a status list containing a value outside `allowed` (status lists become SQL parameters). */
export function checkStatuses<S extends string>(kind: string, given: readonly string[], allowed: readonly S[]): S[] {
  for (const s of given) {
    if (!(allowed as readonly string[]).includes(s)) throw new PeraError(`invalid_${kind}`, `unknown ${kind}: ${s}`);
  }
  return [...given] as S[];
}

/** Clamps a page size to 1..max (default when absent). */
export function pageSize(limit: number | undefined, fallback: number, max: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(max, Math.trunc(limit)));
}
