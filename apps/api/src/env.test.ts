import { isPeraError } from "@pera/core";
import { StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { parseApiEnv } from "./env";

const CONTRACT_A = StrKey.encodeContract(Buffer.alloc(32, 0xa1));
const CONTRACT_B = StrKey.encodeContract(Buffer.alloc(32, 0xb2));

/** The invalid_env error of a parse that must fail, with its message. */
function envError(env: Record<string, string>): { message: string; issues: string[] } {
  try {
    parseApiEnv(env);
  } catch (e) {
    expect(isPeraError(e) && e.code).toBe("invalid_env");
    const issues = (isPeraError(e) ? e.details?.issues : undefined) as string[] | undefined;
    return { message: (e as Error).message, issues: issues ?? [] };
  }
  throw new Error("expected parseApiEnv to throw");
}

const PROD_OK = {
  NODE_ENV: "production",
  PUBLIC_API_URL: "https://api.pera.example",
  DASHBOARD_ORIGINS: "https://app.pera.example",
};

describe("parseApiEnv", () => {
  it("fills development defaults", () => {
    const env = parseApiEnv({});
    expect(env.NODE_ENV).toBe("development");
    expect(env.HOST).toBe("0.0.0.0");
    expect(env.PORT).toBe(3000);
    expect(env.PUBLIC_API_URL).toBe("http://localhost:3000");
    expect(env.DASHBOARD_ORIGINS).toEqual(["http://localhost:5173"]);
    expect(env.DASHBOARD_URL).toBe("http://localhost:5173");
    expect(env.ALLOW_HTTP_PAY).toBe(false);
    expect(env.payHttpHost).toBeNull();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.SOROSWAP_API_KEY).toBeUndefined();
  });

  it("treats empty strings as unset, as a copied .env.example has them", () => {
    const env = parseApiEnv({ DATABASE_URL: "", PORT: "", DASHBOARD_ORIGINS: "", SOROSWAP_API_KEY: "", GRANT_MIN_SECONDS: "", ALLOW_HTTP_PAY: "" });
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.PORT).toBe(3000);
    expect(env.DASHBOARD_ORIGINS).toEqual(["http://localhost:5173"]);
    expect(env.GRANT_MIN_SECONDS).toBeUndefined();
    expect(env.ALLOW_HTTP_PAY).toBe(false);
  });

  it("parses the port, the host and the log level", () => {
    const env = parseApiEnv({ PORT: "8080", HOST: "127.0.0.1", LOG_LEVEL: "warn" });
    expect(env).toMatchObject({ PORT: 8080, HOST: "127.0.0.1", LOG_LEVEL: "warn" });
    expect(envError({ PORT: "0" }).message).toContain("PORT");
    expect(envError({ PORT: "70000" }).message).toContain("PORT");
    expect(envError({ PORT: "http" }).message).toContain("PORT");
    expect(envError({ LOG_LEVEL: "verbose" }).message).toContain("LOG_LEVEL");
  });

  it("normalises dashboard origins to exactly what browsers send", () => {
    const env = parseApiEnv({ DASHBOARD_ORIGINS: " HTTPS://App.Pera.Example/ , http://localhost:5173, https://app.pera.example:443 " });
    expect(env.DASHBOARD_ORIGINS).toEqual(["https://app.pera.example", "http://localhost:5173"]);
    expect(env.DASHBOARD_URL).toBe("https://app.pera.example");
  });

  it.each([
    ["a path", "https://app.pera.example/dashboard"],
    ["a query", "http://localhost:5173?x=1"],
    ["a fragment", "http://localhost:5173#top"],
    ["credentials", "https://user:pw@app.pera.example"],
    ["a wildcard", "*"],
    ["a wildcard host", "https://*.pera.example"],
    ["the null origin", "null"],
    ["another scheme", "ftp://files.pera.example"],
    ["no scheme", "app.pera.example"],
  ])("refuses an origin with %s", (_what, origin) => {
    expect(envError({ DASHBOARD_ORIGINS: origin }).message).toContain("DASHBOARD_ORIGINS");
  });

  it("refuses an origin list with no entry", () => {
    expect(envError({ DASHBOARD_ORIGINS: " , " }).message).toContain("at least one origin");
  });

  it("strips trailing slashes from the public URLs and keeps an explicit DASHBOARD_URL", () => {
    const env = parseApiEnv({ PUBLIC_API_URL: "http://localhost:3000///", DASHBOARD_URL: "http://localhost:5173/app/" });
    expect(env.PUBLIC_API_URL).toBe("http://localhost:3000");
    expect(env.DASHBOARD_URL).toBe("http://localhost:5173/app");
  });

  it.each(["PUBLIC_API_URL", "DASHBOARD_URL", "DEMO_RESOURCE_URL", "STELLAR_RPC_URL", "STELLAR_HORIZON_URL"])("refuses a non-http URL in %s", (name) => {
    expect(envError({ [name]: "javascript:alert(1)" }).message).toContain(name);
    expect(envError({ [name]: "not a url" }).message).toContain(name);
  });

  it("accepts postgres URLs only and never echoes the database URL", () => {
    expect(parseApiEnv({ DATABASE_URL: "postgres://pera:pw@db:5432/pera" }).DATABASE_URL).toBe("postgres://pera:pw@db:5432/pera");
    expect(parseApiEnv({ DATABASE_URL: "postgresql://db/pera" }).DATABASE_URL).toBe("postgresql://db/pera");
    const err = envError({ DATABASE_URL: "mysql://root:hunter2-secret@db/pera" });
    expect(err.message).toContain("DATABASE_URL");
    expect(err.message).not.toContain("hunter2-secret");
    expect(JSON.stringify(err.issues)).not.toContain("hunter2-secret");
  });

  describe("demo resource and ALLOW_HTTP_PAY", () => {
    it("opens http for exactly the demo host and port", () => {
      const env = parseApiEnv({ DEMO_RESOURCE_URL: "http://demo.localhost:4021/api/stellar/weather", ALLOW_HTTP_PAY: "1" });
      expect(env.ALLOW_HTTP_PAY).toBe(true);
      expect(env.payHttpHost).toBe("demo.localhost:4021");
    });

    it("keeps payHttpHost null without the flag", () => {
      expect(parseApiEnv({ DEMO_RESOURCE_URL: "http://demo.localhost:4021/weather" }).payHttpHost).toBeNull();
      expect(parseApiEnv({ DEMO_RESOURCE_URL: "http://demo.localhost:4021/weather", ALLOW_HTTP_PAY: "false" }).payHttpHost).toBeNull();
    });

    it("accepts true/false/1/0 for the flag and nothing else", () => {
      expect(parseApiEnv({ DEMO_RESOURCE_URL: "http://demo.localhost/w", ALLOW_HTTP_PAY: "true" }).ALLOW_HTTP_PAY).toBe(true);
      expect(parseApiEnv({ ALLOW_HTTP_PAY: "0" }).ALLOW_HTTP_PAY).toBe(false);
      expect(envError({ ALLOW_HTTP_PAY: "yes" }).message).toContain("ALLOW_HTTP_PAY");
    });

    it("needs DEMO_RESOURCE_URL for ALLOW_HTTP_PAY", () => {
      expect(envError({ ALLOW_HTTP_PAY: "1" }).message).toContain("needs DEMO_RESOURCE_URL");
    });

    it.each(["http://127.0.0.1:4021/weather", "http://[::1]:4021/weather", "http://localhost:4021/weather"])("refuses %s: payDomains takes DNS names only", (url) => {
      expect(envError({ DEMO_RESOURCE_URL: url }).message).toMatch(/DEMO_RESOURCE_URL: the host must be a DNS name/);
    });
  });

  describe("Soroswap", () => {
    it("takes the key together with both contract ids", () => {
      const env = parseApiEnv({ SOROSWAP_API_KEY: "sk_live_abc", SOROSWAP_ROUTER_ID: CONTRACT_A, SOROSWAP_AGGREGATOR_ID: CONTRACT_B });
      expect(env).toMatchObject({ SOROSWAP_API_KEY: "sk_live_abc", SOROSWAP_ROUTER_ID: CONTRACT_A, SOROSWAP_AGGREGATOR_ID: CONTRACT_B });
    });

    it("refuses a key without the ids it validates against", () => {
      const err = envError({ SOROSWAP_API_KEY: "sk_live_abc", SOROSWAP_ROUTER_ID: CONTRACT_A });
      expect(err.message).toContain("SOROSWAP_AGGREGATOR_ID: required with SOROSWAP_API_KEY");
      expect(err.message).not.toContain("sk_live_abc");
      const both = envError({ SOROSWAP_API_KEY: "sk_live_abc" });
      expect(both.message).toContain("SOROSWAP_ROUTER_ID");
      expect(both.message).toContain("SOROSWAP_AGGREGATOR_ID");
    });

    it("lets the ids stand alone (the registry still knows the router without a key)", () => {
      expect(parseApiEnv({ SOROSWAP_ROUTER_ID: CONTRACT_A, SOROSWAP_AGGREGATOR_ID: CONTRACT_B }).SOROSWAP_API_KEY).toBeUndefined();
    });

    it("carries Soroswap's test USDC id when set", () => {
      expect(parseApiEnv({ SOROSWAP_USDC_ID: CONTRACT_A }).SOROSWAP_USDC_ID).toBe(CONTRACT_A);
      expect(parseApiEnv({}).SOROSWAP_USDC_ID).toBeUndefined();
      expect(envError({ SOROSWAP_USDC_ID: "USDC" }).message).toContain("SOROSWAP_USDC_ID");
    });

    it("refuses malformed keys and contract ids", () => {
      expect(envError({ SOROSWAP_API_KEY: "pk_abc", SOROSWAP_ROUTER_ID: CONTRACT_A, SOROSWAP_AGGREGATOR_ID: CONTRACT_B }).message).toContain("SOROSWAP_API_KEY");
      expect(envError({ SOROSWAP_API_KEY: "sk_ab c", SOROSWAP_ROUTER_ID: CONTRACT_A, SOROSWAP_AGGREGATOR_ID: CONTRACT_B }).message).toContain("SOROSWAP_API_KEY");
      expect(envError({ SOROSWAP_ROUTER_ID: "CNOTACONTRACT" }).message).toContain("SOROSWAP_ROUTER_ID");
      expect(envError({ DEMO_CONTRACT_ID: "GABC" }).message).toContain("DEMO_CONTRACT_ID");
    });
  });

  describe("production", () => {
    it("accepts an https deployment", () => {
      const env = parseApiEnv({ ...PROD_OK, DEMO_RESOURCE_URL: "https://demo.pera.example/weather", DATABASE_URL: "postgres://db/pera" });
      expect(env.NODE_ENV).toBe("production");
      expect(env.payHttpHost).toBeNull();
    });

    it("refuses the local and test switches", () => {
      expect(envError({ ...PROD_OK, GRANT_MIN_SECONDS: "1" }).message).toContain("GRANT_MIN_SECONDS: not allowed in production");
      expect(envError({ ...PROD_OK, DEMO_RESOURCE_URL: "https://demo.pera.example/w", ALLOW_HTTP_PAY: "1" }).message).toContain("ALLOW_HTTP_PAY: not allowed in production");
    });

    it("refuses plain http where tokens travel", () => {
      expect(envError({ ...PROD_OK, DASHBOARD_ORIGINS: "http://app.pera.example" }).message).toContain("DASHBOARD_ORIGINS: must be https in production");
      expect(envError({ ...PROD_OK, PUBLIC_API_URL: "http://api.pera.example" }).message).toContain("PUBLIC_API_URL: must be https in production");
      expect(envError({ ...PROD_OK, DASHBOARD_URL: "http://app.pera.example" }).message).toContain("DASHBOARD_URL: must be https in production");
      // The defaults are local URLs, so production has to set both.
      const defaults = envError({ NODE_ENV: "production" }).message;
      expect(defaults).toContain("PUBLIC_API_URL: must be https in production");
      expect(defaults).toContain("DASHBOARD_ORIGINS: must be https in production");
    });

    it("refuses an http demo resource, which pay could never fetch there", () => {
      expect(envError({ ...PROD_OK, DEMO_RESOURCE_URL: "http://demo.pera.example/weather" }).message).toContain("DEMO_RESOURCE_URL: must be https in production");
    });
  });

  it("lists every field problem at once, then the cross-field rules once the fields parse", () => {
    const fields = envError({ PORT: "0", DASHBOARD_ORIGINS: "ftp://x", LOG_LEVEL: "loud", DATABASE_URL: "mysql://db" });
    expect(fields.issues).toHaveLength(4);
    const cross = envError({ ALLOW_HTTP_PAY: "1", SOROSWAP_API_KEY: "sk_x" });
    expect(cross.issues).toHaveLength(3);
  });
});
