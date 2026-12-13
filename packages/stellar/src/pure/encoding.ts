// Browser-safe byte helpers: no Buffer, so the dashboard bundle needs no Node polyfills.
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

const HEX_RE = /^(?:[0-9a-fA-F]{2})*$/;
// Canonical padded base64 only: a signature or hash must have exactly one textual form here.
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const toHex = (bytes: Uint8Array): string => bytesToHex(bytes);

/** Decodes even-length hex (an optional 0x prefix is accepted); null when malformed. */
export function fromHex(hex: string): Uint8Array | null {
  const s = /^0x/i.test(hex) ? hex.slice(2) : hex;
  return HEX_RE.test(s) ? hexToBytes(s) : null;
}

export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  // Chunked so large XDR blobs do not overflow the argument limit of String.fromCharCode.
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Decodes canonical padded base64; null when malformed. */
export function fromBase64(b64: string): Uint8Array | null {
  if (!BASE64_RE.test(b64)) return null;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

/** Strict UTF-8 decode; null for invalid byte sequences. */
export function utf8OrNull(bytes: Uint8Array): string | null {
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}
