import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { APIError } from "@privy-io/node";
import { Keypair, NetworkError, Networks, TransactionBuilder, TransactionFailedError, type Transaction } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendEvidence,
  buildSelfPayment,
  captureBodyKept,
  checkExportedKey,
  createHttpRecorder,
  EVIDENCE_GATE,
  exitCodeFor,
  inspectJwt,
  judgeIdentityTokenExchange,
  judgeRefusal,
  judgeSignature,
  main,
  MAX_MEMO_BYTES,
  parseArgs,
  reduceCapture,
  refusalOf,
  scrubBrowserCapture,
  signatureVerifies,
  submissionFailure,
  txHashHex,
  UsageError,
  type SignOutcome,
} from "./spike-privy-signer";

const owner = Keypair.random();
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const fakeJwt = (payload: Record<string, unknown>) =>
  `${[{ alg: "ES256", typ: "JWT" }, payload].map((p) => Buffer.from(JSON.stringify(p)).toString("base64url")).join(".")}.c2lnbmF0dXJlLXNpZ25hdHVyZQ`;

describe("parseArgs", () => {
  it("defaults to help and the plan's retry delays (now, ~1 min, ~5 min)", () => {
    expect(parseArgs([])).toEqual({ command: "help", positionals: [], force: false, delaysSec: [0, 60, 300] });
  });

  it("reads commands, positionals and options in both spellings", () => {
    const removedAt = "2026-12-14T09:00:00.000Z";
    expect(parseArgs(["after-remove", "w1", "--delays", "0,30", `--removed-at=${removedAt}`, "--step", "5b", "--evidence=/tmp/e.json", "--force"])).toEqual({
      command: "after-remove",
      positionals: ["w1"],
      force: true,
      delaysSec: [0, 30],
      removedAt: new Date(removedAt),
      step: "5b",
      evidence: "/tmp/e.json",
    });
    expect(parseArgs(["get", "w1", "--expect-signer", "absent"]).expectSigner).toBe("absent");
  });

  it.each([
    [["--bogus"]],
    [["get", "--step"]],
    [["get", "--step", "--force"]],
    [["after-remove", "w1", "--delays", "60,0"]],
    [["after-remove", "w1", "--delays", "0,3601"]],
    [["after-remove", "w1", "--delays", "0,1.5"]],
    [["after-remove", "w1", "--removed-at", "yesterday"]],
    [["get", "w1", "--expect-signer", "maybe"]],
  ])("rejects %j", (argv) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
  });
});

describe("buildSelfPayment", () => {
  const build = (memo = "pera gate day1 step4") => buildSelfPayment({ address: owner.publicKey(), sequence: "100", nowSec: 1_800_000_000, memo });

  it("builds a 1 XLM testnet payment from the wallet to itself, valid for 5 minutes", () => {
    const tx = build();
    expect(tx.networkPassphrase).toBe(Networks.TESTNET);
    expect(tx.source).toBe(owner.publicKey());
    expect(tx.sequence).toBe("101");
    expect(tx.fee).toBe("1000");
    expect(tx.timeBounds).toEqual({ minTime: "0", maxTime: "1800000300" });
    expect(tx.operations).toHaveLength(1);
    const op = tx.operations[0];
    if (op?.type !== "payment") throw new Error("expected a payment");
    expect(op.destination).toBe(owner.publicKey());
    expect(op.amount).toBe("1.0000000");
    expect(op.asset.isNative()).toBe(true);
    expect(tx.memo.type).toBe("text");
    // SDK 17 decodes a text memo to bytes.
    const memo = tx.memo.value;
    expect(typeof memo === "string" ? memo : Buffer.from(memo as Uint8Array).toString("utf8")).toBe("pera gate day1 step4");
  });

  it("hashes to hex (SDK 17 returns bytes) and the hash commits to the testnet passphrase", () => {
    const tx = build();
    const hashHex = txHashHex(tx);
    expect(hashHex).toMatch(/^[0-9a-f]{64}$/);
    expect(txHashHex(TransactionBuilder.fromXDR(tx.toXdr(), Networks.TESTNET) as Transaction)).toBe(hashHex);
    expect(txHashHex(TransactionBuilder.fromXDR(tx.toXdr(), Networks.PUBLIC) as Transaction)).not.toBe(hashHex);
  });

  it("rejects a non-G address and a memo over 28 bytes", () => {
    expect(() => buildSelfPayment({ address: "GABC", sequence: "1", nowSec: 0, memo: "x" })).toThrow(UsageError);
    expect(() => build("ü".repeat(15))).toThrow(/28 bytes/);
    expect(() => build("x".repeat(MAX_MEMO_BYTES))).not.toThrow();
  });
});

describe("signatureVerifies", () => {
  it("checks a raw ed25519 signature over the hash against the G address", () => {
    const hashHex = "ab".repeat(32);
    const sig = hex(owner.sign(Buffer.from(hashHex, "hex")));
    expect(signatureVerifies(owner.publicKey(), hashHex, sig)).toBe(true);
    expect(signatureVerifies(Keypair.random().publicKey(), hashHex, sig)).toBe(false);
    expect(signatureVerifies(owner.publicKey(), "cd".repeat(32), sig)).toBe(false);
    expect(signatureVerifies("not-an-address", hashHex, sig)).toBe(false);
  });
});

describe("inspectJwt", () => {
  it("tells an identity token from an access token without returning the token or the subject", () => {
    const summary = inspectJwt(fakeJwt({ iss: "privy.io", aud: "app-1", sub: "did:privy:subject-1", iat: 1_800_000_000, exp: 1_800_003_600, linked_accounts: "[]" }));
    expect(summary).toEqual({
      kind: "identity",
      iss: "privy.io",
      aud: "app-1",
      issuedAt: new Date(1_800_000_000_000).toISOString(),
      expiresAt: new Date(1_800_003_600_000).toISOString(),
      claims: ["aud", "exp", "iat", "iss", "linked_accounts", "sub"],
    });
    expect(JSON.stringify(summary)).not.toContain("subject-1");
    expect(inspectJwt(fakeJwt({ sid: "s1", sub: "x" })).kind).toBe("access");
    expect(inspectJwt(fakeJwt({ sub: "x" })).kind).toBe("unknown");
    expect(inspectJwt("not a jwt")).toEqual({ kind: "unknown", claims: [] });
  });
});

describe("checkExportedKey", () => {
  const seedHex = hex(owner.rawSecretKey());

  it("derives the wallet address from a 32-byte seed or seed + public key, and never returns the key", () => {
    const r32 = checkExportedKey(`0x${seedHex}\n`, owner.publicKey());
    expect(r32).toEqual({ match: true, format: "32-byte seed" });
    const r64 = checkExportedKey(`0x${seedHex}${hex(owner.rawPublicKey())}`, owner.publicKey());
    expect(r64).toEqual({ match: true, format: "64-byte seed+public key", embeddedPublicKeyMatches: true });
    expect(checkExportedKey(`${seedHex}${hex(Keypair.random().rawPublicKey())}`, owner.publicKey()).embeddedPublicKeyMatches).toBe(false);
    expect(checkExportedKey(seedHex, Keypair.random().publicKey()).match).toBe(false);
    expect(JSON.stringify([r32, r64])).not.toContain(seedHex.slice(0, 16));
  });

  it("refuses malformed input without echoing it", () => {
    const bad = "0xSECRET-not-a-key";
    expect(() => checkExportedKey(bad, owner.publicKey())).toThrow(UsageError);
    expect(() => checkExportedKey(bad, owner.publicKey())).not.toThrow(/SECRET/);
    expect(() => checkExportedKey("ab".repeat(48), owner.publicKey())).toThrow(UsageError);
  });
});

describe("verdicts", () => {
  const signed = (verifies: boolean): SignOutcome => ({ kind: "signed", signatureHex: "00".repeat(64), verifies });
  const refused = (code: string): SignOutcome => ({ kind: "refused", code, message: "m" });

  it("steps 2 and 5: only an authorization refusal passes; any signature fails", () => {
    expect(judgeRefusal(refused("signer_missing"))).toBe("pass");
    expect(judgeRefusal(refused("privy_unavailable"))).toBe("inconclusive");
    expect(judgeRefusal(refused("privy_invalid_request"))).toBe("inconclusive");
    expect(judgeRefusal(signed(true))).toBe("fail");
    expect(judgeRefusal(signed(false))).toBe("fail");
  });

  it("step 4: a verifying signature passes; an outage is inconclusive", () => {
    expect(judgeSignature(signed(true))).toBe("pass");
    expect(judgeSignature(signed(false))).toBe("fail");
    expect(judgeSignature(refused("signer_missing"))).toBe("fail");
    expect(judgeSignature(refused("privy_unavailable"))).toBe("inconclusive");
  });

  it("step 6 with an identity token (G6): any refusal but an outage passes", () => {
    expect(judgeIdentityTokenExchange(refused("privy_invalid_request"))).toBe("pass");
    expect(judgeIdentityTokenExchange(refused("signer_missing"))).toBe("pass");
    expect(judgeIdentityTokenExchange(refused("privy_unavailable"))).toBe("inconclusive");
    expect(judgeIdentityTokenExchange(signed(true))).toBe("fail");
  });

  it("maps verdicts to exit codes", () => {
    expect(exitCodeFor([])).toBe(0);
    expect(exitCodeFor(["pass", "pass"])).toBe(0);
    expect(exitCodeFor(["pass", "inconclusive"])).toBe(1);
    expect(exitCodeFor(["inconclusive", "fail"])).toBe(2);
  });

  it("classifies Privy's raw_sign refusal with status, code and request id", () => {
    const err = APIError.generate(401, { error: "No valid authorization signatures", code: "zero_correct_authorization_signatures" }, undefined, new Headers({ "x-request-id": "req-1" }));
    expect(refusalOf(err)).toEqual({
      kind: "refused",
      code: "signer_missing",
      status: 401,
      privyCode: "zero_correct_authorization_signatures",
      requestId: "req-1",
      message: expect.any(String),
    });
    expect(refusalOf(APIError.generate(503, { error: "down" }, undefined, new Headers()))).toMatchObject({ kind: "refused", code: "privy_unavailable" });
  });
});

describe("submissionFailure", () => {
  const rejected = (transaction: string, operations?: string[]) =>
    new TransactionFailedError("Transaction submission failed", {
      status: 400,
      statusText: "Bad Request",
      data: { title: "Transaction Failed", status: 400, extras: { result_codes: { transaction, ...(operations ? { operations } : {}) } } },
    });

  it("fails step 4 only when the network rejects the signature itself", () => {
    expect(submissionFailure(rejected("tx_bad_auth"))).toMatchObject({ successful: false, verdict: "fail", status: 400, resultCodes: { transaction: "tx_bad_auth", operations: [] } });
    expect(submissionFailure(rejected("tx_failed", ["op_bad_auth"])).verdict).toBe("fail");
  });

  it("leaves sequence, balance and Horizon outages inconclusive", () => {
    expect(submissionFailure(rejected("tx_bad_seq")).verdict).toBe("inconclusive");
    expect(submissionFailure(rejected("tx_failed", ["op_underfunded"])).verdict).toBe("inconclusive");
    expect(submissionFailure(new NetworkError("Gateway Timeout", { status: 504 }))).toMatchObject({ verdict: "inconclusive", status: 504 });
    expect(submissionFailure(new Error("socket hang up"))).toEqual({ successful: false, verdict: "inconclusive", message: "socket hang up" });
  });
});

describe("createHttpRecorder", () => {
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

  it("keeps status, timing, request ids and raw_sign bodies; redacts credentials", async () => {
    let t = 1_000;
    const recorder = createHttpRecorder(
      async () => json(401, { error: "Invalid authorization signature", code: "zero_correct_authorization_signatures" }, { "x-request-id": "req-7" }),
      () => (t += 25),
    );
    const hash = `0x${"ab".repeat(32)}`;
    const res = await recorder.fetch("https://api.privy.io/v1/wallets/w1/raw_sign", {
      method: "POST",
      headers: {
        authorization: "Basic YXBwOnNlY3JldC1hcHAtc2VjcmV0",
        "privy-app-id": "app-1",
        "privy-authorization-signature": "sigAAAA,sigBBBB",
        "privy-idempotency-key": "k1",
        "privy-request-expiry": "1800000030000",
      },
      body: JSON.stringify({ params: { hash } }),
    });
    // The SDK still gets an unread body.
    expect(await res.json()).toMatchObject({ code: "zero_correct_authorization_signatures" });
    const [x, ...rest] = recorder.drain();
    expect(rest).toEqual([]);
    expect(x).toMatchObject({
      startedAt: new Date(1_025).toISOString(),
      durationMs: 25,
      method: "POST",
      url: "https://api.privy.io/v1/wallets/w1/raw_sign",
      status: 401,
      requestHeaders: {
        authorization: "Basic [redacted]",
        "privy-app-id": "app-1",
        "privy-authorization-signature": "[2 signature(s) redacted]",
        "privy-idempotency-key": "k1",
        "privy-request-expiry": "1800000030000",
      },
      requestBody: { params: { hash } },
      responseHeaders: { "x-request-id": "req-7" },
      responseBody: { code: "zero_correct_authorization_signatures" },
    });
    expect(JSON.stringify(x)).not.toMatch(/YXBwOnNlY3JldC1hcHAtc2VjcmV0|sigAAAA|sigBBBB/);
    expect(recorder.drain()).toEqual([]);
  });

  it("never keeps the session-token exchange or user records", async () => {
    const recorder = createHttpRecorder(async (input) =>
      String(input).endsWith("/authenticate")
        ? json(200, { encrypted_authorization_key: { ciphertext: "c".repeat(40) }, wallets: [] })
        : json(200, { id: "did:privy:u", linked_accounts: [{ type: "email", address: "owner@example.com" }] }),
    );
    await recorder.fetch("https://api.privy.io/v1/wallets/authenticate", {
      method: "POST",
      body: JSON.stringify({ user_jwt: fakeJwt({ sid: "s", sub: "did:privy:u" }), encryption_type: "HPKE", recipient_public_key: "pk" }),
    });
    await recorder.fetch("https://api.privy.io/v1/users/did:privy:u");
    const [auth, user] = recorder.drain();
    expect(auth?.requestBody).toBeUndefined();
    expect(auth?.responseBody).toEqual({ omitted: "encrypted user signing key", keys: ["encrypted_authorization_key", "wallets"] });
    expect(user?.responseBody).toMatchObject({ omitted: "user record (personal data)" });
    expect(JSON.stringify([auth, user])).not.toMatch(/eyJ|owner@example\.com|cccccccc/);
  });

  it("records a network failure and rethrows it", async () => {
    const recorder = createHttpRecorder(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(recorder.fetch("https://api.privy.io/v1/wallets/w1")).rejects.toThrow("fetch failed");
    expect(recorder.drain()[0]).toMatchObject({ method: "GET", error: "fetch failed" });
  });
});

describe("reduceCapture", () => {
  const jwt = fakeJwt({ sid: "s1", sub: "did:privy:u" });
  const entry = (
    method: string,
    url: string,
    o: { reqHeaders?: Array<{ name: string; value: string }>; reqBody?: unknown; resBody?: unknown; resHeaders?: Array<{ name: string; value: string }> } = {},
  ) => ({
    startedDateTime: "2026-12-14T09:00:00.000Z",
    time: 120,
    request: { method, url, headers: o.reqHeaders ?? [], ...(o.reqBody === undefined ? {} : { postData: { mimeType: "application/json", text: JSON.stringify(o.reqBody) } }) },
    response: { status: 200, statusText: "OK", headers: o.resHeaders ?? [], content: { mimeType: "application/json", ...(o.resBody === undefined ? {} : { text: JSON.stringify(o.resBody) }) } },
  });
  const signers = [{ signer_id: "kq1", override_policy_ids: [] }];
  const har = {
    log: {
      version: "1.2",
      entries: [
        entry("PATCH", "https://auth.privy.io/api/v1/wallets/w1", {
          reqHeaders: [
            { name: "Authorization", value: `Bearer ${jwt}` },
            { name: "privy-app-id", value: "app-1" },
            { name: "privy-authorization-signature", value: "sig-FFFF" },
            { name: "privy-request-expiry", value: "1800000030000" },
            { name: "Cookie", value: "privy-token=cookie-CCCC" },
          ],
          reqBody: { additional_signers: signers },
          resBody: { id: "w1", additional_signers: signers },
          resHeaders: [
            { name: "x-request-id", value: "req-3" },
            { name: "set-cookie", value: "privy-session=session-DDDD" },
          ],
        }),
        entry("POST", "https://auth.privy.io/api/v1/sessions", {
          reqBody: { refresh_token: "refresh-AAAA" },
          resBody: { token: jwt, identity_token: jwt, refresh_token: "refresh-BBBB", user: { linked_accounts: [{ type: "email", address: "owner@example.com" }] } },
        }),
        entry("POST", "https://auth.privy.io/api/v1/wallets/w1/export", { resBody: { ciphertext: "deadbeef".repeat(12), encapsulated_key: "ek" } }),
        entry("GET", "https://horizon-testnet.stellar.org/accounts/G1"),
        entry("GET", "https://auth.privy.io/api/v1/apps/app-1?privy_oauth_code=oauth-EEEE&chain=stellar"),
      ],
    },
  };

  it("keeps Privy wallet calls and drops credentials, tokens, keys, personal data and other hosts", () => {
    const out = reduceCapture(har) as Array<{ request: Record<string, unknown> & { headers: Record<string, string> }; response: Record<string, unknown> & { headers: Record<string, string> } }>;
    expect(out).toHaveLength(4);
    const [patch, session, exported, app] = out;
    expect(patch).toMatchObject({
      request: {
        method: "PATCH",
        url: "https://auth.privy.io/api/v1/wallets/w1",
        headers: { "privy-app-id": "app-1", "privy-authorization-signature": "[1 signature(s) redacted]", "privy-request-expiry": "1800000030000" },
        body: { additional_signers: signers },
      },
      response: { status: 200, headers: { "x-request-id": "req-3" }, body: { id: "w1", additional_signers: signers } },
    });
    expect(Object.keys(patch?.request.headers ?? {})).not.toContain("authorization");
    expect(Object.keys(patch?.request.headers ?? {})).not.toContain("cookie");
    expect(Object.keys(patch?.response.headers ?? {})).not.toContain("set-cookie");
    expect(session?.response.body).toEqual({ omitted: expect.any(String), keys: ["identity_token", "refresh_token", "token", "user"] });
    expect(exported?.response.body).toEqual({ omitted: expect.any(String), keys: ["ciphertext", "encapsulated_key"] });
    expect(app?.request.url).toBe("https://auth.privy.io/api/v1/apps/app-1?privy_oauth_code=redacted&chain=stellar");
    const text = JSON.stringify(out);
    for (const secret of ["eyJ", "sig-FFFF", "cookie-CCCC", "session-DDDD", "refresh-AAAA", "refresh-BBBB", "oauth-EEEE", "owner@example.com", "deadbeef"]) {
      expect(text).not.toContain(secret);
    }
  });

  it.each([
    ["/api/v1/wallets", true],
    ["/api/v1/wallets/w1", true],
    ["/api/v1/wallets/w1/raw_sign", true],
    ["/api/v1/wallets/w1/export", false],
    ["/api/v1/wallets/authenticate", false],
    ["/api/v1/wallets/w1/balance", false],
    ["/api/v1/sessions", false],
    ["/api/v1/users/me", false],
  ])("body of %s kept: %s", (pathname, kept) => {
    expect(captureBodyKept(pathname)).toBe(kept);
  });

  it("scrubs any other JSON capture as it is", () => {
    expect(reduceCapture({ step: 3, error: `bad token ${jwt}`, headers: [{ name: "Authorization", value: "Bearer abc" }] })).toEqual({
      step: 3,
      error: "bad token [jwt]",
      headers: [{ name: "Authorization", value: "[redacted]" }],
    });
    expect(scrubBrowserCapture([{ name: "x-request-id", value: "req-1" }])).toEqual([{ name: "x-request-id", value: "req-1" }]);
  });
});

describe("evidence file", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "pera-gate-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("creates the file, appends entries and leaves no temporary file behind", async () => {
    const file = path.join(dir, "nested", "gate-day1.json");
    const first = { ts: "2026-12-14T09:00:00.000Z", step: "2", command: "negative" };
    const second = { ts: "2026-12-14T09:01:00.000Z", step: "3", command: "get", verdict: "pass" };
    expect(await appendEvidence(file, first)).toBe(1);
    expect(await appendEvidence(file, second)).toBe(2);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ gate: EVIDENCE_GATE, createdAt: first.ts, entries: [first, second] });
    expect(await readdir(path.dirname(file))).toEqual(["gate-day1.json"]);
  });

  it("refuses to overwrite a file that is not this gate's evidence", async () => {
    const other = path.join(dir, "other.json");
    await writeFile(other, JSON.stringify({ hello: "world" }));
    await expect(appendEvidence(other, { ts: "t", step: "1", command: "get" })).rejects.toThrow(/refusing/);
    expect(JSON.parse(await readFile(other, "utf8"))).toEqual({ hello: "world" });
    const broken = path.join(dir, "broken.json");
    await writeFile(broken, "{");
    await expect(appendEvidence(broken, { ts: "t", step: "1", command: "get" })).rejects.toThrow(/not valid JSON/);
  });

  it("export-check through main records the verdict, never the key", async () => {
    const io = (stdin: string, stdinIsTty: boolean) => {
      const lines: string[] = [];
      return { lines, io: { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l), stdin: async () => stdin, stdinIsTty } };
    };
    const seedHex = hex(owner.rawSecretKey());
    const file = path.join(dir, "gate-day1.json");
    const piped = io(`0x${seedHex}\n`, false);
    expect(await main(["export-check", owner.publicKey(), "--evidence", file], piped.io)).toBe(0);
    const text = await readFile(file, "utf8");
    expect(text).not.toContain(seedHex);
    expect(text).not.toContain(owner.secret());
    expect(JSON.parse(text).entries[0]).toMatchObject({ step: "7", command: "export-check", address: owner.publicKey(), match: true, verdict: "pass", http: [] });
    expect(piped.lines.join("\n")).not.toContain(seedHex);

    const typed = io(`0x${seedHex}`, true);
    expect(await main(["export-check", owner.publicKey(), "--evidence", file], typed.io)).toBe(1);
    expect(typed.lines.join("\n")).toContain("pipe the exported key");
  });
});

describe("main", () => {
  it("prints usage for help and rejects unknown commands and options", async () => {
    const lines: string[] = [];
    const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l), stdin: async () => "", stdinIsTty: true };
    expect(await main(["help"], io)).toBe(0);
    expect(lines.join("\n")).toContain("after-remove");
    expect(await main(["sign-everything"], io)).toBe(1);
    expect(lines.join("\n")).toContain("unknown command sign-everything");
    expect(await main(["get", "--bogus"], io)).toBe(1);
  });
});
