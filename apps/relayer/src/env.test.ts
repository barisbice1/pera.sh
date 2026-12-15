import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseRelayerEnv, RELAYER_ENV_KEYS, relayerEnvSource } from "./env";

/** A throwaway key used only by these tests; it never held funds. */
const KEY = `0x${"4c".repeat(32)}`;
const DB = "postgres://pera_relayer:s3cret-pass@db.internal:5432/pera";

function problem(env: Record<string, string | undefined>): { message: string; details: string } {
  try {
    parseRelayerEnv(env);
  } catch (e) {
    const err = e as { code?: string; message: string; details?: unknown };
    expect(err.code).toBe("invalid_env");
    return { message: err.message, details: JSON.stringify(err.details) };
  }
  throw new Error("expected invalid_env");
}

describe("parseRelayerEnv", () => {
  it("fills the defaults: public Base Sepolia RPC, 5 s polling, Iris sandbox", () => {
    expect(parseRelayerEnv({ DATABASE_URL: DB, RELAYER_EVM_PRIVATE_KEY: KEY })).toEqual({
      DATABASE_URL: DB,
      RELAYER_EVM_PRIVATE_KEY: KEY,
      BASE_SEPOLIA_RPC_URL: "https://sepolia.base.org",
      POLL_MS: 5000,
      IRIS_URL: "https://iris-api-sandbox.circle.com",
      LOG_LEVEL: "info",
    });
  });

  it("treats empty values as unset, like a dotenv KEY= line", () => {
    const env = parseRelayerEnv({ DATABASE_URL: DB, RELAYER_EVM_PRIVATE_KEY: KEY, BASE_SEPOLIA_RPC_URL: "", POLL_MS: "", IRIS_URL: "", LOG_LEVEL: "", RELAYER_DATABASE_URL: "" });
    expect(env).toMatchObject({ DATABASE_URL: DB, BASE_SEPOLIA_RPC_URL: "https://sepolia.base.org", POLL_MS: 5000, LOG_LEVEL: "info" });
  });

  it("takes overrides and prefers RELAYER_DATABASE_URL over DATABASE_URL", () => {
    const env = parseRelayerEnv({
      DATABASE_URL: "postgres://pera:x@db/pera",
      RELAYER_DATABASE_URL: DB,
      RELAYER_EVM_PRIVATE_KEY: KEY,
      BASE_SEPOLIA_RPC_URL: "https://base-sepolia.example/v2/abc",
      POLL_MS: "2500",
      IRIS_URL: "https://iris.example/",
      LOG_LEVEL: "debug",
    });
    expect(env).toEqual({
      DATABASE_URL: DB,
      RELAYER_EVM_PRIVATE_KEY: KEY,
      BASE_SEPOLIA_RPC_URL: "https://base-sepolia.example/v2/abc",
      POLL_MS: 2500,
      IRIS_URL: "https://iris.example",
      LOG_LEVEL: "debug",
    });
    expect(parseRelayerEnv({ RELAYER_DATABASE_URL: DB, RELAYER_EVM_PRIVATE_KEY: KEY }).DATABASE_URL).toBe(DB);
  });

  it("requires a Postgres URL: the API's embedded PGlite cannot be shared", () => {
    expect(problem({ RELAYER_EVM_PRIVATE_KEY: KEY }).message).toMatch(/DATABASE_URL: required/);
    const bad = problem({ DATABASE_URL: "file:///data/pglite?password=hunter2", RELAYER_EVM_PRIVATE_KEY: KEY });
    expect(bad.message).toMatch(/DATABASE_URL: expected a postgres/);
    expect(bad.message + bad.details).not.toContain("hunter2");
  });

  it("requires the gas key and never echoes a malformed one", () => {
    expect(problem({ DATABASE_URL: DB }).message).toMatch(/RELAYER_EVM_PRIVATE_KEY: required/);
    for (const key of [KEY.slice(2), `${KEY}00`, `0x${"zz".repeat(32)}`]) {
      const p = problem({ DATABASE_URL: DB, RELAYER_EVM_PRIVATE_KEY: key });
      expect(p.message).toMatch(/RELAYER_EVM_PRIVATE_KEY: expected 0x followed by 64 hex characters/);
      expect(p.message + p.details).not.toContain(key);
      expect(p.message + p.details).not.toContain("4c4c4c4c");
    }
  });

  it("lists exactly the variables it reads", () => {
    expect([...RELAYER_ENV_KEYS].sort()).toEqual(["BASE_SEPOLIA_RPC_URL", "DATABASE_URL", "IRIS_URL", "LOG_LEVEL", "POLL_MS", "RELAYER_DATABASE_URL", "RELAYER_EVM_PRIVATE_KEY"]);
  });

  it("rejects a poll interval out of range and non-http URLs", () => {
    expect(problem({ DATABASE_URL: DB, RELAYER_EVM_PRIVATE_KEY: KEY, POLL_MS: "100" }).message).toMatch(/POLL_MS/);
    expect(problem({ DATABASE_URL: DB, RELAYER_EVM_PRIVATE_KEY: KEY, POLL_MS: "fast" }).message).toMatch(/POLL_MS/);
    expect(problem({ DATABASE_URL: DB, RELAYER_EVM_PRIVATE_KEY: KEY, BASE_SEPOLIA_RPC_URL: "ws://node" }).message).toMatch(/BASE_SEPOLIA_RPC_URL/);
    expect(problem({ DATABASE_URL: DB, RELAYER_EVM_PRIVATE_KEY: KEY, IRIS_URL: "iris" }).message).toMatch(/IRIS_URL/);
    expect(problem({ DATABASE_URL: DB, RELAYER_EVM_PRIVATE_KEY: KEY, LOG_LEVEL: "loud" }).message).toMatch(/LOG_LEVEL/);
  });
});

describe("relayerEnvSource", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pera-relayer-env-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** A .env shared with the API: the API's own secrets sit next to the relayer's variables. */
  const sharedDotEnv = path.join(dir, ".env");
  writeFileSync(
    sharedDotEnv,
    [
      "DATABASE_URL=postgres://pera:api-owner-pw@db/pera",
      `RELAYER_DATABASE_URL=${DB}`,
      `RELAYER_EVM_PRIVATE_KEY=${KEY}`,
      "POLL_MS=2000",
      "API_SESSION_SECRET=api-only-secret",
      "SOME_API_TOKEN=api-only-token",
      "",
    ].join("\n"),
  );

  it("takes only the relayer's variables from the .env, never writing to the environment", () => {
    const processEnv: Record<string, string | undefined> = { POLL_MS: "1000", LOG_LEVEL: "warn", HOME: "/home/relayer" };
    const source = relayerEnvSource(processEnv, sharedDotEnv);
    expect(source).toEqual({
      DATABASE_URL: "postgres://pera:api-owner-pw@db/pera",
      RELAYER_DATABASE_URL: DB,
      RELAYER_EVM_PRIVATE_KEY: KEY,
      POLL_MS: "1000",
      LOG_LEVEL: "warn",
    });
    expect(processEnv).toEqual({ POLL_MS: "1000", LOG_LEVEL: "warn", HOME: "/home/relayer" });
    expect(process.env.API_SESSION_SECRET).toBeUndefined();
    expect(parseRelayerEnv(source)).toMatchObject({ DATABASE_URL: DB, POLL_MS: 1000, LOG_LEVEL: "warn" });
  });

  it("works from the environment alone when there is no .env", () => {
    const source = relayerEnvSource({ DATABASE_URL: DB, RELAYER_EVM_PRIVATE_KEY: KEY, OTHER: "x" }, path.join(dir, "missing.env"));
    expect(source).toEqual({ DATABASE_URL: DB, RELAYER_EVM_PRIVATE_KEY: KEY });
  });
});
