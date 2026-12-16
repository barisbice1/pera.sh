import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB_TIMEOUT_MS } from "../testing";
import { openDb, type Db } from "./client";
import { canonicalIsoMs, isDatetimeInputError, jsonParam, MIN_TIMESTAMP_MS } from "./rows";

let db: Db;
beforeAll(async () => {
  db = await openDb();
}, TEST_DB_TIMEOUT_MS);
afterAll(async () => {
  await db.close();
});

const stored = async (text: string | null): Promise<unknown> => (await db.query<{ j: unknown }>("select $1::jsonb as j", [text]))[0]!.j;

describe("jsonParam", () => {
  it("turns U+0000 into U+FFFD in every string and key, so the jsonb write cannot fail on it", async () => {
    const value = { "k\u0000ey": "a\u0000b", nested: [{ "\u0000": ["x\u0000", 1n, null] }], fine: "ok" };
    const text = jsonParam(value)!;
    expect(text).not.toContain("\\u0000");
    expect(JSON.parse(text)).toEqual({ "k\ufffdey": "a\ufffdb", nested: [{ "\ufffd": ["x\ufffd", "1", null] }], fine: "ok" });
    expect(await stored(text)).toEqual(JSON.parse(text));
    expect(await stored(jsonParam("top-level \u0000"))).toBe("top-level \ufffd");
  });

  it("does the same for unpaired surrogates, whose \\u escapes jsonb refuses too, and keeps real pairs", async () => {
    const text = jsonParam({ lone: "a\uD800b", low: "\uDC00", pair: "smile \ud83d\ude00", ["key\uD800"]: true })!;
    expect(JSON.parse(text)).toEqual({ lone: "a\ufffdb", low: "\ufffd", pair: "smile \ud83d\ude00", "key\ufffd": true });
    expect(await stored(text)).toEqual(JSON.parse(text));
  });

  it("leaves a literal backslash-u text, dates and plain values as JSON.stringify writes them", async () => {
    const value = { escaped: "\\u0000", at: new Date("2026-12-13T10:00:00.000Z"), n: 12.5, list: [true, "x"] };
    expect(jsonParam(value)).toBe(JSON.stringify(value));
    expect(await stored(jsonParam(value))).toEqual({ escaped: "\\u0000", at: "2026-12-13T10:00:00.000Z", n: 12.5, list: [true, "x"] });
  });
});

describe("canonicalIsoMs", () => {
  it("accepts exactly toISOString's form in years 0001-9999", () => {
    expect(canonicalIsoMs("2026-12-13T10:00:00.000Z")).toBe(Date.parse("2026-12-13T10:00:00.000Z"));
    expect(canonicalIsoMs("0001-01-01T00:00:00.000Z")).toBe(MIN_TIMESTAMP_MS);
    expect(canonicalIsoMs("9999-12-31T23:59:59.999Z")).toBe(Date.parse("9999-12-31T23:59:59.999Z"));
    for (const s of ["1", "2026", "0000-01-01T00:00:00.000Z", "-000001-12-31T23:59:59.999Z", "+010000-01-01T00:00:00.000Z", "2026-12-13T10:00:00Z", "2026-12-13T10:00:00.000+00:00", "2026-02-30T00:00:00.000Z", ""]) {
      expect(canonicalIsoMs(s), s).toBeNull();
    }
  });

  it("names every timestamp Postgres takes: the bounds round-trip through timestamptz", async () => {
    for (const s of ["0001-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z"]) {
      const [row] = await db.query<{ t: string }>("select to_char($1::timestamptz at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') as t", [s]);
      expect(row!.t).toBe(s);
    }
    const refused = await db.query("select $1::timestamptz", ["0000-12-31T23:59:59.999Z"]).catch((e: unknown) => e);
    expect(isDatetimeInputError(refused)).toBe(true);
    expect(isDatetimeInputError(await db.query("select $1::timestamptz", ["1"]).catch((e: unknown) => e))).toBe(true);
    expect(isDatetimeInputError(new Error("plain"))).toBe(false);
  });
});
