import { HORIZON_URL, USDC } from "@pera/core";
import { describe, expect, it } from "vitest";
import { checkMerchantTrustline } from "./merchant";

const MERCHANT = "GAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSH7S";
const OTHER_ISSUER = "GADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOZPI";

function horizon(answer: () => Response | Promise<Response>): { fetch: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fn = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return answer();
  }) as typeof fetch;
  return { fetch: fn, urls };
}

const account = (balances: unknown) => () => Response.json({ id: MERCHANT, balances });

describe("checkMerchantTrustline", () => {
  it("is ok when the merchant holds Circle's testnet USDC trustline", async () => {
    const h = horizon(account([{ asset_type: "native", balance: "100" }, { asset_type: "credit_alphanum4", asset_code: USDC.code, asset_issuer: USDC.issuer, balance: "0" }]));
    expect(await checkMerchantTrustline(MERCHANT, { fetch: h.fetch })).toBe("ok");
    expect(h.urls).toEqual([`${HORIZON_URL}/accounts/${MERCHANT}`]);
  });

  it("is missing when the merchant only holds other assets (same code, other issuer included)", async () => {
    const h = horizon(account([{ asset_type: "native", balance: "100" }, { asset_type: "credit_alphanum4", asset_code: USDC.code, asset_issuer: OTHER_ISSUER, balance: "5" }]));
    expect(await checkMerchantTrustline(MERCHANT, { fetch: h.fetch })).toBe("missing");
  });

  it("is no_account when Horizon does not know the account", async () => {
    expect(await checkMerchantTrustline(MERCHANT, { fetch: horizon(() => new Response("{}", { status: 404 })).fetch })).toBe("no_account");
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["Horizon fails", () => new Response("oops", { status: 500 })],
    ["the network fails", () => Promise.reject(new TypeError("fetch failed"))],
    ["the body is not JSON", () => new Response("<html>", { status: 200 })],
    ["the account has no balances list", () => Response.json({ id: MERCHANT })],
  ])("is unknown when %s", async (_name, answer) => {
    expect(await checkMerchantTrustline(MERCHANT, { fetch: horizon(answer).fetch })).toBe("unknown");
  });

  it("asks the given Horizon, without a doubled slash", async () => {
    const h = horizon(account([]));
    expect(await checkMerchantTrustline(MERCHANT, { fetch: h.fetch, horizonUrl: "http://127.0.0.1:8000/" })).toBe("missing");
    expect(h.urls).toEqual([`http://127.0.0.1:8000/accounts/${MERCHANT}`]);
  });
});
