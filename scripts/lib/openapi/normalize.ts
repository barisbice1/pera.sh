/**
 * Stable examples from two runs of the same capture. The scenario and the clock are fixed, so the runs
 * differ only where a value is random: ids, the owner's fake key and everything signed with or about
 * it (addresses, hashes, XDR, signatures), tokens, tickets. Walking both runs side by side, a value
 * that differs becomes a numbered placeholder, the same value the same placeholder everywhere, so the
 * examples still fit together (the approval id in a list is the id in the next request). A value that
 * is the same in both runs is kept as it is.
 */
import { createHash } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";

type Kind = "uuid" | "pat" | "account" | "contract" | "hex" | "base64" | "base64url";

/** Tokens found inside any string. Earlier alternatives win at the same position. */
const TOKEN_RE =
  /(?<uuid>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|(?<pat>pat_[A-Za-z0-9_-]{43})|(?<account>\bG[A-Z2-7]{55}\b)|(?<contract>\bC[A-Z2-7]{55}\b)|(?<hex>\b(?:0x)?[0-9a-fA-F]{32,}\b)/g;
/**
 * Whole-string values: XDR and other base64, tickets and cursors (base64url). Base64 here is always
 * padded to whole 4-character groups, which keeps a random base64url ticket (43 characters) from
 * passing for base64 in the runs where it happens to hold no - or _.
 */
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4}){10,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]{32,}$/;

interface Token {
  kind: Kind;
  value: string;
  index: number;
}

function tokens(s: string): Token[] {
  const out: Token[] = [];
  for (const m of s.matchAll(TOKEN_RE)) {
    const kind = (Object.entries(m.groups ?? {}).find(([, v]) => v !== undefined)?.[0] ?? "hex") as Kind;
    out.push({ kind, value: m[0], index: m.index });
  }
  return out;
}

const digest = (label: string, bytes: number): Buffer => {
  const parts: Buffer[] = [];
  for (let i = 0; Buffer.concat(parts).length < bytes; i++) parts.push(createHash("sha256").update(`pera-openapi-example:${label}:${i}`).digest());
  return Buffer.concat(parts).subarray(0, bytes);
};

/** A placeholder of the same kind and shape as `original`. */
function placeholder(kind: Kind, n: number, original: string): string {
  switch (kind) {
    case "uuid":
      return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    case "pat":
      // Zeros before the number, not after it: placeholder 1 must never read as placeholder 10.
      return `pat_EXAMPLE-AGENT-TOKEN-${String(n).padStart(23, "0")}`;
    case "account":
      return StrKey.encodeEd25519PublicKey(digest(`account:${n}`, 32));
    case "contract":
      return StrKey.encodeContract(digest(`contract:${n}`, 32));
    case "hex": {
      const prefix = original.startsWith("0x") ? "0x" : "";
      const hexLength = original.length - prefix.length;
      return prefix + digest(`hex:${n}`, Math.ceil(hexLength / 2)).toString("hex").slice(0, hexLength);
    }
    case "base64":
      return `EXAMPLE${n}+BASE64+VALUE`;
    case "base64url":
      return `EXAMPLE${n}`.padEnd(original.length, "A");
  }
}

/** A base64url cursor (base64url JSON array), decoded; null for anything else. */
function decodeCursor(s: string): unknown[] | null {
  if (!BASE64URL_RE.test(s)) return null;
  try {
    const v = JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as unknown;
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function jsonText(s: string): unknown {
  const t = s.trim();
  if (!(t.startsWith("{") && t.endsWith("}")) && !(t.startsWith("[") && t.endsWith("]"))) return undefined;
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return undefined;
  }
}

const show = (v: unknown): string => {
  const text = typeof v === "string" ? v : JSON.stringify(v);
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
};

export class ExampleNormalizer {
  private readonly fromA = new Map<string, string>();
  private readonly fromB = new Map<string, string>();
  private readonly counters = new Map<Kind, number>();

  /** run A's value with every random part replaced; throws where the runs differ in a way it cannot explain. */
  normalize<T>(a: T, b: T): T {
    return this.walk(a, b, "$") as T;
  }

  private pair(kind: Kind, a: string, b: string, path: string): string {
    const known = this.fromA.get(a);
    if (a === b && known === undefined) return a;
    if (known !== undefined || this.fromB.has(b)) {
      if (known !== this.fromB.get(b)) throw new Error(`examples: ${path}: a ${kind} value does not line up between the two runs (${show(a)} / ${show(b)})`);
      return known!;
    }
    const n = (this.counters.get(kind) ?? 0) + 1;
    this.counters.set(kind, n);
    const p = placeholder(kind, n, a);
    this.fromA.set(a, p);
    this.fromB.set(b, p);
    return p;
  }

  private walk(a: unknown, b: unknown, path: string): unknown {
    if (typeof a === "string" && typeof b === "string") return this.text(a, b, path);
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) throw new Error(`examples: ${path}: ${a.length} items in one run, ${b.length} in the other`);
      return a.map((v, i) => this.walk(v, b[i], `${path}[${i}]`));
    }
    if (a !== null && b !== null && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
      const keysA = Object.keys(a);
      const keysB = Object.keys(b);
      if (keysA.length !== keysB.length || keysA.some((k) => !(k in b))) throw new Error(`examples: ${path}: keys differ between the runs (${keysA.join(",")} / ${keysB.join(",")})`);
      const out: Record<string, unknown> = {};
      for (const k of keysA) out[k] = this.walk((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`);
      return out;
    }
    if (Object.is(a, b)) return a;
    throw new Error(`examples: ${path}: the runs differ (${show(a)} / ${show(b)})`);
  }

  private text(a: string, b: string, path: string): string {
    if (a === b) return a;
    const cursorA = decodeCursor(a);
    const cursorB = decodeCursor(b);
    if (cursorA && cursorB) return Buffer.from(JSON.stringify(this.walk(cursorA, cursorB, `${path}<cursor>`))).toString("base64url");

    const ta = tokens(a);
    const tb = tokens(b);
    const whole = (t: Token[], s: string) => t.length === 1 && t[0]!.value === s;
    if (!whole(ta, a) && !whole(tb, b)) {
      if (BASE64_RE.test(a) && BASE64_RE.test(b)) return this.pair("base64", a, b, path);
      if (BASE64URL_RE.test(a) && BASE64URL_RE.test(b)) return this.pair("base64url", a, b, path);
    }
    const skeleton = (s: string) => s.replace(TOKEN_RE, "\u0000");
    if (ta.length === tb.length && skeleton(a) === skeleton(b) && ta.every((t, i) => t.kind === tb[i]!.kind)) {
      let out = "";
      let at = 0;
      ta.forEach((t, i) => {
        out += a.slice(at, t.index) + this.pair(t.kind, t.value, tb[i]!.value, path);
        at = t.index + t.value.length;
      });
      return out + a.slice(at);
    }
    // JSON carried in a string (an MCP text block, an SSE data line).
    const ja = jsonText(a);
    const jb = jsonText(b);
    if (ja !== undefined && jb !== undefined) return JSON.stringify(this.walk(ja, jb, `${path}<json>`));
    throw new Error(`examples: ${path}: the runs differ (${show(a)} / ${show(b)})`);
  }
}
