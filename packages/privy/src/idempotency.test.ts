import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { idempotencyKeyFor, REQUEST_EXPIRY_TTL_MS, requestExpiry } from "./idempotency";
import { MAX_REQUEST_EXPIRY_AHEAD_MS, normalizeHashHex, parseSignatureHex, requireId, validateRawSignRequest } from "./validate";

const HASH = "ab".repeat(32);

describe("idempotencyKeyFor", () => {
  it("is hex(sha256(operationId + ':' + hash)) as plan 5.6 specifies", () => {
    const expected = createHash("sha256").update(`op-1:${HASH}`).digest("hex");
    expect(idempotencyKeyFor("op-1", HASH)).toBe(expected);
    expect(idempotencyKeyFor("op-1", HASH)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("normalises the hash so 0x and upper case cannot mint a second key for the same signature", () => {
    expect(idempotencyKeyFor("op-1", `0x${HASH.toUpperCase()}`)).toBe(idempotencyKeyFor("op-1", HASH));
  });

  it("differs per operation and per hash (one key per signature)", () => {
    const other = "cd".repeat(32);
    expect(idempotencyKeyFor("op-1", HASH)).not.toBe(idempotencyKeyFor("op-2", HASH));
    expect(idempotencyKeyFor("op-1", HASH)).not.toBe(idempotencyKeyFor("op-1", other));
  });

  it("rejects an empty operation id and a hash that is not 32 bytes", () => {
    expect(() => idempotencyKeyFor("", HASH)).toThrow(expect.objectContaining({ code: "privy_invalid_request" }));
    expect(() => idempotencyKeyFor("op", "ab".repeat(31))).toThrow(expect.objectContaining({ code: "privy_invalid_request" }));
  });
});

describe("requestExpiry", () => {
  it("is an absolute Unix-ms deadline 30 s ahead by default", () => {
    expect(REQUEST_EXPIRY_TTL_MS).toBe(30_000);
    expect(requestExpiry(1_765_000_000_000)).toBe(1_765_000_030_000);
    expect(requestExpiry(1_765_000_000_000.9, 5_000)).toBe(1_765_000_005_000);
  });
});

describe("raw sign input validation", () => {
  const now = 1_765_000_000_000;
  const ok = { hashHex: HASH, idempotencyKey: "k".repeat(64), requestExpiryMs: now + 30_000 };

  it("accepts a well-formed request and normalises the hash", () => {
    expect(validateRawSignRequest({ ...ok, hashHex: `0x${HASH.toUpperCase()}` }, now)).toEqual(ok);
  });

  it.each([
    ["past expiry", { requestExpiryMs: now - 1 }, "in_past"],
    ["expiry equal to now", { requestExpiryMs: now }, "in_past"],
    ["seconds instead of ms", { requestExpiryMs: Math.floor(now / 1000) + 30 }, "in_past"],
    ["microseconds instead of ms", { requestExpiryMs: (now + 30_000) * 1000 }, "out_of_range"],
    ["just past the 10 min cap", { requestExpiryMs: now + MAX_REQUEST_EXPIRY_AHEAD_MS + 1 }, "out_of_range"],
    ["fractional ms", { requestExpiryMs: now + 0.5 }, "out_of_range"],
  ])("rejects %s", (_name, patch, reason) => {
    expect(() => validateRawSignRequest({ ...ok, ...patch }, now)).toThrow(
      expect.objectContaining({ code: "privy_invalid_request", details: expect.objectContaining({ field: "requestExpiryMs", reason }) }),
    );
  });

  it.each([
    ["empty key", ""],
    ["key with a space", "a b"],
    ["key with a newline", "a\nb"],
    ["key longer than 256", "k".repeat(257)],
  ])("rejects an idempotency %s", (_name, idempotencyKey) => {
    expect(() => validateRawSignRequest({ ...ok, idempotencyKey }, now)).toThrow(expect.objectContaining({ details: { field: "idempotencyKey" } }));
  });

  it("rejects hashes that are not exactly 32 bytes of hex", () => {
    for (const bad of ["", "zz".repeat(32), "ab".repeat(33), "0x", 42]) {
      expect(() => normalizeHashHex(bad)).toThrow(expect.objectContaining({ code: "privy_invalid_request" }));
    }
  });

  it("accepts Privy-style ids and refuses path tricks", () => {
    expect(requireId("did:privy:cm3np4u9j001rc8b73seqmqqk", "userId")).toBe("did:privy:cm3np4u9j001rc8b73seqmqqk");
    expect(requireId("id2tptkqrxd39qo9j423etij", "walletId")).toBe("id2tptkqrxd39qo9j423etij");
    for (const bad of ["", "..", "a/b", "a.b", "a b", "x".repeat(129), undefined]) {
      expect(() => requireId(bad, "walletId")).toThrow(expect.objectContaining({ code: "privy_invalid_request" }));
    }
  });

  it("parses Privy's 0x-prefixed 64-byte signature and refuses anything else", () => {
    const sig = "0A".repeat(64);
    expect(parseSignatureHex(`0x${sig}`)).toBe(sig.toLowerCase());
    expect(parseSignatureHex(sig)).toBe(sig.toLowerCase());
    expect(parseSignatureHex(`0x${"0a".repeat(65)}`)).toBeNull();
    expect(parseSignatureHex(`0x${"0a".repeat(32)}`)).toBeNull();
    expect(parseSignatureHex(undefined)).toBeNull();
  });
});
