import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEMO_CONTRACT, EVM, OWNER, PAYEE, TOKEN_A, TOKEN_B, USDC_SAC, XLM } from "../testing/fixtures";
import { buildGrantRules } from "./grant";
import { canonicalHash, canonicalize, grantRulesHash, sha256Hex } from "./hash";
import { PolicySchema } from "./schema";

/** IEEE-754 double from its 16-hex-digit bit pattern (RFC 8785 Appendix B notation). */
function double(bits: string): number {
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt(`0x${bits}`));
  return view.getFloat64(0);
}

describe("canonicalize (RFC 8785)", () => {
  // The JSON texts below are plain string literals on purpose: the test transformer decodes \uXXXX
  // escapes inside String.raw templates, which would change the input.
  it("serialises the §3.2.2 example: sorted members, ES number format, minimal escaping, no whitespace", () => {
    const text =
      '{\n  "numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],\n' +
      '  "string": "\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/",\n' +
      '  "literals": [null, true, false]\n}';
    expect(canonicalize(JSON.parse(text))).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    );
  });

  it("orders properties by UTF-16 code units, so a non-BMP key sorts before U+FB33 (§3.2.3)", () => {
    const text =
      '{\n  "\\u20ac": "Euro Sign",\n  "\\r": "Carriage Return",\n  "\\ufb33": "Hebrew Letter Dalet With Dagesh",\n  "1": "One",\n' +
      '  "\\ud83d\\ude00": "Emoji: Grinning Face",\n  "\\u0080": "Control",\n  "\\u00f6": "Latin Small Letter O With Diaeresis"\n}';
    expect(canonicalize(JSON.parse(text))).toBe(
      '{"\\r":"Carriage Return","1":"One","\u0080":"Control","ö":"Latin Small Letter O With Diaeresis","€":"Euro Sign","😀":"Emoji: Grinning Face","דּ":"Hebrew Letter Dalet With Dagesh"}',
    );
  });

  it("sorts nested objects and keeps array order", () => {
    expect(canonicalize({ b: [3, { z: 1, a: 2 }, 1], a: { y: null, x: true } })).toBe('{"a":{"x":true,"y":null},"b":[3,{"a":2,"z":1},1]}');
    expect(canonicalize({})).toBe("{}");
    expect(canonicalize([])).toBe("[]");
    expect(canonicalize("")).toBe('""');
  });

  it.each([
    ["0000000000000000", "0"],
    ["8000000000000000", "0"],
    ["0000000000000001", "5e-324"],
    ["8000000000000001", "-5e-324"],
    ["7fefffffffffffff", "1.7976931348623157e+308"],
    ["ffefffffffffffff", "-1.7976931348623157e+308"],
    ["4340000000000000", "9007199254740992"],
    ["c340000000000000", "-9007199254740992"],
    ["4430000000000000", "295147905179352830000"],
    ["44b52d02c7e14af5", "9.999999999999997e+22"],
    ["44b52d02c7e14af6", "1e+23"],
    ["44b52d02c7e14af7", "1.0000000000000001e+23"],
    ["444b1ae4d6e2ef4e", "999999999999999700000"],
    ["444b1ae4d6e2ef4f", "999999999999999900000"],
    ["444b1ae4d6e2ef50", "1e+21"],
    ["3eb0c6f7a0b5ed8c", "9.999999999999997e-7"],
    ["3eb0c6f7a0b5ed8d", "0.000001"],
    ["41b3de4355555553", "333333333.3333332"],
    ["41b3de4355555554", "333333333.33333325"],
    ["41b3de4355555555", "333333333.3333333"],
    ["41b3de4355555556", "333333333.3333334"],
    ["41b3de4355555557", "333333333.33333343"],
    ["becbf647612f3696", "-0.0000033333333333333333"],
    ["43143ff3c1cb0959", "1424953923781206.2"],
  ])("serialises the double %s as %s (Appendix B)", (bits, expected) => {
    expect(canonicalize(double(bits))).toBe(expected);
  });

  it("escapes only quote, backslash and U+0000..U+001F; other characters stay as they are", () => {
    const controls = Array.from({ length: 0x20 }, (_, i) => String.fromCharCode(i)).join("");
    expect(canonicalize(controls)).toBe(
      '"\\u0000\\u0001\\u0002\\u0003\\u0004\\u0005\\u0006\\u0007\\b\\t\\n\\u000b\\f\\r\\u000e\\u000f' +
        '\\u0010\\u0011\\u0012\\u0013\\u0014\\u0015\\u0016\\u0017\\u0018\\u0019\\u001a\\u001b\\u001c\\u001d\\u001e\\u001f"',
    );
    expect(canonicalize('a"b\\c/d')).toBe('"a\\"b\\\\c/d"');
    expect(canonicalize("\u007f\u0080  😀é")).toBe('"\u007f\u0080  😀é"');
  });

  it("escapes keys like values", () => {
    expect(canonicalize({ "a\nb": 1, '"': 2 })).toBe('{"\\"":2,"a\\nb":1}');
  });

  it("accepts null-prototype objects", () => {
    const o = Object.create(null) as Record<string, unknown>;
    o["b"] = 1;
    o["a"] = 2;
    expect(canonicalize(o)).toBe('{"a":2,"b":1}');
  });

  const cyclic: Record<string, unknown> = {};
  cyclic["self"] = cyclic;

  it.each<[string, unknown]>([
    ["undefined", undefined],
    ["undefined in an array", [1, undefined]],
    ["undefined as a property value", { a: undefined }],
    ["a bigint", 1n],
    ["a nested bigint", { amount: 10n }],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["a function", () => 1],
    ["a symbol", Symbol("x")],
    ["a lone high surrogate", "a\ud83d"],
    ["a lone low surrogate in a key", { "\ude00": 1 }],
    ["a cycle", cyclic],
    ["an array hole", [1, , 3]],
    ["a Date", new Date(0)],
    ["a Map", new Map()],
    ["a class instance", new (class Point {})()],
    ["a symbol-keyed property", { [Symbol("k")]: 1 }],
  ])("rejects %s", (_name, value) => {
    expect(() => canonicalize(value)).toThrow(expect.objectContaining({ code: "jcs_unsupported_value" }));
  });

  it("allows the same object twice when it is not an ancestor", () => {
    const shared = { a: 1 };
    expect(canonicalize([shared, shared])).toBe('[{"a":1},{"a":1}]');
  });
});

describe("grantRulesHash", () => {
  const policy = PolicySchema.parse({
    version: 1,
    autoTools: ["sign", "pay"],
    perCall: { [XLM]: "100000000", [USDC_SAC]: "10000000" },
    daily: { [XLM]: "1000000000", [USDC_SAC]: "50000000" },
    writeContracts: [DEMO_CONTRACT],
    payPayees: [PAYEE],
    payDomains: ["pay.demo.example", "*.X402.example"],
    bridgeDestination: EVM.toUpperCase().replace("0X", "0x"),
  });
  const rules = buildGrantRules({
    policy,
    wallet: OWNER,
    signerId: "kq_fixture",
    agentTokenHashes: [TOKEN_B, TOKEN_A, TOKEN_B],
    createdAt: new Date("2026-12-13T10:00:00.000Z"),
    expiresAt: new Date("2026-12-20T10:00:00.000Z"),
  });

  const CANONICAL =
    '{"agentTokenHashes":["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],' +
    '"autoTools":["pay","sign"],"bridgeDestination":"0xabababababababababababababababababababab","createdAt":"2026-12-13T10:00:00.000Z",' +
    '"daily":{"CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA":"50000000","CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC":"1000000000"},' +
    '"expiresAt":"2026-12-20T10:00:00.000Z","network":"stellar:testnet","payDomains":["*.x402.example","pay.demo.example"],' +
    '"payPayees":["GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA"],' +
    '"perCall":{"CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA":"10000000","CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC":"100000000"},' +
    '"signerId":"kq_fixture","version":1,"wallet":"GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H",' +
    '"writeContracts":["CAFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUTSM"]}';
  const HASH = "7b6fad3cfd110121dcd2a89146989611c59e8c24f6be9fc7a7e9fae94129ad3d";

  it("canonicalises the fixture grant exactly (snapshot)", () => {
    expect(canonicalize(rules)).toBe(CANONICAL);
  });

  it("is sha256 of the UTF-8 canonical JSON, lower-case hex (snapshot, cross-checked with node:crypto)", () => {
    expect(grantRulesHash(rules)).toBe(HASH);
    expect(createHash("sha256").update(Buffer.from(CANONICAL, "utf8")).digest("hex")).toBe(HASH);
    expect(canonicalHash(rules)).toBe(HASH);
  });

  it("does not depend on property insertion order", () => {
    const reversed = Object.fromEntries(Object.entries(rules).reverse()) as typeof rules;
    expect(grantRulesHash(reversed)).toBe(HASH);
  });

  it("changes when any rule changes", () => {
    expect(grantRulesHash({ ...rules, perCall: { ...rules.perCall, [XLM]: "100000001" } })).not.toBe(HASH);
    expect(grantRulesHash({ ...rules, agentTokenHashes: [TOKEN_A] })).not.toBe(HASH);
  });

  it("hashes UTF-8 bytes", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("€")).toBe(createHash("sha256").update("€", "utf8").digest("hex"));
  });
});
