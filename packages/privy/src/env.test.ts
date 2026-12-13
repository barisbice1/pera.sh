import { generateP256KeyPair } from "@privy-io/node";
import { beforeAll, describe, expect, it } from "vitest";
import { createPrivyGatewayFromEnv, isPrivyConfigured } from "./env";

let env: Record<string, string>;

beforeAll(async () => {
  env = {
    PRIVY_APP_ID: "app-env",
    PRIVY_APP_SECRET: "secret-env",
    PRIVY_AUTHORIZATION_KEY: `wallet-auth:${(await generateP256KeyPair()).privateKey}`,
    PRIVY_SIGNER_ID: "kq-env",
  };
});

describe("isPrivyConfigured", () => {
  it("needs all four variables, non-blank", () => {
    expect(isPrivyConfigured(env)).toBe(true);
    expect(isPrivyConfigured({ ...env, PRIVY_SIGNER_ID: "  " })).toBe(false);
    const { PRIVY_AUTHORIZATION_KEY: _drop, ...withoutKey } = env;
    expect(isPrivyConfigured(withoutKey)).toBe(false);
    expect(isPrivyConfigured({})).toBe(false);
  });
});

describe("createPrivyGatewayFromEnv", () => {
  it("builds a gateway with the configured signer id", () => {
    const gateway = createPrivyGatewayFromEnv({ ...env, PRIVY_JWT_VERIFICATION_KEY: "" });
    expect(gateway.signerId).toBe("kq-env");
    expect(gateway.rawSignCount).toBe(0);
  });

  it("lists missing variables by name without echoing any value", () => {
    let err: unknown;
    try {
      createPrivyGatewayFromEnv({ PRIVY_APP_ID: "app-env", PRIVY_APP_SECRET: "secret-env" });
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ code: "invalid_env" });
    const text = `${String(err)} ${JSON.stringify((err as { details?: unknown }).details)}`;
    expect(text).toContain("PRIVY_AUTHORIZATION_KEY");
    expect(text).toContain("PRIVY_SIGNER_ID");
    expect(text).not.toContain("secret-env");
  });

  it("refuses a malformed authorization key at start-up", () => {
    expect(() => createPrivyGatewayFromEnv({ ...env, PRIVY_AUTHORIZATION_KEY: "wallet-auth:bm90LWEta2V5" })).toThrow(
      expect.objectContaining({ code: "invalid_env", details: expect.objectContaining({ variable: "PRIVY_AUTHORIZATION_KEY" }) }),
    );
  });
});
