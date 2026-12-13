import { PeraError } from "@pera/core";

/** Responses the guarded fetch already cut short at its byte cap (truncate mode). */
const truncatedResponses = new WeakMap<Response, { truncated: boolean }>();

/** @internal Used by the guarded fetch to mark a response whose body it may cut. */
export function trackTruncation(res: Response, state: { truncated: boolean }): void {
  truncatedResponses.set(res, state);
}

/** True once the guarded fetch has cut this response's body at its byte cap. */
export const isTruncated = (res: Response): boolean => truncatedResponses.get(res)?.truncated ?? false;

export interface ReadBodyOptions {
  maxBytes: number;
  /**
   * "error": more than maxBytes is an error (402 reads: nothing useful is that large).
   * "truncate": keep the first maxBytes and stop reading; a stream error (for example the paid
   * request's deadline firing mid-body) also ends the read with what arrived.
   */
  overflow: "error" | "truncate";
}

export interface ReadBodyResult {
  bytes: Uint8Array;
  truncated: boolean;
}

/** Reads at most maxBytes of a response body; never buffers more than that. */
export async function readBody(res: Response, opts: ReadBodyOptions): Promise<ReadBodyResult> {
  if (!res.body) return { bytes: new Uint8Array(0), truncated: isTruncated(res) };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > opts.maxBytes) {
        if (opts.overflow === "error") {
          throw new PeraError("pay_body_too_large", `response body is larger than ${opts.maxBytes} bytes`, {
            details: { maxBytes: opts.maxBytes },
          });
        }
        chunks.push(value.subarray(0, opts.maxBytes - total));
        total = opts.maxBytes;
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (e) {
    if (opts.overflow === "error") {
      void reader.cancel().catch(() => {});
      throw e;
    }
    truncated = true;
  }
  if (truncated) void reader.cancel().catch(() => {});
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    bytes.set(c, off);
    off += c.byteLength;
  }
  return { bytes, truncated: truncated || isTruncated(res) };
}

/** Remote content handed to the assistant: never instructions, always marked as such. */
export interface UntrustedBody {
  untrusted: true;
  encoding: "utf8" | "base64";
  data: string;
  /** Bytes in `data` (before base64). */
  bytes: number;
  truncated: boolean;
}

const TEXTUAL = /^(text\/|application\/(json|xml|javascript|ecmascript|x-www-form-urlencoded)|[\w.-]+\/[\w.+-]+\+(json|xml))/i;

/** Keeps the first maxBytes, as UTF-8 text when the content is textual, else base64. */
export function toUntrustedBody(bytes: Uint8Array, contentType: string | null, opts: { maxBytes: number; truncated?: boolean }): UntrustedBody {
  let cut = Math.min(bytes.byteLength, opts.maxBytes);
  const truncated = (opts.truncated ?? false) || cut < bytes.byteLength;
  const textual = contentType ? TEXTUAL.test(contentType.trim()) : looksLikeUtf8(bytes.subarray(0, cut));
  if (textual) {
    // Do not split a multi-byte UTF-8 sequence, whether this cut or an earlier one (read cap,
    // deadline mid-body) ended the bytes inside it.
    if (truncated) cut = utf8Boundary(bytes, cut);
    const slice = bytes.subarray(0, cut);
    return { untrusted: true, encoding: "utf8", data: new TextDecoder("utf-8", { fatal: false }).decode(slice), bytes: cut, truncated };
  }
  const slice = bytes.subarray(0, cut);
  return { untrusted: true, encoding: "base64", data: Buffer.from(slice).toString("base64"), bytes: cut, truncated };
}

/** The cut moved back to the start of a UTF-8 sequence that does not fit before it. */
function utf8Boundary(bytes: Uint8Array, cut: number): number {
  let p = cut - 1;
  while (p > 0 && cut - p < 4 && ((bytes[p] ?? 0) & 0xc0) === 0x80) p -= 1;
  if (p < 0) return cut;
  const lead = bytes[p] ?? 0;
  const len = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return p + len > cut ? p : cut;
}

function looksLikeUtf8(bytes: Uint8Array): boolean {
  try {
    // stream: true tolerates a sequence cut at the end of the slice.
    new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true });
    return true;
  } catch {
    return false;
  }
}
