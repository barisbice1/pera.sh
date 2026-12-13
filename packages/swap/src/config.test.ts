import { describe, expect, it } from "vitest";
import { soroswapConfigFromEnv } from "./config";

const ENV = {
  SOROSWAP_API_KEY: "sk_test_secretvalue123",
  SOROSWAP_ROUTER_ID: "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD",
  SOROSWAP_AGGREGATOR_ID: "CAFVGNF7WOVWGNGHHKDH2V7BR7FNPTHI46DNYVN4MGLZB4CS7QTRMXZ2",
};

describe("soroswapConfigFromEnv", () => {
  it("reads the key and the deploy-time contract ids", () => {
    expect(soroswapConfigFromEnv(ENV)).toEqual({ apiKey: ENV.SOROSWAP_API_KEY, routerId: ENV.SOROSWAP_ROUTER_ID, aggregatorId: ENV.SOROSWAP_AGGREGATOR_ID });
  });

  it("names bad variables without echoing their values", () => {
    const leaked = "pk_live_should_not_be_echoed";
    let error: unknown;
    try {
      soroswapConfigFromEnv({ ...ENV, SOROSWAP_API_KEY: leaked, SOROSWAP_ROUTER_ID: undefined });
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({ code: "invalid_env" });
    const text = `${(error as Error).message} ${JSON.stringify((error as { details?: unknown }).details)}`;
    expect(text).toContain("SOROSWAP_API_KEY");
    expect(text).toContain("SOROSWAP_ROUTER_ID");
    expect(text).not.toContain(leaked);
  });

  it("rejects an account id where a contract id belongs", () => {
    expect(() => soroswapConfigFromEnv({ ...ENV, SOROSWAP_AGGREGATOR_ID: "GACHLUUSPMKU37GC6O5SW6K7NFG3MGQWSZMQZDPPDF7HTTGFSUHVLL2C" })).toThrow(
      expect.objectContaining({ code: "invalid_env" }),
    );
  });
});
