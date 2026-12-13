import { PeraError } from "@pera/core/errors";
import { describe, expect, it } from "vitest";
import { feesResponse, plainBurn } from "../fixtures/load";
import {
  createIrisClient,
  createRateLimiter,
  irisMessagesUrl,
  isAttested,
  minimumFeeBps,
  normaliseTxHash,
  waitForAttestation,
  type IrisClient,
  type IrisMessage,
  type RateLimiter,
} from "./iris";

const IRIS = "https://iris-api-sandbox.circle.com";
const BURN = "af92872ddea9825007807b3efe0fd8d222b633b5a629d81a62f6fab49bf20b5a";
const noLimit: RateLimiter = { acquire: async () => {}, blockFor: () => {} };

type Route = (init?: RequestInit) => Response | Promise<Response>;

function fakeFetch(routes: Record<string, Route>) {
  const calls: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const route = routes[url];
    return route ? route(init) : new Response(JSON.stringify({ code: 404, message: "Not found." }), { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("fees", () => {
  it("reads the burn fee schedule for 27 → 6", async () => {
    const { fetch, calls } = fakeFetch({ [`${IRIS}/v2/burn/USDC/fees/27/6`]: () => json(feesResponse().response) });
    const fees = await createIrisClient({ fetch, limiter: noLimit }).fees(27, 6);
    expect(calls).toEqual([`${IRIS}/v2/burn/USDC/fees/27/6`]);
    expect(fees).toEqual([
      { finalityThreshold: 1000, minimumFee: 0 },
      { finalityThreshold: 2000, minimumFee: 0 },
    ]);
    expect(minimumFeeBps(fees)).toBe(0);
  });

  it("tolerates forwarder fields and fractional bps", async () => {
    const body = [
      { finalityThreshold: 1000, minimumFee: 1, forwardFee: { low: 90, medium: 110, high: 160 } },
      { finalityThreshold: 2000, minimumFee: 1.3, forwardFee: { low: 90, medium: 110, high: 160 } },
    ];
    const { fetch } = fakeFetch({ [`${IRIS}/v2/burn/USDC/fees/27/6`]: () => json(body) });
    const fees = await createIrisClient({ fetch, limiter: noLimit }).fees(27, 6);
    expect(minimumFeeBps(fees)).toBe(1.3);
    expect(minimumFeeBps(fees, 1000)).toBe(1);
    expect(() => minimumFeeBps(fees, 500)).toThrow(expect.objectContaining({ code: "iris_fee_missing" }));
  });

  it("fails loudly instead of assuming a zero fee", async () => {
    const { fetch } = fakeFetch({
      [`${IRIS}/v2/burn/USDC/fees/27/6`]: () => json({ unexpected: true }),
      [`${IRIS}/v2/burn/USDC/fees/27/5`]: () => new Response("<html>", { status: 200 }),
      [`${IRIS}/v2/burn/USDC/fees/27/1`]: () => json({ code: 500 }, 500),
    });
    const iris = createIrisClient({ fetch, limiter: noLimit });
    await expect(iris.fees(27, 6)).rejects.toMatchObject({ code: "iris_bad_response" });
    await expect(iris.fees(27, 5)).rejects.toMatchObject({ code: "iris_bad_response" });
    await expect(iris.fees(27, 1)).rejects.toMatchObject({ code: "iris_http_error", details: { status: 500 } });
    await expect(iris.fees(27, 0)).rejects.toMatchObject({ code: "iris_http_error", details: { status: 404 } });
    await expect(iris.fees(-1, 6)).rejects.toMatchObject({ code: "invalid_domain" });
  });
});

describe("messages", () => {
  const url = `${IRIS}/v2/messages/27?transactionHash=${BURN}`;

  it("queries by the hash without 0x and normalises the recorded response", async () => {
    const { fetch, calls } = fakeFetch({ [url]: () => json(plainBurn().response) });
    const [m, ...rest] = await createIrisClient({ fetch, limiter: noLimit }).messages(27, `0x${BURN.toUpperCase()}`);
    expect(calls).toEqual([url]);
    expect(rest).toEqual([]);
    const recorded = plainBurn().response.messages[0]!;
    expect(m).toEqual({
      status: "complete",
      message: recorded.message,
      attestation: recorded.attestation,
      eventNonce: recorded.eventNonce,
      cctpVersion: 2,
      delayReason: null,
      destinationMintTxHash: recorded.destinationMintTxHash,
    });
    expect(isAttested(m!)).toBe(true);
  });

  it("maps a pending attestation to nulls", async () => {
    const pending = { messages: [{ status: "pending_confirmations", message: "0x", attestation: "PENDING", eventNonce: "0x01", cctpVersion: 2, decodedMessage: null, delayReason: null }] };
    const { fetch } = fakeFetch({ [url]: () => json(pending) });
    const [m] = await createIrisClient({ fetch, limiter: noLimit }).messages(27, BURN);
    expect(m).toMatchObject({ status: "pending_confirmations", message: null, attestation: null });
    expect(isAttested(m!)).toBe(false);
  });

  it("returns [] while Iris has not seen the burn", async () => {
    const { fetch } = fakeFetch({});
    expect(await createIrisClient({ fetch, limiter: noLimit }).messages(27, BURN)).toEqual([]);
  });

  it("validates the hash before any request", async () => {
    const { fetch, calls } = fakeFetch({});
    await expect(createIrisClient({ fetch, limiter: noLimit }).messages(27, "abc")).rejects.toMatchObject({ code: "invalid_tx_hash" });
    expect(calls).toEqual([]);
  });

  it("turns network failures and timeouts into iris_unavailable", async () => {
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    await expect(createIrisClient({ fetch: down, limiter: noLimit }).messages(27, BURN)).rejects.toMatchObject({ code: "iris_unavailable" });

    const hang = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))) as typeof fetch;
    await expect(createIrisClient({ fetch: hang, limiter: noLimit, timeoutMs: 20 }).messages(27, BURN)).rejects.toMatchObject({ code: "iris_unavailable" });
  });
});

describe("rate limiting", () => {
  it("spaces requests to stay under the per-second limit", async () => {
    let clock = 0;
    const starts: number[] = [];
    const limiter = createRateLimiter({ perSecond: 35, now: () => clock, sleep: async (ms) => void (clock += ms) });
    for (let i = 0; i < 71; i++) {
      await limiter.acquire();
      starts.push(clock);
    }
    for (let i = 35; i < starts.length; i++) expect(starts[i]! - starts[i - 35]!).toBeGreaterThan(999.999);
  });

  it("pauses every request after a 429 until the block ends", async () => {
    let clock = 1_000_000;
    const limiter = createRateLimiter({ perSecond: 35, now: () => clock, sleep: async (ms) => void (clock += ms) });
    const url = `${IRIS}/v2/messages/27?transactionHash=${BURN}`;
    let limited = true;
    const { fetch, calls } = fakeFetch({ [url]: () => (limited ? json({ code: 429 }, 429, { "retry-after": "120" }) : json(plainBurn().response)) });
    const iris = createIrisClient({ fetch, limiter });

    await expect(iris.messages(27, BURN)).rejects.toMatchObject({ code: "iris_rate_limited", details: { retryAfterSeconds: 120 } });
    await expect(iris.messages(27, BURN)).rejects.toMatchObject({ code: "iris_rate_limited" });
    expect(calls).toHaveLength(1);

    clock += 120_001;
    limited = false;
    expect(await iris.messages(27, BURN)).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it("assumes Circle's 5-minute block when Retry-After is missing", async () => {
    let clock = 0;
    const limiter = createRateLimiter({ perSecond: 35, now: () => clock, sleep: async (ms) => void (clock += ms) });
    const { fetch } = fakeFetch({ [`${IRIS}/v2/burn/USDC/fees/27/6`]: () => json({}, 429) });
    await expect(createIrisClient({ fetch, limiter }).fees(27, 6)).rejects.toMatchObject({ details: { retryAfterSeconds: 300 } });
    clock += 299_000;
    await expect(limiter.acquire()).rejects.toMatchObject({ code: "iris_rate_limited" });
    clock += 1_001;
    await expect(limiter.acquire()).resolves.toBeUndefined();
  });
});

describe("helpers", () => {
  it("builds the evidence link", () => {
    expect(irisMessagesUrl(27, `0x${BURN}`)).toBe(`${IRIS}/v2/messages/27?transactionHash=${BURN}`);
    expect(normaliseTxHash(BURN.toUpperCase())).toBe(BURN);
  });
});

describe("waitForAttestation", () => {
  const attested: IrisMessage = {
    status: "complete",
    message: "0x01",
    attestation: "0x02",
    eventNonce: "0x03",
    cctpVersion: 2,
    delayReason: null,
    destinationMintTxHash: null,
  };

  function scripted(steps: Array<IrisMessage[] | PeraError>): IrisClient {
    let i = 0;
    return {
      fees: async () => [],
      messages: async () => {
        const step = steps[Math.min(i++, steps.length - 1)]!;
        if (step instanceof PeraError) throw step;
        return step;
      },
    };
  }

  it("polls until the message is attested", async () => {
    const polled: string[] = [];
    const pending = { ...attested, status: "pending_confirmations", message: null, attestation: null };
    const iris = scripted([[], new PeraError("iris_unavailable", "down"), [pending], [attested]]);
    const got = await waitForAttestation(iris, BURN, { intervalMs: 1, onPoll: (s) => polled.push(s) });
    expect(got).toEqual(attested);
    expect(polled).toEqual(["not_found", "iris_unavailable", "pending_confirmations"]);
  });

  it("times out and rethrows a rate-limit block", async () => {
    await expect(waitForAttestation(scripted([[]]), BURN, { intervalMs: 2, timeoutMs: 10 })).rejects.toMatchObject({ code: "iris_timeout" });
    await expect(waitForAttestation(scripted([new PeraError("iris_rate_limited", "429")]), BURN, { intervalMs: 1 })).rejects.toMatchObject({
      code: "iris_rate_limited",
    });
  });

  it("stops when aborted", async () => {
    const ac = new AbortController();
    const done = waitForAttestation(scripted([[]]), BURN, { intervalMs: 50, timeoutMs: 10_000, signal: ac.signal });
    ac.abort(new Error("shutdown"));
    await expect(done).rejects.toThrow("shutdown");
  });
});
