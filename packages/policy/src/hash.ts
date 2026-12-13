import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { PeraError } from "@pera/core/errors";
import type { GrantRules } from "./schema";

// With the u flag a valid surrogate pair is one code point, so this only matches lone surrogates.
const LONE_SURROGATE = /\p{Cs}/u;

function unsupported(path: string, what: string): PeraError {
  return new PeraError("jcs_unsupported_value", `canonicalize: ${what} at ${path} has no JSON representation`, { details: { path } });
}

function serializeString(s: string, path: string): string {
  // RFC 8785 §3.2.2.2: lone surrogates must be rejected, not escaped.
  if (LONE_SURROGATE.test(s)) throw unsupported(path, "a string with a lone surrogate");
  // JSON.stringify escapes exactly what JCS escapes: ", \, and U+0000..U+001F (\b \t \n \f \r, else lower-case \u00xx).
  return JSON.stringify(s);
}

function serialize(value: unknown, path: string, ancestors: Set<object>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw unsupported(path, String(value));
      // ECMAScript Number serialisation is the JCS number format (RFC 8785 §3.2.2.3); -0 becomes "0".
      return JSON.stringify(value);
    case "string":
      return serializeString(value, path);
    case "object":
      break;
    default:
      throw unsupported(path, `a value of type ${typeof value}`);
  }

  const obj = value as object;
  if (ancestors.has(obj)) throw unsupported(path, "a cyclic reference");
  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      const items: string[] = [];
      for (let i = 0; i < obj.length; i++) {
        if (!Object.hasOwn(obj, i)) throw unsupported(`${path}[${i}]`, "an array hole");
        items.push(serialize(obj[i], `${path}[${i}]`, ancestors));
      }
      return `[${items.join(",")}]`;
    }
    const proto = Object.getPrototypeOf(obj) as unknown;
    if (proto !== Object.prototype && proto !== null) throw unsupported(path, "a non-plain object");
    if (Object.getOwnPropertySymbols(obj).length > 0) throw unsupported(path, "a symbol-keyed property");
    // Default sort compares UTF-16 code units, which is the JCS property order (RFC 8785 §3.2.3).
    const keys = Object.keys(obj).sort();
    const record = obj as Record<string, unknown>;
    const members = keys.map((k) => `${serializeString(k, path)}:${serialize(record[k], `${path}.${k}`, ancestors)}`);
    return `{${members.join(",")}}`;
  } finally {
    ancestors.delete(obj);
  }
}

/**
 * RFC 8785 JSON Canonicalization Scheme. Throws PeraError("jcs_unsupported_value") on values JSON
 * cannot represent (undefined, bigint, NaN, ±Infinity, functions, symbols, lone surrogates, cycles,
 * array holes, non-plain objects such as Date or Map).
 */
export function canonicalize(value: unknown): string {
  return serialize(value, "$", new Set());
}

/** Lower-case hex sha256 of a string's UTF-8 bytes. */
export function sha256Hex(text: string): string {
  return bytesToHex(sha256(utf8ToBytes(text)));
}

/** sha256(JCS(value)) as lower-case hex. */
export function canonicalHash(value: unknown): string {
  return sha256Hex(canonicalize(value));
}

/** sha256(JCS(rules)) as lower-case hex: the 32-byte value of the owner's `pera.grant` data entry (D2.9). Hashes exactly the object given. */
export function grantRulesHash(rules: GrantRules): string {
  return canonicalHash(rules);
}
