import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FetchFn, fetchText, retryAfterMs } from "./http";
import { createRequestQueue } from "./queue";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-13T12:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("createRequestQueue", () => {
  it("releases waiters in order, minIntervalMs apart", async () => {
    const q = createRequestQueue({ minIntervalMs: 1000 });
    const released: Array<[number, number]> = [];
    const t0 = Date.now();
    for (const n of [1, 2, 3]) void q.acquire().then(() => released.push([n, Date.now() - t0]));
    await vi.advanceTimersByTimeAsync(2500);
    expect(released).toEqual([
      [1, 0],
      [2, 1000],
      [3, 2000],
    ]);
  });

  it("deferUntil holds queued and later waiters; an earlier time changes nothing", async () => {
    const q = createRequestQueue({ minIntervalMs: 1000 });
    const t0 = Date.now();
    const at: number[] = [];
    await q.acquire();
    void q.acquire().then(() => at.push(Date.now() - t0));
    q.deferUntil(t0 + 4000);
    q.deferUntil(t0 + 2000);
    await vi.advanceTimersByTimeAsync(3999);
    expect(at).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(at).toEqual([4000]);
    void q.acquire().then(() => at.push(Date.now() - t0));
    await vi.advanceTimersByTimeAsync(1000);
    expect(at).toEqual([4000, 5000]);
  });

  it("estimates the wait from the backlog and any deferral", async () => {
    const q = createRequestQueue({ minIntervalMs: 1000 });
    expect(q.estimateWaitMs()).toBe(0);
    await q.acquire();
    expect(q.estimateWaitMs()).toBe(1000);
    void q.acquire();
    void q.acquire();
    expect(q.estimateWaitMs()).toBe(3000);
    q.deferUntil(Date.now() + 10_000);
    expect(q.estimateWaitMs()).toBe(12_000);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(q.estimateWaitMs()).toBe(1000);
  });
});

describe("retryAfterMs", () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  it("reads delta-seconds, HTTP dates and the body's retryAfter", () => {
    expect(retryAfterMs("3", undefined, now)).toBe(3000);
    expect(retryAfterMs("Sun, 13 Dec 2026 12:00:05 GMT", undefined, now)).toBe(5000);
    expect(retryAfterMs("Sun, 13 Dec 2026 11:59:00 GMT", undefined, now)).toBe(0);
    expect(retryAfterMs(null, { retryAfter: 2 }, now)).toBe(2000);
    expect(retryAfterMs(null, { retryAfter: 1.5 }, now)).toBe(1500);
    expect(retryAfterMs(null, { retryAfter: "4" }, now)).toBe(4000);
    expect(retryAfterMs("7", { retryAfter: 2 }, now)).toBe(7000);
  });

  it("returns null when there is nothing usable", () => {
    expect(retryAfterMs(null, undefined, now)).toBeNull();
    expect(retryAfterMs("soon", { retryAfter: -1 }, now)).toBeNull();
    expect(retryAfterMs("", { retryAfter: "later" }, now)).toBeNull();
  });
});

describe("fetchText", () => {
  it("reports only the path of a failed request", async () => {
    const failing: FetchFn = () => Promise.reject(new Error("connect ECONNREFUSED"));
    await expect(fetchText(failing, "https://h.example/x/y?secret=1", { method: "GET" }, { timeoutMs: 1000, service: "svc" })).rejects.toMatchObject({
      code: "svc_network_error",
      details: { path: "/x/y" },
    });
  });

  it("times out with <service>_timeout", async () => {
    const hang: FetchFn = () => new Promise(() => {});
    const p = fetchText(hang, "https://h.example/x", { method: "GET" }, { timeoutMs: 1000, service: "svc" }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toMatchObject({ code: "svc_timeout", details: { path: "/x", timeoutMs: 1000 } });
  });
});
