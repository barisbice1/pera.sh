/**
 * Text output for docs/evidence.md and the console. Manifest strings (titles, notes, the assistant's
 * reason, MCP client names) and upstream details are untrusted: they must not break a table row,
 * open a link, inject HTML or math, autolink a URL, or reorder text with bidi controls.
 */

// C0 and C1 controls, zero-width characters, bidi embeddings, overrides and isolates, BOM.
const INVISIBLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const LINE_BREAKS = /\r\n|[\r\n\t\u2028\u2029\u0085]/g;
/**
 * Markdown and GFM punctuation that can start syntax inside a line: escapes, emphasis, code, links
 * and images ("[" and "]"), HTML and autolinks in angle brackets, table cells, strikethrough,
 * headings, entities and math. CommonMark lets any ASCII punctuation be backslash-escaped. Callers
 * never start a line with this output, so list, quote and heading markers there need no escape.
 */
const SPECIAL = /[\\`*_[\]<>|~#&$]/g;
/**
 * A zero-width space, written as an entity so it shows in the markdown source. GFM autolinks bare
 * "scheme://", "www." and "name@domain" text (GitHub also links "@name"); a break inside each
 * trigger keeps it plain text whichever stage of the renderer looks for it.
 */
const BREAK = "&#8203;";

/** At most `max` code points, with an ellipsis when cut. */
export function clip(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : `${chars.slice(0, max).join("")}…`;
}

/** One line of plain text: no controls, no bidi or zero-width characters, no line breaks. For the console. */
export function plainText(input: string, max = 300): string {
  return clip(input.replace(INVISIBLE, "").replace(LINE_BREAKS, " ").trim(), max);
}

/** Untrusted text as one inline markdown run, safe inside a table cell or after a list marker and a label. */
export function mdText(input: string, max = 300): string {
  return plainText(input, max)
    .replace(SPECIAL, "\\$&")
    .replace(/:\/\//g, `:${BREAK}//`)
    .replace(/(www)\./gi, `$1${BREAK}.`)
    .replace(/@/g, `@${BREAK}`);
}

/**
 * A URL as a markdown link destination: https only, re-serialized by the URL parser, and with every
 * character that could end the destination or split a table cell percent-encoded. null if unusable.
 */
export function mdUrl(input: string): string | null {
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "") return null;
  return u.href.replace(/[()[\]|\\<>"'`\s]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

/** [text](url) for an https URL; the escaped text alone otherwise. `text` is untrusted. */
export function mdLink(text: string, url: string): string {
  const href = mdUrl(url);
  return href ? `[${mdText(text)}](${href})` : mdText(text);
}

/** A relative link inside the repo (paths the verifier builds itself from validated hashes). */
export function mdRelLink(text: string, relPath: string): string {
  if (!/^[A-Za-z0-9._/-]+$/.test(relPath) || relPath.includes("//")) return mdText(text);
  return `[${mdText(text)}](${relPath})`;
}

/** Inline code for values the schema restricts to safe characters (hex hashes, ids, addresses). */
export function mdCode(value: string): string {
  if (!/^[A-Za-z0-9.:_+/=-]+…?$/.test(value)) return mdText(value);
  return `\`${value}\``;
}
