import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_API_URL, readConfig } from "./config.js";

const TOKEN = "pat_config_test";

describe("readConfig", () => {
  it("requires PERA_TOKEN and accepts only a pat_ agent token", () => {
    expect(() => readConfig({})).toThrow(ConfigError);
    expect(() => readConfig({ PERA_TOKEN: "   " })).toThrow(/PERA_TOKEN is required/);
    expect(() => readConfig({ PERA_TOKEN: "eyJhbGciOi.privy.jwt" })).toThrow(/pat_/);
    expect(() => readConfig({ PERA_TOKEN: "pat_ has spaces" })).toThrow(/pat_/);
  });

  it("never echoes the token in an error", () => {
    const secret = "pat_secret_value_123";
    try {
      readConfig({ PERA_TOKEN: secret, PERA_API_URL: "ftp://example.com" });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain(secret);
    }
  });

  it("defaults to the public demo API and appends /mcp", () => {
    const config = readConfig({ PERA_TOKEN: ` ${TOKEN} ` });
    expect(config.token).toBe(TOKEN);
    expect(config.endpoint.href).toBe(`${DEFAULT_API_URL}/mcp`);
    expect(readConfig({ PERA_TOKEN: TOKEN, PERA_API_URL: "" }).endpoint.href).toBe(`${DEFAULT_API_URL}/mcp`);
  });

  it("takes PERA_API_URL with or without a trailing slash, a path, or /mcp already on it", () => {
    expect(readConfig({ PERA_TOKEN: TOKEN, PERA_API_URL: "https://pera.example/" }).endpoint.href).toBe("https://pera.example/mcp");
    expect(readConfig({ PERA_TOKEN: TOKEN, PERA_API_URL: "https://pera.example/api//" }).endpoint.href).toBe("https://pera.example/api/mcp");
    expect(readConfig({ PERA_TOKEN: TOKEN, PERA_API_URL: "https://pera.example/mcp" }).endpoint.href).toBe("https://pera.example/mcp");
    expect(readConfig({ PERA_TOKEN: TOKEN, PERA_API_URL: "https://pera.example:8443" }).endpoint.href).toBe("https://pera.example:8443/mcp");
  });

  it("allows plain http only for a loopback API", () => {
    expect(readConfig({ PERA_TOKEN: TOKEN, PERA_API_URL: "http://localhost:3000" }).endpoint.href).toBe("http://localhost:3000/mcp");
    expect(readConfig({ PERA_TOKEN: TOKEN, PERA_API_URL: "http://127.0.0.1:3000" }).endpoint.href).toBe("http://127.0.0.1:3000/mcp");
    expect(readConfig({ PERA_TOKEN: TOKEN, PERA_API_URL: "http://[::1]:3000" }).endpoint.href).toBe("http://[::1]:3000/mcp");
    expect(() => readConfig({ PERA_TOKEN: TOKEN, PERA_API_URL: "http://pera.example" })).toThrow(/https/);
    expect(() => readConfig({ PERA_TOKEN: TOKEN, PERA_API_URL: "ftp://pera.example" })).toThrow(/https/);
  });

  it("refuses a URL that is not absolute or carries credentials, a query or a fragment", () => {
    expect(() => readConfig({ PERA_TOKEN: TOKEN, PERA_API_URL: "api.pera.sh" })).toThrow(/absolute URL/);
    expect(() => readConfig({ PERA_TOKEN: TOKEN, PERA_API_URL: "https://user:pass@pera.example" })).toThrow(/credentials/);
    expect(() => readConfig({ PERA_TOKEN: TOKEN, PERA_API_URL: "https://pera.example/?token=pat_x" })).toThrow(/query/);
    expect(() => readConfig({ PERA_TOKEN: TOKEN, PERA_API_URL: "https://pera.example/#x" })).toThrow(/fragment/);
  });
});
