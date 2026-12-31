import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { HORIZON_URL, STELLAR_NETWORK, USDC, isPeraError } from "@pera/core";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from "@x402/core/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OFFER_MAX_TIMEOUT_SECONDS, SERVICE_NAME, WEATHER_ROUTE, createApp, weatherOffer, type ResourceServerDeps } from "./app";
import { parseResourceServerEnv, type ResourceServerConfig } from "./env";
import { main } from "./index";
import type { Weather } from "./weather";

/** StrKeys of 32 bytes of 0x09 and 0x07: valid account ids that nobody holds a key for. */
const MERCHANT = "GAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSH7S";
const PAYER = "GADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOZPI";
const SETTLEMENT_TX = "b".repeat(64);
const SUPPORTED: SupportedResponse = {
  kinds: [{ x402Version: 2, scheme: "exact", network: STELLAR_NETWORK, extra: { areFeesSponsored: true } }],
  extensions: [],
  signers: {},
};
const WEATHER: Weather = { temperatureC: 9.4, windKmh: 14.2, weatherCode: 61, description: "rain", observedAt: "2026-12-14T21:45" };
const NOW = Date.parse("2026-12-14T21:50:00.000Z");
const DESCRIPTION = "Live Istanbul weather (Open-Meteo), paid in testnet USDC on Stellar";

/** Stands in for x402.org: says what it supports, records what it is asked to verify and settle. */
class FakeFacilitator implements FacilitatorClient {
  supported: SupportedResponse = SUPPORTED;
  verifyResponse: VerifyResponse = { isValid: true, payer: PAYER };
  settleResponse: SettleResponse = { success: true, transaction: SETTLEMENT_TX, network: STELLAR_NETWORK, payer: PAYER };
  readonly verified: Array<{ payload: PaymentPayload; requirements: PaymentRequirements }> = [];
  readonly settled: Array<{ payload: PaymentPayload; requirements: PaymentRequirements }> = [];

  async getSupported(): Promise<SupportedResponse> {
    return this.supported;
  }
  async verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse> {
    this.verified.push({ payload, requirements });
    return this.verifyResponse;
  }
  async settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse> {
    this.settled.push({ payload, requirements });
    return this.settleResponse;
  }
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});

const config = (env: Record<string, string> = {}): ResourceServerConfig => parseResourceServerEnv({ MERCHANT_STELLAR_ADDRESS: MERCHANT, ...env });

/** The weather source, counting its calls. */
function weatherSource(answer: () => Promise<Weather> = async () => WEATHER): { weather: () => Promise<Weather>; calls: () => number } {
  let calls = 0;
  return {
    weather: () => {
      calls += 1;
      return answer();
    },
    calls: () => calls,
  };
}

/** The app on 127.0.0.1, port 0; resolves to its base URL. */
async function listen(cfg: ResourceServerConfig, deps: ResourceServerDeps): Promise<string> {
  const app = createApp(cfg, deps);
  const server = await new Promise<Server>((resolve, reject) => {
    const s = app.listen(0, "127.0.0.1", (err?: Error) => (err ? reject(err) : resolve(s)));
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function paymentRequired(res: Response): PaymentRequired {
  const header = res.headers.get("payment-required");
  if (header === null) throw new Error(`no PAYMENT-REQUIRED header on HTTP ${res.status}`);
  return decodePaymentRequiredHeader(header);
}

/** What a client sends back: the offer it accepted and its (here opaque) signed payload. */
function paymentHeader(accepted: PaymentRequirements, resource?: PaymentRequired["resource"]): string {
  return encodePaymentSignatureHeader({ x402Version: 2, resource, accepted, payload: { transaction: "AAAAAgAAAAA=" } });
}

/** Reads the 402, then pays the offer in it. */
async function paidRequest(base: string, change: Partial<PaymentRequirements> = {}): Promise<{ res: Response; accepted: PaymentRequirements }> {
  const required = paymentRequired(await fetch(`${base}${WEATHER_ROUTE}`));
  const accepted = { ...required.accepts[0]!, ...change };
  const res = await fetch(`${base}${WEATHER_ROUTE}`, { headers: { "PAYMENT-SIGNATURE": paymentHeader(accepted, required.resource) } });
  return { res, accepted };
}

/** A loopback x402 facilitator over HTTP under /facilitator, for the default HTTPFacilitatorClient path. */
async function startHttpFacilitator(): Promise<{ url: string; requests: Array<{ method: string; path: string; body: unknown }> }> {
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method ?? "", path: req.url ?? "", body: text ? JSON.parse(text) : null });
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/facilitator/supported") return void res.end(JSON.stringify(SUPPORTED));
      if (req.method === "POST" && req.url === "/facilitator/verify") return void res.end(JSON.stringify({ isValid: true, payer: PAYER }));
      if (req.method === "POST" && req.url === "/facilitator/settle") {
        return void res.end(JSON.stringify({ success: true, transaction: SETTLEMENT_TX, network: STELLAR_NETWORK, payer: PAYER }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/facilitator/`, requests };
}

describe("the weather offer", () => {
  it("is exact on stellar:testnet in Circle's USDC SAC, paid to the merchant, with pera's longest window", () => {
    expect(weatherOffer({ merchant: MERCHANT, priceStroops: "10000" })).toEqual({
      scheme: "exact",
      network: "stellar:testnet",
      payTo: MERCHANT,
      price: { amount: "10000", asset: USDC.sac },
      maxTimeoutSeconds: 300,
    });
    expect(OFFER_MAX_TIMEOUT_SECONDS).toBe(300);
  });
});

describe("the resource server", () => {
  it("answers /health without payment", async () => {
    const facilitator = new FakeFacilitator();
    const base = await listen(config({ WEATHER_PRICE_USDC: "0.01" }), { facilitator });
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-powered-by")).toBeNull();
    expect(await res.json()).toEqual({
      ok: true,
      service: SERVICE_NAME,
      network: "stellar:testnet",
      payTo: MERCHANT,
      asset: USDC.sac,
      priceUsdc: "0.01",
      maxTimeoutSeconds: 300,
      facilitator: "https://www.x402.org/facilitator",
      routes: ["GET /api/stellar/weather"],
    });
    expect(facilitator.verified).toHaveLength(0);
  });

  it("answers an unpaid request with 402 and one offer pera can pay; the weather is not fetched", async () => {
    const facilitator = new FakeFacilitator();
    const source = weatherSource();
    const base = await listen(config(), { facilitator, weather: source.weather });
    const res = await fetch(`${base}${WEATHER_ROUTE}?units=metric`);
    expect(res.status).toBe(402);
    expect(paymentRequired(res)).toEqual({
      x402Version: 2,
      error: "Payment required",
      resource: { url: `${base}${WEATHER_ROUTE}?units=metric`, description: DESCRIPTION, mimeType: "application/json" },
      accepts: [
        {
          scheme: "exact",
          network: "stellar:testnet",
          amount: "10000",
          asset: USDC.sac,
          payTo: MERCHANT,
          maxTimeoutSeconds: 300,
          extra: { areFeesSponsored: true },
        },
      ],
    });
    expect(source.calls()).toBe(0);
    expect(facilitator.verified).toHaveLength(0);
  });

  it("asks for WEATHER_PRICE_USDC in stroops", async () => {
    const base = await listen(config({ WEATHER_PRICE_USDC: "0.01" }), { facilitator: new FakeFacilitator() });
    expect(paymentRequired(await fetch(`${base}${WEATHER_ROUTE}`)).accepts.map((a) => a.amount)).toEqual(["100000"]);
  });

  it("names itself by https when the proxy in front ended TLS", async () => {
    const base = await listen(config(), { facilitator: new FakeFacilitator() });
    const res = await fetch(`${base}${WEATHER_ROUTE}`, { headers: { "X-Forwarded-Proto": "https" } });
    expect(paymentRequired(res).resource?.url).toBe(`${base.replace("http:", "https:")}${WEATHER_ROUTE}`);
  });

  it("paywalls GET only and nothing else", async () => {
    const facilitator = new FakeFacilitator();
    const base = await listen(config(), { facilitator });
    expect((await fetch(`${base}${WEATHER_ROUTE}`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${base}/api/stellar/other`)).status).toBe(404);
    expect((await fetch(`${base}/api/base/weather`)).status).toBe(404);
    expect(facilitator.verified).toHaveLength(0);
  });

  it("serves the weather for a verified payment, then settles it", async () => {
    const facilitator = new FakeFacilitator();
    const source = weatherSource();
    const base = await listen(config(), { facilitator, weather: source.weather, now: () => NOW });
    const { res, accepted } = await paidRequest(base);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ city: "Istanbul", ...WEATHER, paidWith: "stellar:testnet", servedAt: "2026-12-14T21:50:00.000Z" });
    const settlement = res.headers.get("payment-response");
    expect(settlement && decodePaymentResponseHeader(settlement)).toMatchObject({ success: true, transaction: SETTLEMENT_TX, network: "stellar:testnet", payer: PAYER });
    expect(res.headers.get("cache-control")).toContain("private");
    expect(source.calls()).toBe(1);
    expect(facilitator.verified.map((v) => v.requirements)).toEqual([accepted]);
    expect(facilitator.settled.map((s) => s.requirements)).toEqual([accepted]);
  });

  it("charges nothing when the weather upstream fails: 502, no settlement", async () => {
    const facilitator = new FakeFacilitator();
    const source = weatherSource(async () => {
      throw new Error("Open-Meteo answered HTTP 503.");
    });
    const base = await listen(config(), { facilitator, weather: source.weather });
    const { res } = await paidRequest(base);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "weather upstream failed" });
    expect(source.calls()).toBe(1);
    expect(facilitator.verified).toHaveLength(1);
    expect(facilitator.settled).toHaveLength(0);
  });

  it("refuses a payment the facilitator does not verify: 402 again, nothing served or settled", async () => {
    const facilitator = new FakeFacilitator();
    facilitator.verifyResponse = { isValid: false, invalidReason: "invalid_exact_stellar_payload_wrong_amount", payer: PAYER };
    const source = weatherSource();
    const base = await listen(config(), { facilitator, weather: source.weather });
    const { res } = await paidRequest(base);
    expect(res.status).toBe(402);
    expect(paymentRequired(res).error).toBe("invalid_exact_stellar_payload_wrong_amount");
    expect(source.calls()).toBe(0);
    expect(facilitator.settled).toHaveLength(0);
  });

  it("refuses a payment for another offer without asking the facilitator", async () => {
    const facilitator = new FakeFacilitator();
    const source = weatherSource();
    const base = await listen(config(), { facilitator, weather: source.weather });
    for (const change of [{ amount: "1" }, { payTo: PAYER }, { network: "stellar:pubnet" as const }, { maxTimeoutSeconds: 86_400 }]) {
      const { res } = await paidRequest(base, change);
      expect(res.status).toBe(402);
      expect(paymentRequired(res).error).toBe("No matching payment requirements");
    }
    expect(facilitator.verified).toHaveLength(0);
    expect(source.calls()).toBe(0);
  });

  it("does not hand out the weather when the settlement fails", async () => {
    const facilitator = new FakeFacilitator();
    facilitator.settleResponse = { success: false, errorReason: "transaction_failed", transaction: "", network: STELLAR_NETWORK, payer: PAYER };
    const base = await listen(config(), { facilitator, weather: weatherSource().weather });
    const { res } = await paidRequest(base);
    expect(res.status).toBe(402);
    expect(await res.text()).not.toContain("Istanbul");
    expect(facilitator.settled).toHaveLength(1);
  });

  it("keeps /health up and serves nothing paid while the facilitator cannot be reached", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const source = weatherSource();
      // A port nothing listens on: bind one, then free it.
      const closed = await startHttpFacilitator();
      const s = servers.pop()!;
      await new Promise<void>((resolve) => s.close(() => resolve()));
      const base = await listen(config({ X402_FACILITATOR_URL: closed.url }), { weather: source.weather });
      expect((await fetch(`${base}/health`)).status).toBe(200);
      const res = await fetch(`${base}${WEATHER_ROUTE}`);
      expect(res.status).toBe(500);
      expect(res.headers.get("payment-required")).toBeNull();
      expect(source.calls()).toBe(0);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("stops the process when the facilitator cannot take exact payments on stellar:testnet", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const facilitator = new FakeFacilitator();
      facilitator.supported = { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:84532" }], extensions: [], signers: {} };
      createApp(config(), { facilitator });
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });
});

describe("the resource server over HTTP to its facilitator (X402_FACILITATOR_URL)", () => {
  it("offers, verifies and settles through the configured facilitator", async () => {
    const facilitator = await startHttpFacilitator();
    const base = await listen(config({ X402_FACILITATOR_URL: facilitator.url }), { weather: weatherSource().weather });
    const { res, accepted } = await paidRequest(base);
    expect(accepted).toMatchObject({ scheme: "exact", network: "stellar:testnet", asset: USDC.sac, amount: "10000", payTo: MERCHANT, maxTimeoutSeconds: 300, extra: { areFeesSponsored: true } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ city: "Istanbul", paidWith: "stellar:testnet" });
    expect(facilitator.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /facilitator/supported", "POST /facilitator/verify", "POST /facilitator/settle"]);
    expect(facilitator.requests[1]?.body).toMatchObject({ x402Version: 2, paymentRequirements: accepted, paymentPayload: { accepted } });
  });
});

describe("main", () => {
  it("starts from the environment, listens and checks the merchant's trustline", async () => {
    const facilitator = await startHttpFacilitator();
    const horizon: string[] = [];
    const running = await main({
      env: { MERCHANT_STELLAR_ADDRESS: MERCHANT, X402_FACILITATOR_URL: facilitator.url, HOST: "127.0.0.1", WEATHER_PRICE_USDC: "0.002" },
      port: 0,
      deps: { weather: weatherSource().weather },
      fetch: (async (input: string | URL | Request) => {
        horizon.push(String(input));
        return Response.json({ id: MERCHANT, balances: [{ asset_type: "native", balance: "10" }] });
      }) as typeof fetch,
    });
    servers.push(running.server);
    expect(running.config).toMatchObject({ merchant: MERCHANT, priceStroops: "20000", host: "127.0.0.1" });
    expect(running.port).toBeGreaterThan(0);
    expect(await running.trustline).toBe("missing");
    expect(horizon).toEqual([`${HORIZON_URL}/accounts/${MERCHANT}`]);
    const res = await fetch(`http://127.0.0.1:${running.port}${WEATHER_ROUTE}`);
    expect(res.status).toBe(402);
    expect(paymentRequired(res).accepts).toEqual([expect.objectContaining({ amount: "20000", payTo: MERCHANT, asset: USDC.sac })]);
  });

  it("refuses to start on an invalid environment, before listening", async () => {
    try {
      await main({ env: { MERCHANT_STELLAR_ADDRESS: MERCHANT, WEATHER_PRICE_USDC: "free" }, port: 0 });
      throw new Error("expected main to fail");
    } catch (e) {
      expect(isPeraError(e) && e.code).toBe("invalid_env");
    }
  });
});
