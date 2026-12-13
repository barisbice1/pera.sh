import { APIConnectionError, APIConnectionTimeoutError, APIError, AuthenticationError, PrivyAPIError } from "@privy-io/node";
import { PeraError } from "@pera/core";
import { describe, expect, it } from "vitest";
import { classifyPrivyError, privyErrorCode, requestIdFrom, scrubText, scrubValue, summarizePrivyError } from "./errors";

const apiError = (status: number, body?: object, headers: Record<string, string> = {}) =>
  APIError.generate(status, body, undefined, new Headers({ "content-type": "application/json", ...headers }));

const FAKE_JWT = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJkaWQ6cHJpdnk6eCJ9.c2lnbmF0dXJlLXBhcnQ";
const FAKE_PKCS8 = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg" + "A".repeat(96);

describe("classifyPrivyError on raw_sign", () => {
  it.each([
    [401, { error: "Invalid authorization signatures", code: "zero_correct_authorization_signatures" }],
    [401, undefined],
    [400, { error: "Missing signature", code: "missing_or_empty_authorization_header" }],
    [403, { code: "insufficient_correct_authorization_signatures" }],
    [400, { code: "incorrect_quantity_of_authorization_signatures" }],
    [401, { error: { code: "zero_correct_authorization_signatures", message: "nope" } }],
  ])("%i %j → signer_missing", (status, body) => {
    const err = classifyPrivyError(apiError(status, body, { "x-request-id": "req_123" }), "wallets.raw_sign", { walletId: "w1" });
    expect(err.code).toBe("signer_missing");
    expect(err.details).toMatchObject({ op: "wallets.raw_sign", status, requestId: "req_123", walletId: "w1" });
  });

  it.each([
    [401, { code: "request_expired" }, "privy_unavailable"],
    [400, { error: "request_expired" }, "privy_unavailable"],
    [403, { code: "insufficient_app_secret_permissions" }, "privy_invalid_request"],
    [403, { error: "IP not allowed" }, "privy_invalid_request"],
    [400, { error: "Invalid use of idempotency key" }, "privy_invalid_request"],
    [404, { error: "Wallet not found" }, "privy_invalid_request"],
    [422, undefined, "privy_invalid_request"],
    [500, undefined, "privy_unavailable"],
    [503, { error: "unavailable" }, "privy_unavailable"],
    [429, undefined, "privy_unavailable"],
    [409, undefined, "privy_unavailable"],
    [408, undefined, "privy_unavailable"],
  ])("%i %j → %s", (status, body, code) => {
    expect(classifyPrivyError(apiError(status, body), "wallets.raw_sign").code).toBe(code);
  });

  it("keeps Privy's body code and a scrubbed message, never the credential the body might echo", () => {
    const err = classifyPrivyError(apiError(401, { error: `bad jwt ${FAKE_JWT} key ${FAKE_PKCS8}`, code: "zero_correct_authorization_signatures" }), "wallets.raw_sign");
    expect(err.details?.privyCode).toBe("zero_correct_authorization_signatures");
    const serialised = JSON.stringify(err.details);
    expect(serialised).not.toContain(FAKE_JWT);
    expect(serialised).not.toContain(FAKE_PKCS8);
    expect(err.details?.privyMessage).toBe("bad jwt [jwt] key [redacted]");
  });
});

describe("classifyPrivyError on reads", () => {
  it("never turns a read's 401 into signer_missing: reads carry no authorization signature", () => {
    expect(classifyPrivyError(apiError(401, { error: "Invalid app credentials" }), "wallets.get").code).toBe("privy_invalid_request");
    expect(classifyPrivyError(apiError(401, { code: "zero_correct_authorization_signatures" }), "wallets.list").code).toBe("privy_invalid_request");
  });

  it("maps network failures and timeouts to privy_unavailable", () => {
    expect(classifyPrivyError(new APIConnectionError({ message: "fetch failed" }), "wallets.get")).toMatchObject({
      code: "privy_unavailable",
      details: { op: "wallets.get", reason: "network" },
    });
    expect(classifyPrivyError(new APIConnectionTimeoutError(), "wallets.raw_sign")).toMatchObject({
      code: "privy_unavailable",
      details: { reason: "timeout" },
    });
  });

  it("treats local SDK errors and unknown throws as invalid requests, and passes PeraErrors through", () => {
    expect(classifyPrivyError(new PrivyAPIError("Invalid wallet authorization private key: not valid base64"), "wallets.raw_sign")).toMatchObject({
      code: "privy_invalid_request",
      details: { reason: "Invalid wallet authorization private key: not valid base64" },
    });
    expect(classifyPrivyError(new Error("boom"), "wallets.get").details).toMatchObject({ reason: "unexpected" });
    const own = new PeraError("signer_missing", "x");
    expect(classifyPrivyError(own, "wallets.raw_sign")).toBe(own);
  });

  it("keeps the SDK error as cause for evidence", () => {
    const sdk = apiError(503);
    expect(classifyPrivyError(sdk, "wallets.get").cause).toBe(sdk);
  });
});

describe("helpers", () => {
  it("finds the request id in the usual headers, first match wins", () => {
    expect(requestIdFrom(new Headers({ "cf-ray": "ray-1" }))).toBe("ray-1");
    expect(requestIdFrom(new Headers({ "cf-ray": "ray-1", "x-request-id": "req-1" }))).toBe("req-1");
    expect(requestIdFrom(undefined)).toBeUndefined();
  });

  it("reads a snake_case code from the likely body shapes only", () => {
    expect(privyErrorCode({ code: "request_expired" })).toBe("request_expired");
    expect(privyErrorCode({ error: "request_expired" })).toBe("request_expired");
    expect(privyErrorCode({ error: "Request expired, retry" })).toBeUndefined();
    expect(privyErrorCode("nope")).toBeUndefined();
  });

  it("scrubs JWTs, PEM blocks and long base64 but keeps hashes and signatures", () => {
    const hash = "ab".repeat(32);
    const sig = "cd".repeat(64);
    const pem = "-----BEGIN PRIVATE KEY-----\nMIGH\n-----END PRIVATE KEY-----";
    expect(scrubText(`t=${FAKE_JWT} k=${FAKE_PKCS8} p=${pem} h=${hash} s=${sig}`)).toBe(`t=[jwt] k=[redacted] p=[pem] h=${hash} s=${sig}`);
  });

  it("redacts secret-named fields wherever they sit", () => {
    expect(
      scrubValue({
        authorization: "Bearer x",
        nested: { access_token: "abc", user_jwts: [FAKE_JWT], authorization_private_keys: [FAKE_PKCS8], ok: "kept" },
      }),
    ).toEqual({
      authorization: "[redacted]",
      nested: { access_token: "[redacted]", user_jwts: ["[jwt]"], authorization_private_keys: ["[redacted]"], ok: "kept" },
    });
  });

  it("summarises SDK errors for evidence with only harmless headers", () => {
    const err = new AuthenticationError(401, { error: "nope", code: "zero_correct_authorization_signatures" }, undefined, new Headers({ "x-request-id": "req-9", "set-cookie": "s=1", "x-ratelimit-remaining": "9" }));
    expect(summarizePrivyError(err)).toEqual({
      kind: "api",
      status: 401,
      privyCode: "zero_correct_authorization_signatures",
      message: "nope",
      requestId: "req-9",
      body: { error: "nope", code: "zero_correct_authorization_signatures" },
      headers: { "x-request-id": "req-9", "x-ratelimit-remaining": "9" },
    });
    expect(summarizePrivyError(classifyPrivyError(err, "wallets.raw_sign"))).toMatchObject({ kind: "api", peraCode: "signer_missing", status: 401 });
    expect(summarizePrivyError(new PeraError("signer_missing", "pera's signer is not on this wallet"))).toEqual({
      kind: "pera",
      peraCode: "signer_missing",
      message: "pera's signer is not on this wallet",
    });
  });
});
