import { PeraError } from "@pera/core";
import type { Queryable, Row } from "./client";

/** A JSON object as stored in a jsonb column. */
export type JsonObject = { [key: string]: unknown };

/**
 * What jsonb cannot store: U+0000 (22P05, "unsupported Unicode escape sequence") and unpaired
 * surrogates (22P02), both of which JSON.stringify writes as \u escapes.
 */
const UNSTORABLE_RE = /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const storable = (s: string): string => s.replace(UNSTORABLE_RE, "\ufffd");

/** JSON.stringify replacer: bigint → base-10 string; every string and object key made storable. */
function storableJson(_key: string, v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "string") return storable(v);
  if (typeof v === "object" && v !== null && !Array.isArray(v)) {
    const keys = Object.keys(v);
    if (keys.some((k) => storable(k) !== k)) return Object.fromEntries(keys.map((k) => [storable(k), (v as Record<string, unknown>)[k]]));
  }
  return v;
}

/**
 * JSON text for a `$n::jsonb` parameter (bigint becomes a base-10 string; undefined and null become
 * SQL NULL). U+0000 and unpaired surrogates become U+FFFD in every string and key, so a write of
 * outside content (a paid resource's body, a tool's input) never fails on them. Sending text keeps
 * both drivers identical; see JSON_TYPE in client.ts.
 */
export function jsonParam(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value, storableJson) ?? null;
}

/** ISO-8601 UTC string for a timestamptz parameter. */
export function timeParam(value: Date | string | number): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw new PeraError("invalid_timestamp", `invalid timestamp: ${String(value)}`);
  return d.toISOString();
}

export const timeParamOrNull = (value: Date | string | number | null | undefined): string | null =>
  value === null || value === undefined ? null : timeParam(value);

/** 0001-01-01T00:00:00.000Z: the earliest instant a timestamptz parameter may name (Postgres has no year 0). */
export const MIN_TIMESTAMP_MS = Date.parse("0001-01-01T00:00:00.000Z");

const CANONICAL_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Milliseconds of `s` when it is written exactly as toISOString writes it, in the years 0001-9999 that
 * this format and Postgres share; null for anything else ("1", year 0, "+010000-…", no milliseconds,
 * Feb 30). Cursors are checked with it, so a hand-made one never reaches SQL as a timestamp Postgres
 * cannot read.
 */
export function canonicalIsoMs(s: string): number | null {
  if (!CANONICAL_ISO_RE.test(s)) return null;
  const ms = Date.parse(s);
  if (Number.isNaN(ms) || ms < MIN_TIMESTAMP_MS || new Date(ms).toISOString() !== s) return null;
  return ms;
}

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

/**
 * text[]: both drivers parse it into an array (postgres.js through the array types it fetches on
 * connect). Anything else throws rather than reading as empty, which would hide what the column holds.
 */
export function strs(v: unknown): string[] {
  if (!Array.isArray(v)) throw new PeraError("db_unexpected_value", `expected a text[] value as an array, got ${typeof v}`);
  return v.map(String);
}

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

/** Postgres refused a datetime input: 22007 (invalid format) or 22008 (field out of range). */
export function isDatetimeInputError(e: unknown): boolean {
  const state = sqlState(e);
  return state === "22007" || state === "22008";
}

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
