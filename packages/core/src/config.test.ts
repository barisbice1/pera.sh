import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { csv, loadDotEnv, optionalEnv, parseEnvWith } from "./config";
import { isPeraError } from "./errors";

const KEYS = ["PERA_TEST_A", "PERA_TEST_B", "PERA_TEST_EMPTY", "RELAYER_TEST_KEY"];

afterEach(() => {
  for (const k of KEYS) delete process.env[k];
});

describe("loadDotEnv", () => {
  it("fills unset variables and never overrides the environment", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pera-env-"));
    const file = path.join(dir, ".env");
    writeFileSync(file, "PERA_TEST_A=from-file\nPERA_TEST_B=from-file\n");
    process.env.PERA_TEST_B = "from-env";
    loadDotEnv(file);
    expect(process.env.PERA_TEST_A).toBe("from-file");
    expect(process.env.PERA_TEST_B).toBe("from-env");
  });

  it("ignores a missing file", () => {
    expect(() => loadDotEnv("/nonexistent/.env")).not.toThrow();
  });

  it("leaves out the keys `skip` accepts (the API skips the relayer's RELAYER_ keys)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pera-env-"));
    const file = path.join(dir, ".env");
    writeFileSync(file, "PERA_TEST_A=from-file\nRELAYER_TEST_KEY=0xgas-key\n");
    loadDotEnv(file, { skip: (key) => key.startsWith("RELAYER_") });
    expect(process.env.PERA_TEST_A).toBe("from-file");
    expect(process.env.RELAYER_TEST_KEY).toBeUndefined();
    // Without a filter the same file fills it.
    loadDotEnv(file);
    expect(process.env.RELAYER_TEST_KEY).toBe("0xgas-key");
  });
});

describe("parseEnvWith", () => {
  const schema = z.object({
    PERA_TEST_A: z.string().min(3),
    PERA_TEST_EMPTY: optionalEnv(z.string().url()),
  });

  it("treats empty strings as unset for optional variables", () => {
    const env = parseEnvWith(schema, { PERA_TEST_A: "abc", PERA_TEST_EMPTY: "" });
    expect(env.PERA_TEST_EMPTY).toBeUndefined();
  });

  it("lists every invalid variable without echoing values", () => {
    try {
      parseEnvWith(schema, { PERA_TEST_A: "x", PERA_TEST_EMPTY: "not-a-url-secret-value" });
      expect.unreachable();
    } catch (e) {
      expect(isPeraError(e) && e.code).toBe("invalid_env");
      const msg = (e as Error).message;
      expect(msg).toContain("PERA_TEST_A");
      expect(msg).toContain("PERA_TEST_EMPTY");
      expect(msg).not.toContain("not-a-url-secret-value");
    }
  });
});

describe("csv", () => {
  it("splits and trims", () => {
    expect(csv(" a, b ,,c ")).toEqual(["a", "b", "c"]);
    expect(csv(undefined)).toEqual([]);
  });
});
