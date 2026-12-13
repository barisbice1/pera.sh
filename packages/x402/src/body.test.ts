import { isPeraError } from "@pera/core";
import { describe, expect, it } from "vitest";
import { readBody, toUntrustedBody } from "./body";

const utf8 = (s: string) => new TextEncoder().encode(s);

function streamOf(chunks: Uint8Array[], failAfter = false): Response {
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      const next = chunks[i++];
      if (next) c.enqueue(next);
      else if (failAfter) c.error(new Error("socket closed"));
      else c.close();
    },
  });
  return new Response(body);
}

describe("readBody", () => {
  it("refuses a body over the cap in error mode", async () => {
    const e = await readBody(streamOf([new Uint8Array(600), new Uint8Array(600)]), { maxBytes: 1000, overflow: "error" }).catch((x: unknown) => x);
    expect(isPeraError(e) && e.code).toBe("pay_body_too_large");
  });

  it("keeps the first maxBytes in truncate mode and stops reading", async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls += 1;
        c.enqueue(new Uint8Array(400).fill(pulls));
      },
    });
    const r = await readBody(new Response(body), { maxBytes: 1000, overflow: "truncate" });
    expect(r.truncated).toBe(true);
    expect(r.bytes.byteLength).toBe(1000);
    expect(r.bytes[999]).toBe(3);
    expect(pulls).toBeLessThanOrEqual(4);
  });

  it("ends a truncate-mode read with what arrived when the stream fails", async () => {
    const r = await readBody(streamOf([utf8("partial ")], true), { maxBytes: 1000, overflow: "truncate" });
    expect(r).toMatchObject({ truncated: true });
    expect(new TextDecoder().decode(r.bytes)).toBe("partial ");
  });

  it("returns an empty body for a response without one", async () => {
    expect(await readBody(new Response(null, { status: 204 }), { maxBytes: 10, overflow: "error" })).toEqual({ bytes: new Uint8Array(0), truncated: false });
  });
});

describe("toUntrustedBody", () => {
  it.each([["application/json"], ["text/html; charset=utf-8"], ["application/problem+json"], ["application/vnd.api+json"], ["image/svg+xml"]])("returns %s as text", (ct) => {
    expect(toUntrustedBody(utf8("{}"), ct, { maxBytes: 100 })).toEqual({ untrusted: true, encoding: "utf8", data: "{}", bytes: 2, truncated: false });
  });

  it("returns binary content types as base64, and sniffs bodies without one", () => {
    expect(toUntrustedBody(utf8("abc"), "image/png", { maxBytes: 100 }).encoding).toBe("base64");
    expect(toUntrustedBody(utf8("abc"), null, { maxBytes: 100 })).toMatchObject({ encoding: "utf8", data: "abc" });
    expect(toUntrustedBody(Uint8Array.from([0xff, 0xfe, 0x00]), null, { maxBytes: 100 })).toMatchObject({ encoding: "base64", data: "//4A" });
  });

  it("cuts at the output cap without splitting a character", () => {
    const b = toUntrustedBody(utf8("aé€😀"), "text/plain", { maxBytes: 5 });
    expect(b).toMatchObject({ data: "aé", bytes: 3, truncated: true });
    expect(toUntrustedBody(utf8("aé€😀"), "text/plain", { maxBytes: 6 })).toMatchObject({ data: "aé€", bytes: 6 });
  });

  it("drops a character an earlier cut left incomplete", () => {
    const bytes = utf8("ok 😀").subarray(0, 5);
    expect(toUntrustedBody(bytes, "text/plain", { maxBytes: 100, truncated: true })).toMatchObject({ data: "ok ", bytes: 3, truncated: true });
    // A complete body is passed through as it is.
    expect(toUntrustedBody(bytes, "text/plain", { maxBytes: 100 }).data).toBe("ok �");
  });
});
