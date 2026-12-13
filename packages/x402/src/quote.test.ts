import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { USDC, XLM_SAC, isPeraError } from "@pera/core";
import { afterEach, describe, expect, it } from "vitest";
import { FAKE_PAY_TO, startFakeX402, type FakeX402Config, type FakeX402Server } from "../testing";
import { checkPayUrl, createGuardedFetch, type GuardedFetch, type GuardedFetchOptions, type Resolver } from "./guardedFetch";
import { PaywallError, quoteX402 } from "./quote";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function fake(overrides: Partial<FakeX402Config> = {}): Promise<FakeX402Server> {
  const f = await startFakeX402(overrides);
  cleanup.push(() => f.close());
  return f;
}

function guarded(opts: Partial<GuardedFetchOptions> = {}): GuardedFetch {
  const f = createGuardedFetch({ timeoutMs: 5000, maxBodyBytes: 64 * 1024, ...opts });
  cleanup.push(() => f.close());
  return f;
}

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ host: string; hits: number }> {
  const state = { host: "", hits: 0 };
  const server = createServer((req, res) => {
    state.hits += 1;
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  state.host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanup.push(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return state;
}

/** Answers every name with fixed addresses and records the names asked. */
function resolverOf(...addresses: string[]): Resolver & { calls: string[] } {
  const calls: string[] = [];
  const r = async (host: string) => {
    calls.push(host);
    return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
  return Object.assign(r, { calls });
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

describe("quoteX402", () => {
  it("reads the 402 once and returns the offer for the card, nothing signed", async () => {
    const f = await fake({ extraAccepts: [{ scheme: "exact", network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", amount: "10000", payTo: "0xdef", maxTimeoutSeconds: 60, extra: {} }] });
    const q = await quoteX402({ url: f.resourceUrl, fetch: guarded({ allowHttpHost: f.host }) });
    const offer = { scheme: "exact", network: "stellar:testnet", asset: USDC.sac, amount: "100000", payTo: FAKE_PAY_TO, maxTimeoutSeconds: 60 };
    expect(q).toMatchObject({ paywalled: true, offer, amountUsdc: "0.01", offers: [offer] });
    expect(q.paywalled && q.offer !== null && q.resource).toEqual({ url: `${f.base}/weather`, description: "Weather in Ankara", mimeType: "application/json" });
    expect(f.stats).toMatchObject({ unpaid: 1, paid: 0 });
  });

  it.each<[string, Partial<FakeX402Config>, string]>([
    ["a one-day authorization window", { maxTimeoutSeconds: 86400 }, "maxTimeoutSeconds"],
    ["another asset", { asset: XLM_SAC }, "asset"],
    ["fees the facilitator does not sponsor", { areFeesSponsored: false }, "sponsor"],
  ])("explains why it cannot pay %s", async (_name, overrides, word) => {
    const f = await fake(overrides);
    const q = await quoteX402({ url: f.resourceUrl, fetch: guarded({ allowHttpHost: f.host }) });
    expect(q).toMatchObject({ paywalled: true, offer: null, reason: "unsupported_offer" });
    expect(q.paywalled && q.offer === null && q.detail).toContain(word);
  });

  it("reports a 402 without PAYMENT-REQUIRED", async () => {
    const f = await fake({ omitHeader: true });
    const q = await quoteX402({ url: f.resourceUrl, fetch: guarded({ allowHttpHost: f.host }) });
    expect(q).toMatchObject({ paywalled: true, offer: null, reason: "no_payment_required_header", paymentRequired: null });
  });

  it("returns a free URL's content as untrusted data", async () => {
    const f = await fake({ free: true });
    const q = await quoteX402({ url: f.resourceUrl, fetch: guarded({ allowHttpHost: f.host }) });
    expect(q).toMatchObject({ paywalled: false, status: 200, contentType: "application/json", truncated: false });
    expect(!q.paywalled && q.body).toMatchObject({ untrusted: true, encoding: "utf8", data: '{"free":true}' });
  });

  it("throws PaywallError for an error status, with the body as untrusted data", async () => {
    const s = await serve((_req, res) => {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("down for maintenance");
    });
    const e = await rejection(quoteX402({ url: `http://${s.host}/x`, fetch: guarded({ allowHttpHost: s.host }) }));
    expect(e).toBeInstanceOf(PaywallError);
    expect(e).toMatchObject({ code: "pay_http_error", status: 503, body: { untrusted: true, data: "down for maintenance" } });
  });

  it("gives up after its deadline", async () => {
    const s = await serve((_req, res) => {
      setTimeout(() => res.end("late"), 1000);
    });
    const e = await rejection(quoteX402({ url: `http://${s.host}/x`, fetch: guarded({ allowHttpHost: s.host }), timeoutMs: 100 }));
    expect(isPeraError(e) && e.code).toBe("pay_timeout");
  });

  it("needs the guarded fetch", async () => {
    const e = await rejection(quoteX402({ url: "https://pay.example/x", fetch: globalThis.fetch as never }));
    expect(isPeraError(e) && e.code).toBe("invalid_config");
  });
});

describe("quoteX402 over the guarded fetch (SSRF)", () => {
  it.each([["10.0.0.7"], ["192.168.1.20"], ["169.254.169.254"], ["fd00::7"], ["fe80::1"], ["::ffff:127.0.0.1"], ["64:ff9b::a9fe:a9fe"]])(
    "never contacts a host that resolves to %s",
    async (address) => {
      const lookup = resolverOf(address);
      const e = await rejection(quoteX402({ url: "https://pay.example/weather", fetch: guarded({ lookup }) }));
      expect(isPeraError(e) && e.code).toBe("pay_url_blocked");
      expect(isPeraError(e) && e.details).toMatchObject({ stage: "connect", address });
      expect(lookup.calls).toEqual(["pay.example"]);
    },
  );

  it("opens loopback only for the allowed local host, and only through public-or-loopback answers", async () => {
    const f = await fake();
    const port = f.host.split(":")[1];
    const host = `demo.test:${port}`;
    const ok = await quoteX402({ url: `http://${host}/weather`, fetch: guarded({ allowHttpHost: host, lookup: resolverOf("127.0.0.1") }) });
    expect(ok.paywalled && ok.offer !== null).toBe(true);

    const metadata = await rejection(quoteX402({ url: `http://${host}/weather`, fetch: guarded({ allowHttpHost: host, lookup: resolverOf("169.254.169.254") }) }));
    expect(isPeraError(metadata) && metadata.details).toMatchObject({ stage: "connect" });
    const otherPort = await rejection(quoteX402({ url: `http://127.0.0.1:${port}/weather`, fetch: guarded({ allowHttpHost: host, lookup: resolverOf("127.0.0.1") }) }));
    expect(isPeraError(otherPort) && otherPort.details).toMatchObject({ stage: "url" });
    expect(f.stats.unpaid).toBe(1);
  });

  it("request phase: checkPayUrl refuses without resolving or sending anything", async () => {
    const lookup = resolverOf("93.184.216.34");
    for (const url of ["http://pay.example/x", "https://pay.example:8443/x", "https://127.0.0.1/x", "https://[::1]/x", "https://localhost/x"]) {
      expect(() => checkPayUrl(url)).toThrow();
    }
    expect(checkPayUrl("https://pay.example/x").host).toBe("pay.example");
    expect(lookup.calls).toHaveLength(0);
  });
});
