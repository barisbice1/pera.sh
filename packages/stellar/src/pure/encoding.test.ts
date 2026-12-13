import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bytesEqual, fromBase64, fromHex, toBase64, toHex, utf8OrNull } from "./encoding";

describe("encoding", () => {
  it("round-trips hex and base64 and matches Node's encoders", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 200 }), (bytes) => {
        expect(toHex(bytes)).toBe(Buffer.from(bytes).toString("hex"));
        expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
        expect(fromHex(toHex(bytes))).toEqual(bytes);
        expect(fromBase64(toBase64(bytes))).toEqual(bytes);
      }),
    );
  });

  it("encodes large inputs", () => {
    const big = new Uint8Array(100_000).map((_, i) => i % 251);
    expect(fromBase64(toBase64(big))).toEqual(big);
  });

  it("rejects malformed input", () => {
    expect(fromHex("abc")).toBeNull();
    expect(fromHex("zz")).toBeNull();
    expect(fromHex("0xABcd")).toEqual(new Uint8Array([0xab, 0xcd]));
    expect(fromBase64("AQI")).toBeNull(); // unpadded
    expect(fromBase64("AQ I=")).toBeNull();
    expect(fromBase64("-_8=")).toBeNull(); // base64url
    expect(fromBase64("")).toEqual(new Uint8Array());
  });

  it("compares bytes and decodes strict UTF-8", () => {
    expect(bytesEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(bytesEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    expect(bytesEqual(new Uint8Array([1]), new Uint8Array([1, 0]))).toBe(false);
    expect(utf8OrNull(new TextEncoder().encode("pera grant"))).toBe("pera grant");
    expect(utf8OrNull(new Uint8Array([0xff, 0xfe]))).toBeNull();
  });
});
