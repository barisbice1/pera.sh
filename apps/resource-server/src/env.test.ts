import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { USDC, X402, isPeraError } from "@pera/core";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_PORT, DEFAULT_PRICE_USDC, RESOURCE_SERVER_ENV_KEYS, parseResourceServerEnv, resourceServerEnvSource } from "./env";

/** StrKey of 32 bytes of 0x09: a valid account id that nobody holds a key for. */
const MERCHANT = "GAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSH7S";

function issues(env: Record<string, string | undefined>): string[] {
  try {
    parseResourceServerEnv(env);
  } catch (e) {
    if (isPeraError(e) && e.code === "invalid_env") return e.details?.["issues"] as string[];
    throw e;
  }
  throw new Error("expected invalid_env");
}

describe("parseResourceServerEnv", () => {
  it("needs only the merchant: x402.org, port 4021, 0.001 USDC", () => {
    expect(parseResourceServerEnv({ MERCHANT_STELLAR_ADDRESS: MERCHANT })).toEqual({
      nodeEnv: "development",
      host: "0.0.0.0",
      port: DEFAULT_PORT,
      merchant: MERCHANT,
      facilitatorUrl: X402.defaultFacilitator,
      priceUsdc: DEFAULT_PRICE_USDC,
      priceStroops: "10000",
      logLevel: "info",
    });
    expect(DEFAULT_PORT).toBe(4021);
    expect(X402.defaultFacilitator).toBe("https://www.x402.org/facilitator");
  });

  it("treats dotenv-style empty values as unset", () => {
    const config = parseResourceServerEnv({ MERCHANT_STELLAR_ADDRESS: ` ${MERCHANT} `, X402_FACILITATOR_URL: "", RESOURCE_SERVER_PORT: "", PORT: "", WEATHER_PRICE_USDC: "", HOST: "", NODE_ENV: "" });
    expect(config).toMatchObject({ merchant: MERCHANT, facilitatorUrl: X402.defaultFacilitator, port: 4021, priceStroops: "10000", host: "0.0.0.0", nodeEnv: "development" });
  });

  it("takes RESOURCE_SERVER_PORT over PORT, which the shared .env sets for the API", () => {
    expect(parseResourceServerEnv({ MERCHANT_STELLAR_ADDRESS: MERCHANT, PORT: "3000", RESOURCE_SERVER_PORT: "4100" }).port).toBe(4100);
    expect(parseResourceServerEnv({ MERCHANT_STELLAR_ADDRESS: MERCHANT, PORT: "8080" }).port).toBe(8080);
    for (const bad of ["0", "65536", "80.5", "http"]) expect(issues({ MERCHANT_STELLAR_ADDRESS: MERCHANT, RESOURCE_SERVER_PORT: bad })[0]).toMatch(/^RESOURCE_SERVER_PORT: /);
  });

  it.each([
    ["0.01", "100000"],
    ["1", "10000000"],
    ["0.0000001", "1"],
    ["12.5", "125000000"],
  ])("prices the endpoint at %s USDC = %s stroops", (price, stroops) => {
    expect(parseResourceServerEnv({ MERCHANT_STELLAR_ADDRESS: MERCHANT, WEATHER_PRICE_USDC: price })).toMatchObject({ priceUsdc: price, priceStroops: stroops });
  });

  it.each(["0", "0.0000000", "0.00000001", "-1", "1e3", "abc", "01", ".5", "1."])("refuses the price %s", (price) => {
    expect(issues({ MERCHANT_STELLAR_ADDRESS: MERCHANT, WEATHER_PRICE_USDC: price })).toEqual([expect.stringMatching(/^WEATHER_PRICE_USDC: /)]);
  });

  it("requires the merchant as a G address and never echoes the value", () => {
    expect(issues({})).toEqual(["MERCHANT_STELLAR_ADDRESS: required: the testnet account (G…) that receives the payments"]);
    expect(issues({ MERCHANT_STELLAR_ADDRESS: "  " })).toEqual(["MERCHANT_STELLAR_ADDRESS: required: the testnet account (G…) that receives the payments"]);
    // A contract id, a broken checksum, a muxed-looking typo, plain text.
    for (const bad of [USDC.sac, `${MERCHANT.slice(0, -1)}A`, `M${MERCHANT.slice(1)}`, "not-an-address"]) {
      const found = issues({ MERCHANT_STELLAR_ADDRESS: bad });
      expect(found).toEqual(["MERCHANT_STELLAR_ADDRESS: expected a Stellar account id (G…)"]);
      expect(found.join(" ")).not.toContain(bad);
    }
  });

  it("takes an http(s) facilitator URL without its trailing slash, https only in production", () => {
    const base = { MERCHANT_STELLAR_ADDRESS: MERCHANT };
    expect(parseResourceServerEnv({ ...base, X402_FACILITATOR_URL: "http://127.0.0.1:9999/facilitator/" }).facilitatorUrl).toBe("http://127.0.0.1:9999/facilitator");
    expect(parseResourceServerEnv({ ...base, NODE_ENV: "production", X402_FACILITATOR_URL: "https://channels.openzeppelin.com/x402/testnet" }).facilitatorUrl).toBe("https://channels.openzeppelin.com/x402/testnet");
    expect(parseResourceServerEnv({ ...base, NODE_ENV: "production" }).facilitatorUrl).toBe(X402.defaultFacilitator);
    expect(issues({ ...base, X402_FACILITATOR_URL: "ftp://facilitator.example" })).toEqual(["X402_FACILITATOR_URL: expected an absolute http(s) URL"]);
    expect(issues({ ...base, X402_FACILITATOR_URL: "facilitator.example" })).toEqual(["X402_FACILITATOR_URL: expected an absolute http(s) URL"]);
    expect(issues({ ...base, NODE_ENV: "production", X402_FACILITATOR_URL: "http://facilitator.example" })).toEqual(["X402_FACILITATOR_URL: must be https in production"]);
  });

  it("takes a pino LOG_LEVEL", () => {
    expect(parseResourceServerEnv({ MERCHANT_STELLAR_ADDRESS: MERCHANT, LOG_LEVEL: "warn" }).logLevel).toBe("warn");
    expect(issues({ MERCHANT_STELLAR_ADDRESS: MERCHANT, LOG_LEVEL: "verbose" })).toEqual([expect.stringMatching(/^LOG_LEVEL: /)]);
  });

  it("lists every problem at once", () => {
    expect(issues({ NODE_ENV: "staging", WEATHER_PRICE_USDC: "free", PORT: "-1" })).toHaveLength(4);
  });
});

describe("resourceServerEnvSource", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pera-resource-server-env-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** A .env shared with the API: the API's secrets and its PORT sit next to this server's variables. */
  const sharedDotEnv = path.join(dir, ".env");
  writeFileSync(
    sharedDotEnv,
    [
      "PORT=3000",
      "DATABASE_URL=postgres://pera:api-owner-pw@db/pera",
      "PRIVY_APP_SECRET=privy-app-secret-from-the-api",
      "RELAYER_EVM_PRIVATE_KEY=0xrelayer",
      `MERCHANT_STELLAR_ADDRESS=${MERCHANT}`,
      "X402_FACILITATOR_URL=https://www.x402.org/facilitator",
      "RESOURCE_SERVER_PORT=",
      "WEATHER_PRICE_USDC=0.002",
      "LOG_LEVEL=debug",
    ].join("\n"),
  );

  it("takes only its own variables from the file, and never the API's PORT", () => {
    expect(resourceServerEnvSource({}, sharedDotEnv)).toEqual({
      MERCHANT_STELLAR_ADDRESS: MERCHANT,
      X402_FACILITATOR_URL: "https://www.x402.org/facilitator",
      RESOURCE_SERVER_PORT: "",
      WEATHER_PRICE_USDC: "0.002",
      LOG_LEVEL: "debug",
    });
    expect(parseResourceServerEnv(resourceServerEnvSource({}, sharedDotEnv))).toMatchObject({ port: 4021, priceStroops: "20000", logLevel: "debug" });
  });

  it("lets the process environment win, PORT included", () => {
    const source = resourceServerEnvSource({ PORT: "8080", WEATHER_PRICE_USDC: "0.01", PRIVY_APP_SECRET: "inherited", HOME: "/home/pera" }, sharedDotEnv);
    expect(source).toMatchObject({ PORT: "8080", WEATHER_PRICE_USDC: "0.01", MERCHANT_STELLAR_ADDRESS: MERCHANT });
    expect(Object.keys(source).sort()).toEqual([...RESOURCE_SERVER_ENV_KEYS].filter((k) => k in source).sort());
    expect(source).not.toHaveProperty("PRIVY_APP_SECRET");
    expect(parseResourceServerEnv(source)).toMatchObject({ port: 8080, priceStroops: "100000" });
  });

  it("works without a .env file", () => {
    expect(resourceServerEnvSource({ MERCHANT_STELLAR_ADDRESS: MERCHANT, OTHER: "x" }, path.join(dir, "missing.env"))).toEqual({ MERCHANT_STELLAR_ADDRESS: MERCHANT });
  });
});
