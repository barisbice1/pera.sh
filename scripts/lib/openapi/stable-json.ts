/**
 * The one way docs/openapi.json is written: keys sorted (the top level in the conventional OpenAPI
 * order), two-space indent, a trailing newline. The same input always gives the same bytes.
 */

const TOP_LEVEL_ORDER = ["openapi", "info", "jsonSchemaDialect", "servers", "security", "tags", "paths", "webhooks", "components", "externalDocs"];

function rank(key: string): number {
  const i = TOP_LEVEL_ORDER.indexOf(key);
  return i === -1 ? TOP_LEVEL_ORDER.length : i;
}

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function sorted(value: unknown, topLevel: boolean): unknown {
  if (Array.isArray(value)) return value.map((v) => sorted(v, false));
  if (value === null || typeof value !== "object") return value;
  const keys = Object.keys(value).sort(topLevel ? (a, b) => rank(a) - rank(b) || byCodePoint(a, b) : byCodePoint);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = sorted(v, false);
  }
  return out;
}

export function stableStringify(value: unknown): string {
  return `${JSON.stringify(sorted(value, true), null, 2)}\n`;
}
