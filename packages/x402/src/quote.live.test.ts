import { USDC, isPeraError } from "@pera/core";
import { afterAll, describe, expect, it } from "vitest";
import { createGuardedFetch } from "./guardedFetch";
import { quoteX402 } from "./quote";

// Real DNS, TLS and the connect-time address check; only 402s are read, nothing is signed or paid.
const fetch = createGuardedFetch({ timeoutMs: 15_000, maxBodyBytes: 64 * 1024 });
afterAll(() => fetch.close());

describe("live: public x402 demo resources (Stellar testnet)", () => {
  it.each([
    ["https://stellar.org/x402-demo/api/protected/testnet", "100000"],
    ["https://demo.rail402.dev/weather?city=Ankara", "10000"],
  ])("reads the 402 of %s and finds a payable offer", async (url, amount) => {
    const q = await quoteX402({ url, fetch, timeoutMs: 15_000 });
    expect(q.paywalled).toBe(true);
    if (!q.paywalled || q.offer === null) throw new Error(`no payable offer: ${JSON.stringify(q)}`);
    expect(q.offer).toMatchObject({ scheme: "exact", network: "stellar:testnet", asset: USDC.sac, amount });
    expect(q.offer.maxTimeoutSeconds).toBeLessThanOrEqual(300);
  });
});

describe("live: SSRF through public DNS names", () => {
  it.each([["127.0.0.1.nip.io"], ["169.254.169.254.nip.io"], ["10.0.0.1.nip.io"]])("refuses %s when connecting", async (host) => {
    const e = await quoteX402({ url: `https://${host}/latest/meta-data/`, fetch }).catch((err: unknown) => err);
    expect(isPeraError(e) && e.code).toBe("pay_url_blocked");
    expect(isPeraError(e) && e.details).toMatchObject({ stage: "connect" });
  });
});
